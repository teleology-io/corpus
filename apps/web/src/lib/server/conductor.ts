// Conductor: the board that runs the user's day. Cards are seeded from integration items (tickets
// assigned to you, PRs asking for your review); columns are stored, and reviews advance on their own.
import { error } from '@sveltejs/kit';
import type { WorkbenchTaskDTO } from '#lib/types.js';
import { and, desc, eq, gte, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { db, optionalEnv, schema } from '@corpus/db';
import { accessToken } from '@corpus/db/connections';
import { notify } from '@corpus/db/notify';
import { spawn } from 'node:child_process';
import os from 'node:os';
import {
	createPull,
	pullDetails,
	searchLinearIssues,
	updatePullBody
} from '@corpus/core/integrations';
import { reviewEnv, runAgent, type Spawn } from './pr-review/runner';
import { agentEnv } from './wrx/core.js';
import { itemPreview } from './integrations';
import { getReviewerSettings, listExternalReviews } from './pr-review/service';
import { prFeedback } from './conductor-feedback';
import { getSettings } from './settings';
import { workbenchAllowed } from './wrx/access';
import {
	conductorAddRepo,
	conductorChat,
	conductorChecks,
	conductorDiff,
	conductorPush,
	conductorRepos,
	conductorSend,
	conductorStart,
	conductorStop,
	host,
	workbenchRepos
} from './wrx/index.js';

const { conductorCard: card, conductorEvent: event, integrationItem: item } = schema;
const conn = schema.integrationConnection;

// Cards made in Corpus have no integration item: their own title, no link.
const cardTitle = sql<string>`coalesce(${item.title}, ${card.title}, '')`;
const cardUrl = sql<string>`coalesce(${item.url}, '')`;
const cardProvider = sql<string>`coalesce(${conn.provider}, 'corpus')`;

export const COLUMNS = ['inbox', 'today', 'working', 'ready', 'done'] as const;
export type Column = (typeof COLUMNS)[number];

/**
 * CONDUCTOR_ALLOWED_EMAILS (comma-separated) lists who sees Conductor. Unset, it follows Workbench
 * access (everyone in dev, nobody in production), since Conductor is how Workbench works tickets.
 */
export function conductorAllowed(email: string) {
	const list = optionalEnv('CONDUCTOR_ALLOWED_EMAILS');
	if (!list) return workbenchAllowed(email);
	return list
		.split(',')
		.map((e) => e.trim().toLowerCase())
		.includes(email.toLowerCase());
}

export function requireConductor(email: string) {
	if (!conductorAllowed(email)) error(404, 'Not found');
}

/** The user's calendar day, YYYY-MM-DD. */
export const localDay = (tz: string, at = new Date()) =>
	new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(at);

type Review = Awaited<ReturnType<typeof listExternalReviews>>[number];

/** Where a review card belongs given its latest review. Null leaves the stored column alone. */
function reviewColumn(r: Review | undefined): Column | null {
	const latest = r?.review;
	if (!latest) return null;
	if (latest.approvedUrl || latest.postedUrl) return 'done';
	if (latest.status === 'running') return 'working';
	if (['clean', 'findings', 'partial'].includes(latest.status)) return 'ready';
	return null;
}

const ORDER = Object.fromEntries(COLUMNS.map((c, i) => [c, i])) as Record<Column, number>;

/** One repository a ticket's agents work in: its worktree, branch and (once opened) PR. */
interface RepoMeta {
	workspaceId: string;
	path: string;
	name: string;
	branch: string | null;
	base: string | null;
	pr?: { owner: string; repo: string; number: number; url: string } | null;
}

/** What Conductor keeps on a ticket card between loads. */
interface TicketMeta {
	/** The thread's own workspace (the first repository). */
	workspaceId?: string;
	repos?: RepoMeta[];
	/** Single-repository cards from before `repos`. */
	branch?: string | null;
	base?: string | null;
	/** Why the ticket needs you while it sits in Agents working. */
	blocked?: string | null;
	/** The agent's closing summary. */
	summary?: string | null;
	/** The ticket's description when agents started, for the PR's Why. */
	ticketBody?: string | null;
	/** The agent message last acted on, so one reply is handled once. */
	handledAt?: string | null;
	pr?: { owner: string; repo: string; number: number } | null;
	/** Last look at the PRs' CI and comments. */
	ciCheckedAt?: number;
	/** Newest PR comment already looked at; feedback after it goes to the agents. */
	feedbackAt?: string;
	/** Blockers sent back to the agent automatically since you last stepped in. */
	autoFixes?: number;
	/** A fresh agent already took over after the auto-fixes ran out; the next blocker is yours. */
	escalated?: boolean;
	/** Where a card made in Corpus came from, when not a synced integration item (a Linear search
	 * pick today; other trackers later). Any provider: only the ref and link are used. */
	source?: TicketSource | null;
	/** Repositories picked when the card was made; Start uses them unless you pick others. */
	repoPaths?: string[];
	/** The human's own words for the agents, saved with the card and sent at Start. */
	kickoff?: string;
	/** Started while the machine was at its ticket limit: starts when a slot frees up. */
	queuedAt?: string | null;
	/** A Designer agent on the ticket's thread, and which agent CLI and model it runs. */
	designer?: TicketDesigner | null;
}
export type TicketSource = { provider: string; ref: string; url: string };
/** `provider` is claude, codex, grok or acp:<id>; an empty model is the agent's default. */
export type TicketDesigner = { provider: string; model: string };

/** The card's repositories, reading cards started before multi-repository support too. */
const reposOf = (m: TicketMeta): RepoMeta[] =>
	m.repos ??
	(m.workspaceId
		? [
				{
					workspaceId: m.workspaceId,
					path: '',
					name: '',
					branch: m.branch ?? null,
					base: m.base ?? null,
					pr: m.pr ? { ...m.pr, url: '' } : null
				}
			]
		: []);

export type ReadyWhen = 'draft_pr' | 'ci_green';
const DEFAULT_REPO = '~/.corpus';

export async function conductorSettings(userId: string) {
	const s = await getSettings(userId, [
		'conductor.repoPath',
		'conductor.readyWhen',
		'conductor.preReview',
		'conductor.repoNotes',
		'conductor.maxRunning'
	]);
	const roots = s['conductor.repoPath']
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);
	return {
		repoPath: s['conductor.repoPath'],
		roots: roots.length ? roots : [DEFAULT_REPO],
		readyWhen: s['conductor.readyWhen'] as ReadyWhen,
		preReview: s['conductor.preReview'],
		maxRunning: s['conductor.maxRunning'],
		repoNotes: parseNotes(s['conductor.repoNotes'])
	};
}

function parseNotes(raw: string): Record<string, string> {
	try {
		const v = JSON.parse(raw) as unknown;
		if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
		return Object.fromEntries(
			Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')
		);
	} catch {
		return {};
	}
}

export type AvailableRepo = { path: string; name: string; note: string };

/**
 * Every repository Conductor can work in, deduped: what the configured lines point at (repos, or
 * the clones inside folders) and the user's Workbench projects that are Git repositories.
 */
export async function availableRepos(
	userId: string,
	settings: { roots: string[]; repoNotes: Record<string, string> }
): Promise<AvailableRepo[]> {
	const seen = new Map<string, AvailableRepo>();
	const add = (r: { path: string; name: string }) => {
		if (!seen.has(r.path)) seen.set(r.path, { ...r, note: settings.repoNotes[r.path] ?? '' });
	};
	for (const root of settings.roots)
		for (const r of (await conductorRepos(root).catch(() => [])) as {
			path: string;
			name: string;
		}[])
			add(r);
	for (const r of (await workbenchRepos(userId)) as { path: string; name: string }[]) add(r);
	return [...seen.values()];
}

/** The agents on a ticket thread: the Builder leads; your reviewers check its work before the PR. */
export function ticketTeam(
	userId: string,
	preReview: boolean,
	designer: TicketDesigner | null = null
) {
	// Full access: the Builder runs tests, builds and git in its worktrees (bypassPermissions).
	const builder = {
		provider: 'claude',
		mode: 'implement',
		fullAccess: true,
		// The Claude CLI's alias for the strongest model your account can use.
		model: 'best',
		name: 'Builder',
		role: 'Implements the ticket end to end and owns the thread: only the Builder ends it.'
	};
	// Writes too: it may make the assets it designs (images, icons, styles), and runs unattended.
	const design = designer
		? [
				{
					provider: designer.provider,
					mode: 'implement',
					fullAccess: true,
					model: designer.model,
					name: 'Designer',
					role: 'Owns product, UX and visual design for this ticket: user flows, layout, interaction states, copy and accessibility. Gives the Builder concrete, buildable recommendations and reviews the UI it builds. Makes design assets (images, icons, styles) only when the Builder asks, and says which files it changed. Always end by mentioning @builder. Never write a CONDUCTOR: line.'
				}
			]
		: [];
	if (!preReview) return [builder, ...design];
	const { reviewers } = getReviewerSettings(userId);
	const brief =
		'In this thread you review the Builder’s uncommitted changes in its worktree(s) before a PR is opened. ' +
		'Read the files it lists, and their callers. Reply with concrete findings, most severe first: file:line, ' +
		'what goes wrong and the fix. Say "No findings" if there are none. Always end by mentioning @builder. ' +
		'Never write a CONDUCTOR: line.';
	return [
		builder,
		...design,
		...reviewers.map((r) => ({
			provider: 'claude',
			mode: 'review',
			name: r.role === 'integrator' ? 'Integrator' : 'Breaker',
			model: r.model,
			role: `${brief}\n\n${r.persona}`.slice(0, 4000)
		}))
	];
}

const patchMeta = (cardId: string, patch: Partial<TicketMeta>) =>
	db
		.update(card)
		.set({ meta: sql`${card.meta} || ${JSON.stringify(patch)}::jsonb` })
		.where(eq(card.id, cardId));

const log = (
	userId: string,
	cardId: string | null,
	kind: string,
	text: string,
	actor = 'conductor'
) => db.insert(event).values({ userId, cardId, kind, text: text.slice(0, 2000), actor });

// Background PR work per card, so a slow push never holds the board and never runs twice.
const busy: Set<string> = ((globalThis as { __conductorBusy?: Set<string> }).__conductorBusy ??=
	new Set());
function background(cardId: string, work: () => Promise<void>) {
	if (busy.has(cardId)) return;
	busy.add(cardId);
	void work()
		.catch((e) => console.error('conductor', cardId, e))
		.finally(() => busy.delete(cardId));
}

const MARKER = /^\s*CONDUCTOR:\s*(DONE|BLOCKED)\b[:\s-]*(.*)$/im;
// `KNOWN FAILING: test, lint` in a DONE reply: checks the agent showed fail without its change too.
const KNOWN_FAILING = /^\s*KNOWN FAILING:\s*(.+)$/gim;

// A blocker the agent can fix (red CI, a failed push, a crashed turn, no closing line) goes back to it
// this many times before Conductor stops and asks you.
const MAX_AUTO_FIXES = 2;
// A running turn with no output at all for this long is stuck: Conductor stops it and sends it back.
const STALL_MS = 20 * 60_000;

type Blocker = {
	reason: string;
	/** What to tell the agent so it can fix this itself; null when only you can. */
	fix: string | null;
	/** Identifies this occurrence, so one blocker notifies once. */
	key: string;
	/** False when you caused it (you stopped the agent): flag the card, don't notify. */
	alert?: boolean;
};

/**
 * Something stopped a working ticket. Sends a fixable blocker back to the agent (up to
 * MAX_AUTO_FIXES times until you step in), then once hands the ticket to a fresh agent in the same
 * worktrees; otherwise flags the card and notifies you. Returns what
 * the card should show, or null when the agent is fixing it. Decides synchronously; writes in the
 * background.
 */
function blocker(
	userId: string,
	c: { id: string; chatId: string | null },
	title: string,
	autoFixes: number,
	b: Blocker
): string | null {
	if (b.fix && c.chatId && autoFixes < MAX_AUTO_FIXES && conductorChat(userId, c.chatId)) {
		conductorSend(
			userId,
			c.chatId,
			`${b.fix}\n\nWhen it's fixed, end with \`CONDUCTOR: DONE\` again (or \`CONDUCTOR: BLOCKED <question>\` if you need me).`
		);
		void (async () => {
			await patchMeta(c.id, { blocked: null, autoFixes: autoFixes + 1 });
			await log(
				userId,
				c.id,
				'auto_fix',
				`Sent back to the agent automatically (${autoFixes + 1}/${MAX_AUTO_FIXES}): ${b.reason}`
			);
		})().catch((e) => console.error('conductor: auto fix', c.id, e));
		return null;
	}
	if (b.fix && autoFixes >= MAX_AUTO_FIXES) {
		const blocked = `${b.reason} (still blocked after ${MAX_AUTO_FIXES} automatic fixes)`;
		// Next rung: a fresh agent in the same worktrees, once; after that it's yours.
		void (async () => {
			const [row] = await db.select({ meta: card.meta }).from(card).where(eq(card.id, c.id));
			if (!(row?.meta as TicketMeta | undefined)?.escalated) {
				await patchMeta(c.id, { escalated: true, blocked: null });
				await log(userId, c.id, 'escalated', `Handed to a fresh agent: ${b.reason}`);
				await startTicket(userId, c.id, [], '', b.reason).catch((e) =>
					needsYou(
						userId,
						c.id,
						title,
						`${blocked}; a fresh agent couldn’t start: ${(e as { body?: { message?: string } }).body?.message ?? (e instanceof Error ? e.message : e)}`,
						b
					)
				);
				return;
			}
			await needsYou(userId, c.id, title, blocked, b);
		})().catch((e) => console.error('conductor: escalate', c.id, e));
		return `${b.reason} (handing it to a fresh agent)`;
	}
	void needsYou(userId, c.id, title, b.reason, b).catch((e) =>
		console.error('conductor: blocked', c.id, e)
	);
	return b.reason;
}

/** Flags the card and, unless you caused it, notifies you. */
async function needsYou(
	userId: string,
	cardId: string,
	title: string,
	blocked: string,
	b: Blocker
) {
	await patchMeta(cardId, { blocked });
	await log(userId, cardId, 'blocked', `Needs you: ${blocked}`);
	if (b.alert !== false)
		await notify({
			userId,
			type: 'conductor_blocked',
			title: `Conductor needs you: ${title}`.slice(0, 200),
			body: blocked.slice(0, 500),
			href: '/conductor',
			sourceType: 'conductor_card',
			sourceId: cardId,
			dedupeKey: `conductor_blocked:${cardId}:${b.key}`
		});
}

// Errors from opening the PR that the agent can't fix from its worktree.
const PR_SETUP = /Connect GitHub|isn’t a GitHub repository|isn’t in a Git worktree/;

// The agent reply each card last acted on, so a board load and the watcher never act on one twice.
const handling: Map<string, string> = ((
	globalThis as { __conductorHandling?: Map<string, string> }
).__conductorHandling ??= new Map());

// Conductor acts on agent replies and CI while the board is closed too: working tickets are checked
// on this interval until none are left. Restarted on HMR so the newest code runs.
const WATCH_MS = 30_000;
const watchers: Map<string, ReturnType<typeof setInterval>> = ((
	globalThis as { __conductorWatchers?: Map<string, ReturnType<typeof setInterval>> }
).__conductorWatchers ??= new Map());
for (const t of watchers.values()) clearInterval(t);
watchers.clear();

function watch(userId: string) {
	if (watchers.has(userId)) return;
	let ticking = false;
	const t = setInterval(() => {
		if (ticking) return;
		ticking = true;
		syncWorking(userId)
			.then((n) => {
				if (n) return;
				clearInterval(t);
				watchers.delete(userId);
			})
			.catch((e) => console.error('conductor: watch', e))
			.finally(() => (ticking = false));
	}, WATCH_MS);
	t.unref?.();
	watchers.set(userId, t);
}

/**
 * After a restart: watches again for every user with tickets in flight, so they keep moving
 * without anyone opening the board.
 */
export async function resumeConductor() {
	const rows = await db
		.selectDistinct({ userId: card.userId })
		.from(card)
		.where(and(eq(card.kind, 'ticket'), inArray(card.column, ['working', 'ready'])));
	for (const r of rows) watch(r.userId);
}

/** Runs the agent step for every working or ready ticket. Returns how many there are. */
async function syncWorking(userId: string) {
	const { readyWhen, maxRunning } = await conductorSettings(userId);
	const all = await db
		.select({ card, title: cardTitle, url: cardUrl, provider: cardProvider })
		.from(card)
		.leftJoin(item, eq(card.itemId, item.id))
		.leftJoin(conn, eq(item.connectionId, conn.id))
		.where(
			and(
				eq(card.userId, userId),
				eq(card.kind, 'ticket'),
				inArray(card.column, ['working', 'ready'])
			)
		);
	const rows = all.filter((r) => r.card.chatId);
	// Queued tickets start, oldest first, while fewer than maxRunning tickets have an agent at work.
	const queued = all
		.filter((r) => !r.card.chatId && (r.card.meta as TicketMeta).queuedAt)
		.sort((a, b) =>
			String((a.card.meta as TicketMeta).queuedAt).localeCompare(
				String((b.card.meta as TicketMeta).queuedAt)
			)
		);
	let free = maxRunning - runningTickets(userId, rows);
	for (const q of queued) {
		if (free-- <= 0) break;
		const meta = q.card.meta as TicketMeta;
		await startTicket(userId, q.card.id, meta.repoPaths ?? [], meta.kickoff ?? '', '', true).catch(
			async (e) => {
				await patchMeta(q.card.id, {
					queuedAt: null,
					// startTicket's refusals are SvelteKit HttpErrors, which carry the text in body.
					blocked: `Couldn’t start: ${(e as { body?: { message?: string } }).body?.message ?? (e instanceof Error ? e.message : e)}`
				});
				// Back to Today, where Start is offered again.
				await db.update(card).set({ column: 'today' }).where(eq(card.id, q.card.id));
				await log(userId, q.card.id, 'blocked', 'Couldn’t start the queued ticket');
			}
		);
	}
	for (const r of rows)
		ticketAgent(
			userId,
			r.card,
			r,
			r.provider,
			r.card.meta as TicketMeta,
			r.card.column as Column,
			readyWhen
		);
	return all.length;
}

// Tickets between startTicket's limit check and its chatId landing, so two Starts at once can't
// both take the last slot. Keyed `${userId}/${cardId}`.
const starting: Set<string> = ((
	globalThis as { __conductorStarting?: Set<string> }
).__conductorStarting ??= new Set());

/**
 * Tickets holding a slot under the machine limit: every working ticket with a live thread that isn't
 * waiting on you, so the gaps between turns (checks, push, CI) don't free its slot.
 */
const runningTickets = (
	userId: string,
	rows: { card: { column: string; chatId: string | null; meta: unknown } }[]
) =>
	rows.filter(
		(r) =>
			r.card.column === 'working' &&
			!(r.card.meta as TicketMeta).blocked &&
			conductorChat(userId, r.card.chatId!)
	).length + [...starting].filter((k) => k.startsWith(`${userId}/`)).length;

/** Seeds cards for new work, moves reviews along, and returns the board with recent activity. */
export async function board(userId: string) {
	const settings = await conductorSettings(userId);
	watch(userId);
	const [tickets, reviews] = await Promise.all([
		db
			.select({ id: item.id })
			.from(item)
			.innerJoin(conn, eq(item.connectionId, conn.id))
			.where(
				and(
					eq(conn.userId, userId),
					eq(item.kind, 'issue'),
					inArray(conn.provider, ['linear', 'github']),
					isNull(item.resolvedAt)
				)
			),
		listExternalReviews(userId).catch(() => [] as Review[])
	]);
	const seeds = [
		...tickets.map((t) => ({ userId, itemId: t.id, kind: 'ticket' })),
		...reviews.map((r) => ({ userId, itemId: r.id, kind: 'review' }))
	];
	if (seeds.length) await db.insert(card).values(seeds).onConflictDoNothing();

	const rows = await db
		.select({
			card,
			item: {
				id: item.id,
				subtitle: item.subtitle,
				state: item.state,
				updatedAt: item.externalUpdatedAt,
				resolvedAt: item.resolvedAt,
				payload: item.payload
			},
			title: cardTitle,
			url: cardUrl,
			provider: cardProvider
		})
		.from(card)
		.leftJoin(item, eq(card.itemId, item.id))
		.leftJoin(conn, eq(item.connectionId, conn.id))
		.where(eq(card.userId, userId))
		.orderBy(desc(card.updatedAt));

	const byItem = new Map(reviews.map((r) => [r.id, r]));
	const moves: { id: string; column: Column; text: string }[] = [];
	const cards = rows.flatMap(({ card: c, item: linked, title, url, provider }) => {
		const i = {
			id: linked?.id ?? null,
			subtitle: linked?.subtitle ?? null,
			state: linked?.state ?? null,
			updatedAt: linked?.updatedAt ?? null,
			resolvedAt: linked?.resolvedAt ?? null,
			payload: linked?.payload ?? null,
			title,
			url: url || (c.meta as TicketMeta).source?.url || ''
		};
		const r = c.kind === 'review' && i.id ? byItem.get(i.id) : undefined;
		let column = c.column as Column;
		// A review only moves forward on its own; the user can still drag it anywhere.
		const derived = c.kind === 'review' ? reviewColumn(r) : null;
		const gone = !!i.resolvedAt && !(c.kind === 'review' && r);
		const next: Column | null = gone ? 'done' : derived;
		if (next && ORDER[next] > ORDER[column]) {
			moves.push({ id: c.id, column: next, text: `Moved to ${LABEL[next]}` });
			column = next;
		}
		const meta = c.meta as TicketMeta;
		let agent: ReturnType<typeof ticketAgent> | null = null;
		if (c.kind === 'ticket' && c.chatId) {
			agent = ticketAgent(userId, c, i, provider, meta, column, settings.readyWhen);
			if (agent.column && ORDER[agent.column] > ORDER[column]) column = agent.column;
		}
		// Done work drops off after a week, or when cleared, so the column stays short.
		if (column === 'done' && (c.clearedAt || Date.now() - c.updatedAt.getTime() > 7 * 86_400_000))
			return [];
		return [
			{
				id: c.id,
				itemId: i.id,
				kind: c.kind as 'ticket' | 'review',
				column,
				provider: meta.source?.provider ?? provider,
				title: i.title,
				subtitle: i.subtitle,
				url: i.url,
				body: c.body,
				state: i.state,
				ref: meta.source?.ref || ref(provider, i),
				author: (i.payload as { author?: string } | null)?.author ?? null,
				plannedFor: c.plannedFor,
				chatId: c.chatId,
				prUrl: c.prUrl,
				note: c.note,
				workspaceId: meta.workspaceId ?? null,
				repos: reposOf(meta)
					.map((r) => r.name)
					.filter(Boolean),
				// Before Start: the repositories picked when the card was made.
				repoPaths: reposOf(meta).length
					? reposOf(meta)
							.map((r) => r.path)
							.filter(Boolean)
					: (meta.repoPaths ?? []),
				kickoff: meta.kickoff ?? '',
				designer: meta.designer ?? null,
				prs: reposOf(meta).flatMap((r) =>
					r.pr?.url ? [{ repo: r.pr.repo, number: r.pr.number, url: r.pr.url }] : []
				),
				// A queued ticket that couldn't start has no agent, only the reason in its meta.
				blocked: agent ? agent.blocked : (meta.blocked ?? null),
				summary: agent?.summary ?? meta.summary ?? null,
				agentRunning: agent?.running ?? false,
				/** Waiting for a free slot under the machine's ticket limit. */
				queued: !c.chatId && !!meta.queuedAt,
				/** Its agent thread was removed in Workbench; Start opens a new one. */
				chatGone: !!agent?.gone,
				agentName: agent?.name ?? null,
				opening: busy.has(c.id),
				updatedAt: (i.updatedAt ?? c.updatedAt).toISOString(),
				movedAt: c.updatedAt.toISOString(),
				review: r?.review
					? {
							id: r.review.id,
							status: r.review.status,
							summary: r.review.summary,
							findings: r.review.findings.filter((f) => !(f as { dismissed?: boolean }).dismissed)
								.length,
							postedUrl: r.review.postedUrl,
							approvedUrl: r.review.approvedUrl
						}
					: null
			}
		];
	});

	if (moves.length) {
		await db.transaction(async (tx) => {
			for (const m of moves)
				await tx.update(card).set({ column: m.column }).where(eq(card.id, m.id));
			await tx.insert(event).values(
				moves.map((m) => ({
					userId,
					cardId: m.id,
					kind: 'moved',
					text: m.text,
					actor: 'conductor'
				}))
			);
		});
	}

	const repos = await availableRepos(userId, settings);
	// Agents a ticket's Designer can run on: the built-in CLIs and the ACP agents set up in Workbench.
	const agents = [
		{ id: 'claude', name: 'Claude Code' },
		{ id: 'codex', name: 'Codex' },
		{ id: 'grok', name: 'Grok Build' },
		...((host(userId).store.state.acpAgents ?? []) as { id: string; name: string }[]).map((a) => ({
			id: `acp:${a.id}`,
			name: `${a.name} (ACP)`
		}))
	];
	return { cards, activity: await activity(userId), settings, repos, agents };
}

/**
 * Reads the ticket's agent thread and acts on its latest finished reply: `CONDUCTOR: DONE` opens or
 * updates the PR (in the background), `CONDUCTOR: BLOCKED` or any other reply flags the card for you.
 * In `ci_green` mode a ticket with a PR moves to Ready once GitHub's checks pass.
 */
function ticketAgent(
	userId: string,
	c: typeof card.$inferSelect,
	i: { title: string; url: string },
	provider: string,
	meta: TicketMeta,
	column: Column,
	readyWhen: ReadyWhen
) {
	const snap = conductorChat(userId, c.chatId!);
	const out = {
		gone: !!c.chatId && !snap,
		running: !!snap?.running,
		name: snap?.lastAgentName ?? null,
		blocked: meta.blocked ?? null,
		summary: meta.summary ?? null,
		column: null as Column | null
	};
	const fixes = meta.autoFixes ?? 0;
	const prs = reposOf(meta).flatMap((r) => (r.pr ? [r.pr] : []));
	// Ready cards are still watched for review comments, less often than working ones.
	if (column === 'ready') {
		// No thread (deleted) still counts: merging its PRs must move it to Done.
		if (!snap?.running && prs.length && Date.now() - (meta.ciCheckedAt ?? 0) > 180_000)
			background(c.id, () => checkPrs(userId, c, i.title, fixes, prs, meta, false));
		return out;
	}
	if (column !== 'working') return out;
	if (!snap) {
		if (meta.blocked !== 'The agent thread was deleted' && handling.get(c.id) !== 'gone') {
			handling.set(c.id, 'gone');
			out.blocked = blocker(userId, c, i.title, fixes, {
				reason: 'The agent thread was deleted',
				fix: null,
				key: `gone:${c.chatId}`
			});
		}
		// Its PRs can still be merged or closed, which makes it Done.
		if (prs.length && Date.now() - (meta.ciCheckedAt ?? 0) > 180_000)
			background(c.id, () => checkPrs(userId, c, i.title, fixes, prs, meta, false));
		return out;
	}
	if (snap.running && snap.quietMs > STALL_MS) {
		const after = conductorStop(userId, c.chatId!);
		// The stopped turn is handled here, so the next sync doesn't read it as you stopping the agent.
		if (after?.lastAgentAt) {
			handling.set(c.id, after.lastAgentAt);
			void patchMeta(c.id, { handledAt: after.lastAgentAt });
		}
		out.running = false;
		out.blocked = blocker(userId, c, i.title, fixes, {
			reason: `The agent showed no output for ${STALL_MS / 60_000} minutes and was stopped`,
			fix: `Your last turn showed no output for ${STALL_MS / 60_000} minutes, so Conductor stopped it. If a command hung (a dev server or watcher in the foreground, a prompt waiting for input), don't run it that way again: use non-interactive flags and timeouts, and run servers in the background. Then carry on with the ticket.`,
			key: `stall:${after?.lastAgentAt ?? Date.now()}`
		});
		return out;
	}
	if (snap.running) {
		if (meta.blocked) void patchMeta(c.id, { blocked: null });
		out.blocked = null;
		return out;
	}
	if (!snap.lastAgentAt) {
		// The first turn was still queued (behind worktree setup or a lock) when Workbench restarted,
		// and queued turns don't survive a restart: nothing would ever start it. Once per server run.
		if (handling.get(c.id) !== 'unstarted') {
			handling.set(c.id, 'unstarted');
			conductorSend(
				userId,
				c.chatId!,
				'Workbench restarted before your first turn. Work the ticket as described in the first message of this thread.'
			);
			void log(
				userId,
				c.id,
				'auto_fix',
				'Restarted the agent: Workbench restarted before its first turn'
			);
		}
		return out;
	}
	if (snap.lastAgentAt && snap.lastAgentAt !== meta.handledAt) {
		// Another sync is already acting on this reply; its writes haven't landed yet.
		if (handling.get(c.id) === snap.lastAgentAt) return out;
		handling.set(c.id, snap.lastAgentAt);
		const at = snap.lastAgentAt;
		const text = snap.lastAgentText ?? '';
		const m = MARKER.exec(text);
		const patch: Partial<TicketMeta> = { handledAt: at };
		void patchMeta(c.id, patch);
		if (snap.status === 'failed' || snap.status === 'cancelled') {
			const reason = `Agent ${snap.status}${snap.error ? `: ${snap.error}` : ''}`;
			out.blocked = blocker(userId, c, i.title, fixes, {
				reason,
				// You stopped it: that's yours to pick up, not the agent's.
				fix:
					snap.status === 'failed'
						? `Your last turn failed${snap.error ? `: ${snap.error}` : ''}. Pick up where you left off and finish the ticket.`
						: null,
				key: `reply:${at}`,
				alert: snap.status === 'failed'
			});
			return out;
		}
		if (m?.[1]?.toUpperCase() === 'DONE') {
			const summary = text.replace(MARKER, '').trim().slice(0, 4000) || null;
			patch.summary = summary;
			patch.blocked = null;
			const ticket = { ...i, ref: meta.source?.ref || ref(provider, i) };
			const known = [...text.matchAll(KNOWN_FAILING)].flatMap((k) =>
				k[1]!.split(/[,\s]+/).filter(Boolean)
			);
			void patchMeta(c.id, patch);
			background(c.id, async () => {
				// Conductor's own run of the project's checks, so "done" isn't only the agent's word.
				const results = [];
				for (const r of reposOf(meta))
					for (const x of await conductorChecks(userId, r.workspaceId, known).catch(() => []))
						results.push({ ...x, repo: r.name });
				const failed = results.filter((x) => !x.ok);
				if (failed.length) {
					await log(
						userId,
						c.id,
						'checks_failed',
						`Checks failed: ${failed.map((x) => `${x.repo} ${x.name}`).join(', ')}`
					);
					blocker(userId, c, i.title, fixes, {
						reason: `Checks failed: ${failed.map((x) => `${x.repo} ${x.name}`).join(', ')}`,
						fix: [
							'You said this ticket is done, but Conductor ran the project checks in your worktree(s) and these failed:',
							...failed.map(
								(x) =>
									`\n### ${x.repo}, check \`${x.name}\`: \`${x.command}\`\n\`\`\`\n${x.output}\n\`\`\``
							),
							'\nFix them and run them again yourself. If a check also fails on the base branch without your change, show that (for example `git stash`, run it, `git stash pop`) and add a line `KNOWN FAILING: <check name, as in the headings above>` above your closing line; Conductor then skips it and says so in the PR.'
						]
							.join('\n')
							.slice(0, 20_000),
						key: `checks:${at}`
					});
					return;
				}
				const checked = [
					...results.map(
						(x) => `- ${x.repo}: \`${x.command}\` passed (${Math.round(x.ms / 1000)}s)`
					),
					...known.map((k) => `- \`${k}\` skipped: it fails without this change too`)
				];
				const withChecks = checked.length
					? `${summary ?? ''}\n\nChecked by Conductor:\n${checked.join('\n')}`.trim()
					: summary;
				if (checked.length) await patchMeta(c.id, { summary: withChecks });
				await openPr(
					userId,
					c.id,
					{ ...meta, ...patch, summary: withChecks },
					ticket,
					readyWhen
				).catch((e) => {
					const message = e instanceof Error ? e.message : String(e);
					blocker(userId, c, i.title, fixes, {
						reason: `Couldn't open the PR: ${message}`,
						fix: PR_SETUP.test(message)
							? null
							: `Conductor couldn't push your work or open the PR: ${message}\n\nFix the cause in your worktree(s), for example a failing commit hook, a conflict with the base branch or no changes at all. Don't push or open PRs yourself: Conductor does that when you finish.`,
						key: `pr:${at}`
					});
				});
			});
			Object.assign(out, { blocked: null, summary: patch.summary ?? out.summary });
			return out;
		}
		const asked = m?.[1]?.toUpperCase() === 'BLOCKED';
		out.blocked = blocker(userId, c, i.title, fixes, {
			reason: (asked && m?.[2]?.trim()) || 'The agent stopped without finishing. Check the thread.',
			// A question is for you. Stopping without a closing line is usually the agent losing track.
			fix: asked
				? null
				: 'You stopped without a closing `CONDUCTOR:` line. If the ticket is done and checked, finish with your summary and `CONDUCTOR: DONE`; if you need a decision from me, end with `CONDUCTOR: BLOCKED <your question>`. Otherwise keep going.',
			key: `reply:${at}`
		});
		return out;
	}
	// While it waits on you, only PR feedback and merges are watched (less often), not CI.
	if (prs.length && Date.now() - (meta.ciCheckedAt ?? 0) > (meta.blocked ? 180_000 : 60_000))
		background(c.id, () =>
			checkPrs(userId, c, i.title, fixes, prs, meta, readyWhen === 'ci_green' && !meta.blocked)
		);
	return out;
}

export async function githubToken(userId: string) {
	const [c] = await db
		.select()
		.from(conn)
		.where(and(eq(conn.userId, userId), eq(conn.provider, 'github'), eq(conn.status, 'active')))
		.limit(1);
	if (!c) throw new Error('Connect GitHub in Integrations first');
	return accessToken(c);
}

const MAX_DIFF = 60_000;

/**
 * Writes the PR description (What / Why / How) from the ticket and the branch's diff, with a
 * one-shot, tool-less Claude run. Falls back to a plain template from the agent's summary.
 */
export async function prDescription(input: {
	ticket: { title: string; url: string; ref: string | null };
	ticketBody: string | null;
	summary: string | null;
	repo: string;
	diff: { stat: string; log: string; diff: string };
	related: string[];
}) {
	const footer = [
		input.ticket.url ? `Ticket: ${input.ticket.url}` : '',
		input.related.length ? `Related PRs:\n${input.related.join('\n')}` : '',
		'_Opened by Conductor._'
	]
		.filter(Boolean)
		.join('\n\n');
	const prompt = [
		'Write the description for a GitHub pull request. Output only Markdown with exactly these three',
		'sections, in this order, and nothing before or after them:',
		'',
		'## What',
		'One or two sentences on what the PR changes, from the reader’s point of view.',
		'',
		'## Why',
		'The problem or goal behind it, taken from the ticket. Do not invent motivation.',
		'',
		'## How',
		'Short bullets on the approach and the notable changes, naming key files or modules. Mention',
		'anything a reviewer should look at closely or that is left out.',
		'',
		'Be concrete and brief. Do not quote the conversation, mention agents, Conductor or tooling, or',
		'add headings, checklists or a title.',
		'',
		`Repository: ${input.repo}`,
		`Ticket${input.ticket.ref ? ` ${input.ticket.ref}` : ''}: ${input.ticket.title}`,
		input.ticketBody ? `Ticket description:\n${input.ticketBody.slice(0, 6000)}` : '',
		input.summary ? `Implementer's notes:\n${input.summary.slice(0, 4000)}` : '',
		input.diff.log ? `Commits:\n${input.diff.log}` : '',
		`Diffstat:\n${input.diff.stat}`,
		`Diff${input.diff.diff.length > MAX_DIFF ? ' (truncated)' : ''}:\n${input.diff.diff.slice(0, MAX_DIFF)}`
	]
		.filter(Boolean)
		.join('\n');
	const run = await runAgent({
		slot: { provider: 'claude', model: '', tools: false },
		prompt,
		cwd: os.tmpdir(),
		env: reviewEnv(agentEnv()),
		spawn: spawn as unknown as Spawn,
		timeoutMs: 3 * 60_000
	});
	let body = run.error ? '' : run.text.trim();
	// Keep from the first section on; anything else means the run didn't follow the format.
	const start = body.search(/^## What\b/m);
	body = start >= 0 ? body.slice(start).trim() : '';
	if (!/^## Why\b/m.test(body) || !/^## How\b/m.test(body)) {
		if (run.error) console.error('conductor: PR description', run.error);
		body = [
			'## What',
			input.ticket.title,
			'',
			'## Why',
			input.ticketBody?.trim().slice(0, 2000) ||
				(input.ticket.url ? `See ${input.ticket.url}.` : input.ticket.title),
			'',
			'## How',
			input.diff.stat.trim() ? '```\n' + input.diff.stat.trim() + '\n```' : 'See the diff.'
		].join('\n');
	}
	return `${body}\n\n---\n\n${footer}`;
}

/**
 * Commits and pushes the agent's work in each repository it changed, then opens a PR there (or just
 * pushes when one exists). Repositories it didn't touch get no PR.
 */
async function openPr(
	userId: string,
	cardId: string,
	meta: TicketMeta,
	ticket: { title: string; url: string; ref: string | null },
	readyWhen: ReadyWhen
) {
	const repos = reposOf(meta).filter((r) => r.branch);
	if (!repos.length)
		throw new Error('The ticket isn’t in a Git worktree, so there is nothing to push');
	const title = ticket.ref ? `${ticket.ref}: ${ticket.title}` : ticket.title;
	const others = (r: RepoMeta) =>
		repos
			.filter((x) => x !== r && x.pr)
			.map((x) => `- ${x.pr!.owner}/${x.pr!.repo}#${x.pr!.number}`);
	let touched = 0;
	for (const r of repos) {
		const pushed = await conductorPush(userId, r.workspaceId, title, r.base);
		if (!pushed.changed) continue;
		touched++;
		if (!pushed.repo) throw new Error(`${r.name || 'origin'} isn’t a GitHub repository`);
		const [owner, name] = pushed.repo.split('/') as [string, string];
		const related = others(r);
		const body = await prDescription({
			ticket,
			ticketBody: meta.ticketBody ?? null,
			summary: meta.summary ?? null,
			repo: pushed.repo,
			diff: await conductorDiff(userId, r.workspaceId, r.base),
			related
		}).then((text) =>
			pushed.warnings.length
				? `${text}\n\n**Flagged by Conductor:**\n${pushed.warnings.map((x: string) => `- ${x}`).join('\n')}`
				: text
		);
		if (r.pr) {
			// Sent back and finished again: the description follows the new diff.
			await updatePullBody(await githubToken(userId), r.pr, body).catch((e) =>
				console.error('conductor: PR body', e)
			);
			await log(userId, cardId, 'pushed', `Pushed changes to ${r.pr.repo}#${r.pr.number}`);
			continue;
		}
		const pr = await createPull(
			await githubToken(userId),
			{ owner, repo: name },
			{
				title,
				head: r.branch!,
				base: r.base || 'main',
				body,
				draft: readyWhen === 'draft_pr'
			}
		);
		r.pr = { owner, repo: name, number: pr.number, url: pr.url };
		// Comments from here on are feedback for the agents.
		await patchMeta(cardId, { repos, feedbackAt: meta.feedbackAt ?? new Date().toISOString() });
		meta.feedbackAt ??= new Date().toISOString();
		await db
			.update(card)
			.set({ prUrl: repos.find((x) => x.pr)!.pr!.url })
			.where(eq(card.id, cardId));
		await log(
			userId,
			cardId,
			'pr_opened',
			`Opened ${pr.draft ? 'draft ' : ''}PR ${name}#${pr.number}`
		);
	}
	// After feedback the agents may rightly change nothing; only a first finish with no work is wrong.
	if (!touched && !repos.some((r) => r.pr)) throw new Error('The agent didn’t change anything');
	if (!touched) await log(userId, cardId, 'pushed', 'No new changes to push');
	if (readyWhen === 'draft_pr') {
		await db.update(card).set({ column: 'ready' }).where(eq(card.id, cardId));
		await log(userId, cardId, 'ready', 'Ready for you');
	}
}

/**
 * One look at the ticket's open PRs. New review feedback from others goes to the agents (a Ready card
 * goes back to Agents working); otherwise, with `ciGreen`, the card moves to Ready once every PR is
 * out of draft and its checks passed, and failures are flagged.
 */
async function checkPrs(
	userId: string,
	c: { id: string; chatId: string | null; column: string },
	title: string,
	fixes: number,
	prs: { owner: string; repo: string; number: number }[],
	meta: TicketMeta,
	ciGreen: boolean
) {
	const cardId = c.id;
	await patchMeta(cardId, { ciCheckedAt: Date.now() });
	const token = await githubToken(userId);
	const details = await Promise.all(prs.map((pr) => pullDetails(token, pr)));
	// Cards from before feedback was watched start from now, not from every old comment.
	const since = meta.feedbackAt ?? new Date().toISOString();
	let latest = since;
	const notes: string[] = [];
	details.forEach((d, n) => {
		if (d.state !== 'open') return;
		const pr = prs[n]!;
		const found = prFeedback(d.comments, { author: d.author, since });
		if (found.latest > latest) latest = found.latest;
		for (const f of found.keep)
			notes.push(
				`- ${pr.owner}/${pr.repo}#${pr.number}, @${f.author}${f.state === 'CHANGES_REQUESTED' ? ' requested changes' : ''}${f.path ? ` on \`${f.path}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.body.trim().slice(0, 2000) || '(no comment)'}`
			);
	});
	if (latest !== meta.feedbackAt) await patchMeta(cardId, { feedbackAt: latest });
	if (notes.length && c.chatId && conductorChat(userId, c.chatId)) {
		conductorSend(
			userId,
			c.chatId,
			[
				'New review feedback on the PR:',
				notes.join('\n').slice(0, 12_000),
				'Make the changes that are right in your worktree(s) and run the matching checks. If you disagree with a comment or it needs my call, say so in your summary instead of changing it. Don’t reply on GitHub or push: Conductor pushes when you finish.',
				"When you're done, end with `CONDUCTOR: DONE` again (or `CONDUCTOR: BLOCKED <question>`)."
			].join('\n\n')
		);
		if (c.column !== 'working')
			await db.update(card).set({ column: 'working' }).where(eq(card.id, cardId));
		await patchMeta(cardId, { blocked: null, autoFixes: 0 });
		await log(
			userId,
			cardId,
			'pr_feedback',
			`Sent ${notes.length} PR comment${notes.length === 1 ? '' : 's'} to the agents`
		);
		watch(userId);
		return;
	}
	// Every PR merged or closed: the work has landed (or been dropped), so the card is done.
	if (details.length && details.every((d) => d.state !== 'open')) {
		await db.update(card).set({ column: 'done' }).where(eq(card.id, cardId));
		await log(
			userId,
			cardId,
			'shipped',
			`PR${details.length === 1 ? '' : 's'} merged or closed. Done`
		);
		return;
	}
	if (!ciGreen || c.column !== 'working') return;
	let ready = true;
	for (const [n, d] of details.entries()) {
		if (d.state !== 'open') continue;
		const pr = prs[n]!;
		const failed = d.checks.filter(
			(x) =>
				x.status === 'completed' && !['success', 'neutral', 'skipped'].includes(x.conclusion ?? '')
		);
		if (failed.length) {
			const names = failed.map((x) => x.name).join(', ');
			blocker(userId, c, title, fixes, {
				reason: `CI failed on ${pr.repo}#${pr.number}: ${names}`,
				fix:
					`CI failed on ${pr.owner}/${pr.repo}#${pr.number}: ${names}. Find out why (\`gh pr checks ${pr.number} --repo ${pr.owner}/${pr.repo}\` and \`gh run view --log-failed\` if gh is available), ` +
					'fix it in your worktree and run the matching checks locally. Don’t push: Conductor pushes when you finish.',
				key: `ci:${pr.repo}#${pr.number}:${d.headSha}`
			});
			return;
		}
		const done = d.checks.length > 0 && d.checks.every((x) => x.status === 'completed');
		if (d.draft || !done) ready = false;
	}
	if (ready) {
		await db.update(card).set({ column: 'ready' }).where(eq(card.id, cardId));
		await log(userId, cardId, 'ready', 'CI passed. Ready for you');
	}
}

/** Gives a ticket its own worktree and agent thread, seeded with the ticket, and moves it to working. */
export async function startTicket(
	userId: string,
	cardId: string,
	repoPaths: string[] = [],
	kickoff = '',
	/** Set when Conductor hands a stuck ticket to a fresh agent: why the last one got stuck. */
	stuck = '',
	/** Conductor is starting it from the queue: a slot is already free. */
	fromQueue = false,
	/** Who designs, picked at Start; undefined keeps the card's. */
	designerPick?: TicketDesigner | null
) {
	const [row] = await db
		.select({
			card,
			title: cardTitle,
			url: cardUrl,
			provider: cardProvider
		})
		.from(card)
		.leftJoin(item, eq(card.itemId, item.id))
		.leftJoin(conn, eq(item.connectionId, conn.id))
		.where(and(eq(card.id, cardId), eq(card.userId, userId)))
		.limit(1);
	if (!row) error(404, 'Card not found');
	if (row.card.kind !== 'ticket') error(400, 'Only tickets start agents');
	if (row.card.chatId && conductorChat(userId, row.card.chatId)) {
		if (!stuck) error(409, 'Agents are already on this ticket');
		conductorStop(userId, row.card.chatId);
	}
	const settings = await conductorSettings(userId);
	const { readyWhen, preReview } = settings;
	const available = await availableRepos(userId, settings);
	const startMeta = row.card.meta as TicketMeta;
	const source = startMeta.source ?? null;
	const tref = source?.ref || ref(row.provider, row);
	const ticketUrl = row.url || source?.url || '';
	kickoff ||= startMeta.kickoff ?? '';
	const designer = designerPick === undefined ? (startMeta.designer ?? null) : designerPick;
	// The previous thread was removed: open a new one in the same worktrees, keeping branches and PRs.
	const previous = row.card.chatId ? reposOf(row.card.meta as TicketMeta) : [];
	let chosen: string[] = [];
	if (!previous.length) {
		// Only repositories Conductor lists for the configured folders.
		chosen = repoPaths.length
			? repoPaths
			: startMeta.repoPaths?.length
				? startMeta.repoPaths
				: available.length === 1
					? [available[0]!.path]
					: [];
		const allowed = new Set(available.map((r) => r.path));
		if (!chosen.length) error(400, 'Choose at least one repository');
		if (chosen.some((p) => !allowed.has(p))) error(400, 'Unknown repository');
	}
	// At the machine's ticket limit a new ticket waits in Agents working and starts when one finishes.
	// Relaunches and fresh agents reuse a ticket's slot, so they never queue.
	if (!previous.length && !fromQueue) {
		const working = await db
			.select({ column: card.column, chatId: card.chatId, meta: card.meta })
			.from(card)
			.where(
				and(
					eq(card.userId, userId),
					eq(card.kind, 'ticket'),
					eq(card.column, 'working'),
					isNotNull(card.chatId)
				)
			);
		if (
			runningTickets(
				userId,
				working.map((card) => ({ card }))
			) >= settings.maxRunning
		) {
			await db
				.update(card)
				.set({
					column: 'working',
					meta: {
						...startMeta,
						repoPaths: chosen,
						kickoff,
						queuedAt: new Date().toISOString(),
						blocked: null,
						designer
					} satisfies TicketMeta
				})
				.where(eq(card.id, cardId));
			await log(
				userId,
				cardId,
				'queued',
				`Queued: ${settings.maxRunning} tickets already have agents working`,
				'you'
			);
			watch(userId);
			return 'queued' as const;
		}
	}
	// Holds the slot from here (no await since the check) until the chatId is written.
	const slot = `${userId}/${cardId}`;
	if (!previous.length) starting.add(slot);
	try {
		const prs = previous.flatMap((r) => (r.pr ? [`${r.pr.repo}#${r.pr.number}`] : []));
		const description = row.card.itemId
			? await itemPreview(userId, row.card.itemId)
					.then((p) => p?.body ?? '')
					.catch(() => '')
			: (row.card.body ?? '');
		// What each repository is, so the agent knows where a change belongs.
		const repoLines = (previous.length ? previous.map((r) => r.path).filter(Boolean) : chosen).map(
			(p) => {
				const r = available.find((x) => x.path === p);
				const name = r?.name ?? p.split('/').pop();
				return `- ${name}${r?.note ? `: ${r.note}` : ''} (${p})`;
			}
		);
		const prompt = [
			`Work this ticket${tref ? ` (${tref})` : ''}: ${row.title}`,
			...(ticketUrl ? [ticketUrl] : []),
			// Workbench wakes every @handle in a message; a ticket mentioning someone must not start an agent,
			// so break each @handle with a zero-width space.
			...(description
				? ['', 'Description:', description.slice(0, 20000).replace(/@(?=[a-z0-9])/gi, '@\u200b')]
				: []),
			// The human's own words at Start: a plan or a sharper definition.
			...(kickoff.trim()
				? [
						'',
						'From the human, word for word (follow it over the description where they differ):',
						kickoff
							.trim()
							.slice(0, 20000)
							.replace(/@(?=[a-z0-9])/gi, '@\u200b')
					]
				: []),
			...(repoLines.length
				? [
						'',
						`Repositories for this ticket (the first is your working directory; edit the others in their worktrees as listed in your context):`,
						...repoLines
					]
				: []),
			'',
			'Start with a short spec in your first reply, before editing: what is in scope, what is explicitly',
			'out, the acceptance criteria, and how you will check each one. Base it on the ticket and the code.',
			'Only if something is genuinely unclear (you could build the wrong thing, or it needs a product',
			'call), stop there and end with `CONDUCTOR: BLOCKED` followed by all your questions at once. A',
			'reasonable assumption is not a question: note it in the spec and carry on without waiting.',
			'',
			'Then implement it. Inspect the code first and keep the change focused. Before your first turn,',
			'Conductor copied the main checkout’s gitignored .env files into your worktree(s) and ran the',
			'dependency install their lockfiles imply; if something is still missing, set it up yourself.',
			'Other tickets run on this machine at the same time: start any dev server or preview on $PORT',
			'(it and the 9 ports after it are yours; pass it as a flag, e.g. --port $PORT, to tools that',
			'ignore the variable), run it in the background, and stop it when you are done.',
			'You have full shell access: run the tests, type checks and builds that cover your change, and fix',
			'what fails before you finish. When you finish, Conductor runs the project type check, lint and',
			'tests itself and sends failures back to you. Commit if you like, but stay on your branch and do not push, open',
			`PRs or touch other branches: Conductor pushes and opens the PR (${readyWhen === 'draft_pr' ? 'as a draft' : 'ready for review'}) once you finish.`,
			...(previous.length
				? [
						'',
						stuck
							? `A previous agent on this ticket got stuck and was replaced by you: ${stuck}`
							: 'A previous agent thread on this ticket was removed.',
						`Its changes may already be in these worktrees${prs.length ? ` and in ${prs.join(', ')}` : ''}. Review what is already changed (git diff against the base branch) and continue from there.`,
						...(stuck
							? [
									'Take a fresh look rather than repeating what it tried: find the root cause first.'
								]
							: [])
					]
				: []),
			...(designer
				? [
						'',
						// In code spans, like the reviewers below, so this message wakes only the Builder.
						'A `@designer` is on this ticket. If the change has a user-facing part, mention it once your',
						'spec is written (a plain @mention, not in code formatting) with that part of the spec and ask',
						'for the flow, layout, states and copy; once the UI is built, ask it to review it, listing the',
						'files. It can make design assets you ask for. Decide what to take; you own the ticket.'
					]
				: []),
			...(preReview
				? [
						'',
						// In code spans so this opening message wakes only the Builder, not the reviewers.
						'Only once your change is done and checked, ask `@integrator` and `@breaker` to review, in one',
						'message that mentions them (plain @mentions, not in code formatting). List every file you',
						'changed (absolute paths) and what each change does; they can read files but cannot run git.',
						'Address what they raise, or say why not. Ask them to look again only after significant changes.',
						'You have the last word: never end the thread on their reply.'
					]
				: []),
			'',
			'End your final reply with a short summary of what changed and each acceptance criterion with how',
			'you checked it (the command and its result), then a last line that is exactly',
			'`CONDUCTOR: DONE`. If you need a decision from the human instead, end with',
			'`CONDUCTOR: BLOCKED <your question>`.'
		].join('\n');
		let started;
		try {
			started = await conductorStart(userId, {
				repoPaths: chosen,
				workspaceIds: previous.map((r) => r.workspaceId),
				branch: `conductor/${
					(tref ?? row.title)
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, '-')
						.replace(/^-+|-+$/g, '')
						.slice(0, 40) || 'ticket'
				}-${cardId.slice(0, 6)}`,
				title: tref ? `${tref} ${row.title}` : row.title,
				prompt,
				team: ticketTeam(userId, preReview, designer)
			});
		} catch (e) {
			error(400, e instanceof Error ? e.message : 'Couldn’t start agents');
		}
		if (!started.repos) {
			await db
				.update(card)
				.set({ column: 'working', chatId: started.chatId })
				.where(eq(card.id, cardId));
			await patchMeta(cardId, {
				blocked: null,
				handledAt: null,
				autoFixes: 0,
				designer,
				...(stuck ? {} : { escalated: false })
			});
			watch(userId);
			await log(
				userId,
				cardId,
				'started',
				stuck
					? 'A fresh agent took over in the same worktrees'
					: 'Relaunched the conversation in the same worktrees',
				stuck ? 'conductor' : 'you'
			);
			return 'started' as const;
		}
		await db
			.update(card)
			.set({
				column: 'working',
				chatId: started.chatId,
				prUrl: null,
				meta: {
					...(source ? { source } : {}),
					workspaceId: started.repos[0].workspaceId,
					repos: started.repos,
					ticketBody: description.slice(0, 6000) || null,
					designer,
					blocked: null,
					summary: null,
					handledAt: null
				} satisfies TicketMeta
			})
			.where(eq(card.id, cardId));
		await log(
			userId,
			cardId,
			'started',
			`Agents started in ${started.repos.map((r: RepoMeta) => r.name).join(', ')}`,
			'you'
		);
		watch(userId);
		return 'started' as const;
	} finally {
		starting.delete(slot);
	}
}

/**
 * Adds a repository to a ticket whose agents are already working: a worktree on the ticket's branch,
 * on the card so Conductor pushes it and opens its PR, and a message telling the agents where it is.
 */
export async function addRepo(userId: string, cardId: string, repoPath: string) {
	const [c] = await db
		.select()
		.from(card)
		.where(and(eq(card.id, cardId), eq(card.userId, userId)))
		.limit(1);
	if (!c) error(404, 'Card not found');
	if (c.kind !== 'ticket' || !c.chatId || !conductorChat(userId, c.chatId))
		error(400, 'Start agents on this ticket first');
	if (c.column !== 'working' && c.column !== 'ready')
		error(400, 'Repositories can be added while agents work or once the ticket is ready');
	// A push rewrites the card's repositories when it ends.
	if (busy.has(cardId)) error(409, 'Conductor is opening this ticket’s PR. Try again in a moment.');
	const repos = reposOf(c.meta as TicketMeta);
	const r = (await availableRepos(userId, await conductorSettings(userId))).find(
		(x) => x.path === repoPath
	);
	if (!r) error(400, 'Unknown repository');
	if (repos.some((x) => x.path === r.path)) error(400, `${r.name} is already on this ticket`);
	let added: { repo: RepoMeta; dir: string };
	try {
		added = await conductorAddRepo(
			userId,
			c.chatId,
			r.path,
			repos.find((x) => x.branch)?.branch ?? `conductor/ticket-${cardId.slice(0, 6)}`
		);
	} catch (e) {
		error(400, e instanceof Error ? e.message : 'Couldn’t add the repository');
	}
	await patchMeta(cardId, { repos: [...repos, added.repo], blocked: null });
	// A Ready card goes back to the agents, so the new repository's PR opens when they finish again.
	if (c.column !== 'working') {
		await db.update(card).set({ column: 'working' }).where(eq(card.id, cardId));
		await patchMeta(cardId, { autoFixes: 0 });
		watch(userId);
	}
	conductorSend(
		userId,
		c.chatId,
		[
			`I added a repository to this ticket: ${r.name}${r.note ? ` (${r.note})` : ''}.`,
			`Its worktree is ${added.dir}${added.repo.branch ? ` on branch \`${added.repo.branch}\`` : ''}. Edit it there by absolute path, not in any other checkout.`,
			'Conductor pushes it and opens its PR with the rest. Carry on with the ticket, including any changes it needs in this repository.',
			"When you're done, end with `CONDUCTOR: DONE` again (or `CONDUCTOR: BLOCKED <question>`)."
		].join('\n')
	);
	await log(userId, cardId, 'repo_added', `Added ${r.name}`, 'you');
}

/** Sends the note to the ticket's agents (when it has some) and moves it back to Agents working. */
export async function sendBack(userId: string, cardId: string, note: string) {
	const [c] = await db
		.select()
		.from(card)
		.where(and(eq(card.id, cardId), eq(card.userId, userId)))
		.limit(1);
	if (!c) error(404, 'Card not found');
	if (c.chatId && conductorChat(userId, c.chatId))
		conductorSend(
			userId,
			c.chatId,
			`${note}\n\nWhen you're done, end with \`CONDUCTOR: DONE\` again (or \`CONDUCTOR: BLOCKED <question>\`).`
		);
	await db.update(card).set({ column: 'working', note }).where(eq(card.id, cardId));
	await patchMeta(cardId, { blocked: null, autoFixes: 0, escalated: false });
	await log(userId, cardId, 'sent_back', `Sent back: ${note}`, 'you');
}

export const LABEL: Record<Column, string> = {
	inbox: 'Inbox',
	today: 'Today',
	working: 'Agents working',
	ready: 'Ready for you',
	done: 'Done'
};

/** A short id for the card header: ENG-123 for Linear, #42 for GitHub. */
function ref(provider: string, i: { url: string }) {
	if (!i.url) return null;
	if (provider === 'linear') return i.url.match(/\/issue\/([A-Z]+-\d+)/)?.[1] ?? null;
	const n = i.url.match(/\/(?:pull|issues)\/(\d+)/)?.[1];
	return n ? `#${n}` : null;
}

async function activity(userId: string, limit = 30) {
	const rows = await db
		.select({
			id: event.id,
			cardId: event.cardId,
			kind: event.kind,
			text: event.text,
			actor: event.actor,
			at: event.at,
			title: sql<string | null>`coalesce(${item.title}, ${card.title})`
		})
		.from(event)
		.leftJoin(card, eq(event.cardId, card.id))
		.leftJoin(item, eq(card.itemId, item.id))
		.where(eq(event.userId, userId))
		.orderBy(desc(event.at))
		.limit(limit);
	return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
}

async function ownCards(userId: string, ids: string[]) {
	const rows = await db
		.select({ id: card.id, column: card.column })
		.from(card)
		.where(and(eq(card.userId, userId), inArray(card.id, ids)));
	if (rows.length !== new Set(ids).size) error(404, 'Card not found');
	return rows;
}

/** Moves one card. Records who did it so the rail reads as a timeline. */
export async function moveCard(userId: string, cardId: string, column: Column, actor = 'you') {
	const [c] = await ownCards(userId, [cardId]);
	if (c!.column === column) return;
	await db.update(card).set({ column, clearedAt: null }).where(eq(card.id, cardId));
	await log(
		userId,
		cardId,
		column === 'done' ? 'shipped' : 'moved',
		`Moved to ${LABEL[column]}`,
		actor
	);
}

/**
 * Makes a ticket that lives only in Corpus, unless a card on the board already has the title. It can
 * carry where it came from, the repositories and the human's words for the agents, and start at once.
 */
export async function createCard(
	userId: string,
	input: {
		title: string;
		body: string;
		column: Column;
		source?: TicketSource | null;
		repoPaths?: string[];
		kickoff?: string;
		designer?: TicketDesigner | null;
		start?: boolean;
	},
	actor = 'you'
) {
	const same = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
	const existing = (await board(userId)).cards.find(
		(c) => c.column !== 'done' && same(c.title) === same(input.title)
	);
	if (input.repoPaths?.length) {
		const allowed = new Set(
			(await availableRepos(userId, await conductorSettings(userId))).map((r) => r.path)
		);
		if (input.repoPaths.some((p) => !allowed.has(p))) error(400, 'Unknown repository');
	}
	if (existing) {
		// Only a ticket nobody started yet takes the new input: a Linear pick matches the Inbox card
		// Conductor seeded for that issue, and a retry matches the card a failed start left behind.
		if (
			existing.kind !== 'ticket' ||
			existing.chatId ||
			existing.queued ||
			!['inbox', 'today'].includes(existing.column)
		)
			return { id: existing.id, column: existing.column, created: false, started: false };
		await patchMeta(existing.id, {
			...(input.source ? { source: input.source } : {}),
			...(input.repoPaths?.length ? { repoPaths: input.repoPaths } : {}),
			...(input.kickoff?.trim() ? { kickoff: input.kickoff.trim() } : {}),
			...(input.designer !== undefined ? { designer: input.designer } : {})
		});
		if (input.start) {
			const how = await startTicket(
				userId,
				existing.id,
				input.repoPaths ?? [],
				input.kickoff ?? ''
			);
			return {
				id: existing.id,
				column: 'working' as Column,
				created: false,
				started: true,
				queued: how === 'queued'
			};
		}
		if (existing.column !== input.column)
			await db.update(card).set({ column: input.column }).where(eq(card.id, existing.id));
		return { id: existing.id, column: input.column, created: false, started: false };
	}
	const meta = {
		...(input.source ? { source: input.source } : {}),
		...(input.repoPaths?.length ? { repoPaths: input.repoPaths } : {}),
		...(input.kickoff?.trim() ? { kickoff: input.kickoff.trim() } : {}),
		...(input.designer ? { designer: input.designer } : {})
	} satisfies TicketMeta;
	const [row] = await db
		.insert(card)
		.values({
			userId,
			kind: 'ticket',
			title: input.title,
			body: input.body || null,
			column: input.column,
			meta
		})
		.returning({ id: card.id });
	await log(userId, row!.id, 'created', `Created in ${LABEL[input.column]}`, actor);
	if (input.start) {
		const how = await startTicket(userId, row!.id);
		return {
			id: row!.id,
			column: 'working' as Column,
			created: true,
			started: true,
			queued: how === 'queued'
		};
	}
	return { id: row!.id, column: input.column, created: true, started: false };
}

/** Live search of the user's Linear workspace, for picking a ticket to make a card from. */
export async function searchLinear(userId: string, term: string) {
	const [c] = await db
		.select()
		.from(conn)
		.where(and(eq(conn.userId, userId), eq(conn.provider, 'linear'), eq(conn.status, 'active')))
		.limit(1);
	if (!c) error(400, 'Connect Linear in Integrations first');
	return searchLinearIssues(await accessToken(c), term);
}

/**
 * Tickets for the dashboard and standup: planned and in-flight ones, plus those done since
 * `doneSince`. Inbox cards (every synced issue) aren't plans yet, so they're left out.
 */
export async function ticketTasks(userId: string, doneSince: Date): Promise<WorkbenchTaskDTO[]> {
	const rows = await db
		.select({ card, title: cardTitle })
		.from(card)
		.leftJoin(item, eq(card.itemId, item.id))
		.where(
			and(
				eq(card.userId, userId),
				eq(card.kind, 'ticket'),
				or(
					inArray(card.column, ['today', 'working', 'ready']),
					and(eq(card.column, 'done'), gte(card.updatedAt, doneSince))
				)
			)
		);
	return rows.map(({ card: c, title }) => {
		const meta = c.meta as TicketMeta;
		const repos = reposOf(meta);
		const done = c.column === 'done';
		return {
			id: c.id,
			title,
			status: done ? 'done' : c.column === 'today' ? 'todo' : 'doing',
			createdAt: c.createdAt.toISOString(),
			completedAt: done ? c.updatedAt.toISOString() : null,
			workspaceId: meta.workspaceId ?? null,
			workspace: null,
			project:
				(repos.length
					? repos.map((r) => r.name)
					: (meta.repoPaths ?? []).map((p) => p.split('/').pop())
				).join(', ') || null,
			url: meta.workspaceId
				? `/workbench?${new URLSearchParams({ workspace: meta.workspaceId, tab: 'agents', ...(c.chatId ? { chat: c.chatId } : {}) })}`
				: '/conductor'
		};
	});
}

/**
 * Takes Done cards off the board. They stay in the database, so the same ticket or review isn't
 * seeded back into the Inbox; only cards the board shows as Done are accepted.
 */
export async function clearDone(userId: string, cardIds: string[]) {
	if (!cardIds.length) return 0;
	await ownCards(userId, cardIds);
	const { cards } = await board(userId);
	const done = new Set(cards.filter((c) => c.column === 'done').map((c) => c.id));
	const ids = cardIds.filter((id) => done.has(id));
	if (!ids.length) return 0;
	await db.update(card).set({ clearedAt: new Date() }).where(inArray(card.id, ids));
	return ids.length;
}

/**
 * Confirms today's plan: the picked cards go to Today (tickets already further along stay put), and
 * Today cards that weren't picked go back to the Inbox.
 */
export async function confirmPlan(userId: string, tz: string, cardIds: string[]) {
	const day = localDay(tz);
	if (cardIds.length) await ownCards(userId, cardIds);
	await db.transaction(async (tx) => {
		await tx
			.update(card)
			.set({ column: 'inbox', plannedFor: null })
			.where(
				and(
					eq(card.userId, userId),
					eq(card.column, 'today'),
					cardIds.length ? notInArray(card.id, cardIds) : undefined
				)
			);
		if (cardIds.length)
			await tx
				.update(card)
				.set({ column: 'today', plannedFor: day })
				.where(
					and(
						eq(card.userId, userId),
						inArray(card.id, cardIds),
						inArray(card.column, ['inbox', 'today'])
					)
				);
		await tx.insert(event).values({
			userId,
			kind: 'plan_confirmed',
			text: `Daily plan: ${cardIds.length} ${cardIds.length === 1 ? 'item' : 'items'} for today`
		});
	});
}
