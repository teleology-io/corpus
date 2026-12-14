// Integration Review for the signed-in user: database, GitHub and the background run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { error } from '@sveltejs/kit';
import { and, desc, eq, gte, inArray, isNull, ne, notInArray, or } from 'drizzle-orm';
import { db, schema } from '@corpus/db';
import { accessToken } from '@corpus/db/connections';
import {
	parsePullRef,
	postLineComment,
	postPullReview,
	pullDetails,
	pullDiff,
	pullHeads,
	pullLineComments,
	pullTarball,
	replyLineComment,
	type PullHead,
	type PullRef
} from '@corpus/core/integrations';
import { agentEnv, command } from '../wrx/core.js';
import { reviewEnded } from '../wrx/index.js';
import { buildBundle, countImporters, removeTree } from './bundle';
import { liveFindings, uniqueIds, type Finding } from './findings';
import { DEFAULT_SLOTS, resolveSlots, reviewPullRequest, ROLES } from './orchestrate';
import { buildGithubReview } from './post';
import { PERSONAS } from './prompts';
import {
	InvalidReviewerSettings,
	normalizeReviewerSettings,
	readReviewerSettings,
	writeReviewerSettings
} from './reviewers';
import {
	createProgress,
	progressReporter,
	progressView,
	stageTimings,
	type ReviewProgress
} from './progress';
import { reviewEnv, runAgent, type ReviewProvider, type Spawn } from './runner';

const { prReview: review, integrationItem: item, integrationConnection: conn } = schema;

// Survives Vite HMR like Workbench's hosts. userId -> (PR item id -> review id, '' while starting).
// Reviews run in parallel up to MAX_CONCURRENT per user, one at a time per PR.
const MAX_CONCURRENT = 3;
const active: Map<string, Map<string, string>> = ((
	globalThis as { __prReviewRuns?: Map<string, Map<string, string>> }
).__prReviewRuns ??= new Map());
const runsOf = (userId: string) => {
	let runs = active.get(userId);
	if (!runs) active.set(userId, (runs = new Map()));
	return runs;
};
const release = (userId: string, itemId: string) => {
	const runs = active.get(userId);
	runs?.delete(itemId);
	if (runs && !runs.size) active.delete(userId);
};

// Review id -> what that run is doing. Survives HMR for the same reason.
const liveProgress: Map<string, ReviewProgress> = ((
	globalThis as { __prReviewProgress?: Map<string, ReviewProgress> }
).__prReviewProgress ??= new Map());

// Review id -> its abort switch, so Stop can kill the reviewer processes. Survives HMR too.
const controllers: Map<string, AbortController> = ((
	globalThis as { __prReviewAbort?: Map<string, AbortController> }
).__prReviewAbort ??= new Map());

const userDir = (userId: string) =>
	path.join(path.resolve(process.env.WRX_DATA || '.wrx'), userId.replace(/[^\w-]/g, '_'));
const bundleDir = (userId: string, id: string) => path.join(userDir(userId), 'pr-reviews', id);
const settingsFile = (userId: string) => path.join(userDir(userId), 'review-settings.json');

/** Each reviewer as the settings dialog edits it, with the built-in persona to restore. */
export function getReviewerSettings(userId: string) {
	const settings = readReviewerSettings(settingsFile(userId));
	return {
		reviewers: ROLES.map((role) => ({
			role,
			model: settings[role].model,
			persona: settings[role].persona ?? PERSONAS[role],
			defaultPersona: PERSONAS[role]
		})),
		voice: { model: settings.voice.model, persona: settings.voice.persona ?? '' }
	};
}

export function saveReviewerSettings(userId: string, input: unknown) {
	try {
		writeReviewerSettings(settingsFile(userId), normalizeReviewerSettings(input));
	} catch (e) {
		if (e instanceof InvalidReviewerSettings) error(400, e.message);
		throw e;
	}
}

// Which CLIs exist rarely changes; probing both on every run cost a few seconds of setup.
const INSTALLED_TTL_MS = 5 * 60_000;
let installedCache: { at: number; value: Promise<Record<ReviewProvider, boolean>> } | null = null;
function installed(): Promise<Record<ReviewProvider, boolean>> {
	if (installedCache && Date.now() - installedCache.at < INSTALLED_TTL_MS)
		return installedCache.value;
	const value = probeInstalled();
	installedCache = { at: Date.now(), value };
	// Only a working setup is remembered, so installing a missing CLI takes effect on the next run.
	void value.then((v) => !v.claude && (installedCache = null));
	return value;
}
async function probeInstalled(): Promise<Record<ReviewProvider, boolean>> {
	const probe = (name: string) =>
		command(name, ['--version'], { timeout: 5000, env: agentEnv() }).then(
			() => true,
			() => false
		);
	const [claude, codex] = await Promise.all([probe('claude'), probe('codex')]);
	return { claude, codex };
}

/** A running row with no live run belongs to a server that restarted. */
async function markInterrupted(userId: string) {
	const running = [...(active.get(userId)?.values() ?? [])].filter(Boolean);
	await db
		.update(review)
		.set({ status: 'interrupted', error: 'The server restarted during this review.' })
		.where(
			and(
				eq(review.userId, userId),
				eq(review.status, 'running'),
				running.length ? notInArray(review.id, running) : undefined
			)
		);
}

// Posting a review clears the request on GitHub, which resolves the item. A PR you reviewed stays
// listed this long after that, while it's open, so you can re-review the author's fixes.
const FOLLOW_DAYS = 30;
const HEADS_TTL_MS = 60_000;

type HeadsEntry = { key: string; at: number; heads: Record<string, PullHead> };
// userId -> the last live lookup, so the 5s poll during a run doesn't call GitHub each time.
const headsCache: Map<string, HeadsEntry> = ((
	globalThis as { __prReviewHeads?: Map<string, HeadsEntry> }
).__prReviewHeads ??= new Map());

const nodeId = (externalId: string) => externalId.slice(externalId.indexOf(':') + 1);

/** Current state and head by external id. Best effort: a failed lookup just shows no live state. */
async function liveHeads(
	userId: string,
	rows: { externalId: string; connection: typeof conn.$inferSelect }[]
) {
	const key = rows
		.map((r) => r.externalId)
		.sort()
		.join(',');
	const cached = headsCache.get(userId);
	if (cached && cached.key === key && Date.now() - cached.at < HEADS_TTL_MS) return cached.heads;
	const byConnection = new Map<string, typeof rows>();
	for (const r of rows)
		byConnection.set(r.connection.id, [...(byConnection.get(r.connection.id) ?? []), r]);
	const heads: Record<string, PullHead> = {};
	await Promise.all(
		[...byConnection.values()].map(async (group) => {
			try {
				const found = await pullHeads(
					await accessToken(group[0].connection),
					group.map((r) => nodeId(r.externalId))
				);
				for (const r of group) {
					const h = found[nodeId(r.externalId)];
					if (h) heads[r.externalId] = h;
				}
			} catch (e) {
				console.warn('[pr-review] live PR lookup failed:', (e as Error).message);
			}
		})
	);
	headsCache.set(userId, { key, at: Date.now(), heads });
	return heads;
}

/**
 * Open PRs that asked for your review, plus open ones you reviewed after GitHub cleared the request,
 * each with its newest review and the PR's current head.
 */
export async function listExternalReviews(userId: string) {
	await markInterrupted(userId);
	const reviews = await db
		.select()
		.from(review)
		.where(eq(review.userId, userId))
		.orderBy(desc(review.createdAt));
	const reviewed = [...new Set(reviews.map((r) => r.itemId))];
	const cutoff = new Date(Date.now() - FOLLOW_DAYS * 86_400_000);
	const rows = await db
		.select({
			id: item.id,
			externalId: item.externalId,
			title: item.title,
			subtitle: item.subtitle,
			url: item.url,
			state: item.state,
			updatedAt: item.externalUpdatedAt,
			resolvedAt: item.resolvedAt,
			payload: item.payload,
			connection: conn
		})
		.from(item)
		.innerJoin(conn, eq(item.connectionId, conn.id))
		.where(
			and(
				eq(conn.userId, userId),
				eq(conn.provider, 'github'),
				eq(item.kind, 'review_request'),
				reviewed.length
					? or(
							isNull(item.resolvedAt),
							and(inArray(item.id, reviewed), gte(item.resolvedAt, cutoff))
						)
					: isNull(item.resolvedAt)
			)
		)
		.orderBy(desc(item.externalUpdatedAt));
	// The worker records why an item left the feed; a merged or closed PR has nothing left to review.
	const items = rows.filter((i) => {
		const outcome = (i.payload as { outcome?: string } | null)?.outcome;
		return !i.resolvedAt || (outcome !== 'merged' && outcome !== 'closed');
	});
	const heads = await liveHeads(userId, items);
	const withProgress = (r: (typeof reviews)[number]) => {
		const progress = liveProgress.get(r.id);
		return {
			...r,
			findings: withUniqueIds(r.findings),
			progress: progress ? progressView(progress) : null
		};
	};
	return (
		items
			// Merged or closed after the request cleared, which the worker no longer sees.
			.filter((i) => !i.resolvedAt || (heads[i.externalId]?.state ?? 'OPEN') === 'OPEN')
			.map(({ connection: _, externalId, payload, resolvedAt, ...i }) => {
				const latest = reviews.find((r) => r.itemId === i.id);
				return {
					...i,
					author: (payload as { author?: string } | null)?.author ?? null,
					/** GitHub no longer lists you as a requested reviewer, usually because you reviewed it. */
					requestCleared: !!resolvedAt,
					/** The PR's head now, when GitHub answered. Differs from the review's after a push. */
					headSha: heads[externalId]?.headSha ?? null,
					/** Your approval of that head on GitHub, made here or on GitHub itself. */
					approvedUrl: heads[externalId]?.approvedUrl ?? null,
					review: latest ? withProgress(latest) : null
				};
			})
	);
}

async function ownItem(userId: string, itemId: string) {
	const [row] = await db
		.select({ subtitle: item.subtitle, connection: conn })
		.from(item)
		.innerJoin(conn, eq(item.connectionId, conn.id))
		.where(and(eq(item.id, itemId), eq(conn.userId, userId), eq(conn.provider, 'github')))
		.limit(1);
	const ref = parsePullRef(row?.subtitle);
	if (!row || !ref) error(404, 'Pull request not found');
	return { connection: row.connection, ref };
}

// Reviews stored before ids were made unique can repeat one, so ids are fixed up on every read.
const withUniqueIds = (findings: Record<string, unknown>[]) =>
	uniqueIds(findings as unknown as Finding[]) as unknown as Record<string, unknown>[];

async function ownReview(userId: string, reviewId: string) {
	const [row] = await db
		.select()
		.from(review)
		.where(and(eq(review.id, reviewId), eq(review.userId, userId)))
		.limit(1);
	if (!row) error(404, 'Review not found');
	return { ...row, findings: withUniqueIds(row.findings) };
}

/** The PR's current diff with its line comments, for reading and commenting next to the findings. */
export async function externalReviewDiff(userId: string, itemId: string) {
	const { connection, ref } = await ownItem(userId, itemId);
	const token = await accessToken(connection);
	const [diff, threads] = await Promise.all([pullDiff(token, ref), pullLineComments(token, ref)]);
	// commitSha is the live head new comments anchor to; the client keys its cache on its own headSha.
	return { ...diff, commitSha: threads.headSha, comments: threads.comments };
}

const MAX_LINE_COMMENT_LENGTH = 20000;
const commentText = (body: unknown) => {
	const text = typeof body === 'string' ? body.trim() : '';
	if (!text) error(400, 'Write a comment first.');
	if (text.length > MAX_LINE_COMMENT_LENGTH) error(400, 'That comment is too long.');
	return text;
};

/**
 * Posts your own line comment to GitHub right away, as written. GitHub refuses lines outside the diff
 * and ranges that cross hunks, and that refusal comes back as the error.
 */
export async function postExternalLineComment(
	userId: string,
	itemId: string,
	input: Record<string, unknown>
) {
	const { connection, ref } = await ownItem(userId, itemId);
	const line = Number(input.line);
	const startLine = Number(input.startLine) || undefined;
	const side = input.side === 'LEFT' ? 'LEFT' : 'RIGHT';
	if (typeof input.path !== 'string' || !input.path || !Number.isInteger(line) || line < 1)
		error(400, 'Pick a line in the diff.');
	if (typeof input.commitSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(input.commitSha))
		error(400, 'Reload the diff and try again.');
	await postLineComment(await accessToken(connection), ref, {
		commitSha: input.commitSha,
		path: input.path,
		line,
		side,
		startLine,
		body: commentText(input.body)
	});
}

/** Replies to an existing line comment's conversation on GitHub right away. */
export async function replyExternalLineComment(
	userId: string,
	itemId: string,
	commentId: unknown,
	body: unknown
) {
	const { connection, ref } = await ownItem(userId, itemId);
	const id = Number(commentId);
	if (!Number.isSafeInteger(id) || id < 1) error(400, 'Comment not found');
	await replyLineComment(await accessToken(connection), ref, id, commentText(body));
}

/** Starts in the background and returns the running row. Failures end up on the row, not lost. */
export async function startExternalReview(userId: string, itemId: string) {
	const runs = runsOf(userId);
	if (runs.has(itemId)) error(409, 'This pull request is already being reviewed.');
	if (runs.size >= MAX_CONCURRENT)
		error(409, `${MAX_CONCURRENT} reviews are already running. Try again when one finishes.`);
	// Claimed before the first await, so a double click can't start two runs.
	runs.set(itemId, '');
	try {
		const { connection, ref } = await ownItem(userId, itemId);
		const token = await accessToken(connection);
		const pr = await pullDetails(token, ref);
		const previous = await previousFindings(userId, itemId, pr.headSha);
		const [row] = await db
			.insert(review)
			.values({ itemId, userId, headSha: pr.headSha, status: 'running' })
			.onConflictDoUpdate({
				target: [review.itemId, review.headSha],
				set: {
					status: 'running',
					error: null,
					findings: [],
					questions: [],
					notReviewed: [],
					notices: [],
					costUsd: 0,
					summary: null,
					stats: null,
					previous: [],
					postedUrl: null,
					postedBy: null,
					approvedUrl: null
				}
			})
			.returning();
		runs.set(itemId, row.id);
		const progress = createProgress(ROLES);
		liveProgress.set(row.id, progress);
		const controller = new AbortController();
		controllers.set(row.id, controller);
		void execute(userId, row.id, token, ref, pr, progress, previous, controller.signal)
			.finally(() => {
				release(userId, itemId);
				liveProgress.delete(row.id);
				controllers.delete(row.id);
			})
			.then(async () => {
				// "Needs you" in Workbench, unless the human stopped it themselves.
				const done = await ownReview(userId, row.id);
				if (done.status === 'cancelled') return;
				reviewEnded(userId, {
					id: row.id,
					itemId,
					title: pr.title,
					pr: `${ref.owner}/${ref.repo}#${ref.number}`,
					status: done.status,
					findings: liveFindings(done.findings as unknown as Finding[]).length
				});
			})
			.catch((e) => console.error('Review notification failed', e));
		return row;
	} catch (e) {
		release(userId, itemId);
		throw e;
	}
}

/** Stops a running review: reviewer processes are killed and the run ends as cancelled. */
export async function cancelExternalReview(userId: string, reviewId: string) {
	await ownReview(userId, reviewId);
	const controller = controllers.get(reviewId);
	if (!controller) error(409, 'This review is not running.');
	controller.abort();
}

/**
 * What the newest review of an earlier commit left standing, for the reviewers to recheck. Dismissed
 * findings stay out: you already decided they don't matter.
 */
async function previousFindings(userId: string, itemId: string, headSha: string) {
	const [row] = await db
		.select({ findings: review.findings })
		.from(review)
		.where(
			and(
				eq(review.userId, userId),
				eq(review.itemId, itemId),
				ne(review.headSha, headSha),
				inArray(review.status, ['findings', 'partial', 'stale'])
			)
		)
		.orderBy(desc(review.createdAt))
		.limit(1);
	if (!row) return [];
	return liveFindings(withUniqueIds(row.findings) as unknown as Finding[]).filter(
		(f) => f.outcome !== 'dismissed'
	);
}

async function execute(
	userId: string,
	id: string,
	token: string,
	ref: PullRef,
	pr: Awaited<ReturnType<typeof pullDetails>>,
	progress: ReviewProgress,
	previous: Finding[],
	signal: AbortSignal
) {
	const dir = bundleDir(userId, id);
	const report = progressReporter(progress);
	let coverage: {
		files: number;
		diffPartial: boolean;
		hasTree: boolean;
		importers?: Record<string, number>;
	} | null = null;
	const stats = () => (coverage ? { ...coverage, timings: stageTimings(progress) } : null);
	// Started before anything else: the diff and the code download overlap the CLI check.
	const diff = pullDiff(token, ref);
	diff.catch(() => {}); // awaited by buildBundle; an early failure elsewhere must not leave it unhandled
	try {
		const settings = readReviewerSettings(settingsFile(userId));
		const { slots, notices } = resolveSlots(
			ROLES.map((role, i) => ({
				provider: DEFAULT_SLOTS[i].provider,
				model: settings[role].model
			})),
			await installed()
		);
		if (!slots) throw new Error(notices.join(' '));
		fs.rmSync(dir, { recursive: true, force: true });
		report.stage('downloading');
		const bundle = await buildBundle({
			dir,
			pr,
			diff,
			tarball: (sha) => pullTarball(token, ref, sha),
			signal
		});
		coverage = { files: bundle.files, diffPartial: bundle.diffPartial, hasTree: bundle.hasTree };
		if (signal.aborted) throw new Error('Review stopped');
		// Blast radius per changed file, counted while the reviewers read. Deleted files keep their old path.
		const importers = bundle.hasTree
			? countImporters(
					path.join(dir, 'tree'),
					[
						...new Set(
							[...(await diff).patch.matchAll(/^(?:\+\+\+ b|--- a)\/(.+)$/gm)].map((m) => m[1])
						)
					],
					signal
				).catch((e) => {
					console.error('Counting importers failed', e);
					return undefined;
				})
			: Promise.resolve(undefined);
		await db
			.update(review)
			.set({ treeSha: bundle.treeSha, slots, notices, stats: stats() })
			.where(eq(review.id, id));
		const env = reviewEnv(agentEnv());
		const outcome = await reviewPullRequest({
			slots,
			personas: { integrator: settings.integrator.persona, breaker: settings.breaker.persona },
			voice: settings.voice.persona
				? {
						slot: { provider: slots[0].provider, model: settings.voice.model, tools: false },
						text: settings.voice.persona
					}
				: null,
			previous,
			bundleDir: dir,
			treeState: bundle.treeState,
			partial: bundle.partial,
			headSha: pr.headSha,
			deps: {
				// cwd is the bundle root, so the PR's own tree/ isn't loaded as project config.
				run: (slot, prompt, onActivity) =>
					runAgent({
						slot,
						prompt,
						cwd: dir,
						env,
						spawn: spawn as unknown as Spawn,
						onActivity,
						signal
					}),
				currentHead: async () =>
					signal.aborted ? pr.headSha : (await pullDetails(token, ref)).headSha,
				progress: report
			}
		});
		if (coverage) coverage.importers = await importers;
		await db
			.update(review)
			.set({
				// Whatever the reviewers managed before Stop is kept, but the run reads as stopped.
				status: signal.aborted ? 'cancelled' : outcome.status,
				stats: stats(),
				summary: outcome.summary || null,
				previous: outcome.previous,
				findings: outcome.findings as unknown as Record<string, unknown>[],
				questions: outcome.questions,
				notReviewed: outcome.notReviewed,
				notices: [...notices, ...outcome.notices],
				costUsd: outcome.costUsd,
				approval: outcome.approval,
				error: signal.aborted ? null : outcome.error
			})
			.where(eq(review.id, id));
	} catch (e) {
		await db
			.update(review)
			.set(
				signal.aborted
					? { status: 'cancelled', error: null, stats: stats() }
					: { status: 'failed', error: (e as Error).message.slice(0, 2000), stats: stats() }
			)
			.where(eq(review.id, id));
	} finally {
		removeTree(dir);
	}
}

export async function dismissFinding(userId: string, reviewId: string, findingId: string) {
	const row = await ownReview(userId, reviewId);
	const findings = row.findings.map((f) =>
		f.id === findingId ? { ...f, outcome: f.outcome === 'dismissed' ? 'open' : 'dismissed' } : f
	);
	await db.update(review).set({ findings }).where(eq(review.id, reviewId));
}

const MAX_CUSTOM_LENGTH = 20000;

/** Replaces what gets posted for one finding with the user's own text. Blank text goes back to the finding. */
export async function setCustomComment(
	userId: string,
	reviewId: string,
	findingId: string,
	text: unknown
) {
	const row = await ownReview(userId, reviewId);
	if (row.postedUrl) error(409, 'This review is already posted.');
	const custom = typeof text === 'string' ? text.trim() : '';
	if (custom.length > MAX_CUSTOM_LENGTH) error(400, 'That comment is too long.');
	if (!row.findings.some((f) => f.id === findingId)) error(404, 'Finding not found');
	const findings = row.findings.map((f) => {
		if (f.id !== findingId) return f;
		const { custom: _, ...rest } = f;
		return custom ? { ...rest, custom } : rest;
	});
	await db.update(review).set({ findings }).where(eq(review.id, reviewId));
}

async function prepareGithubReview(userId: string, reviewId: string) {
	const row = await ownReview(userId, reviewId);
	const { connection, ref } = await ownItem(userId, row.itemId);
	const token = await accessToken(connection);
	const [pr, diff] = await Promise.all([pullDetails(token, ref), pullDiff(token, ref)]);
	const built = buildGithubReview(row.findings as unknown as Finding[], diff.patch);
	return { row, ref, token, built, headMoved: pr.headSha !== row.headSha };
}

/** Exactly what Post would send. */
export async function previewGithubReview(userId: string, reviewId: string) {
	const { built, headMoved } = await prepareGithubReview(userId, reviewId);
	return { body: built.body, comments: built.comments, headMoved };
}

const APPROVABLE = ['clean', 'findings', 'partial'];

/**
 * Approves the PR's live head on GitHub as you, whether or not a review has run. When the latest
 * review is finished and on that same commit, its findings not yet posted or dismissed go with it as
 * comments, so an approval never silently drops something you meant to say. Otherwise (no review,
 * one still running, or new commits since) it's a plain approval with no comments.
 */
export async function approveExternalPr(userId: string, itemId: string) {
	const { connection, ref } = await ownItem(userId, itemId);
	const token = await accessToken(connection);
	const [[latest], pr] = await Promise.all([
		db
			.select()
			.from(review)
			.where(and(eq(review.userId, userId), eq(review.itemId, itemId)))
			.orderBy(desc(review.createdAt))
			.limit(1),
		pullDetails(token, ref)
	]);
	const onHead = latest?.headSha === pr.headSha ? latest : null;
	if (onHead?.approvedUrl) error(409, 'You already approved this commit.');
	const built =
		onHead && APPROVABLE.includes(onHead.status)
			? buildGithubReview(
					withUniqueIds(onHead.findings) as unknown as Finding[],
					(await pullDiff(token, ref)).patch
				)
			: { body: '', comments: [], ids: [] as string[] };
	const { url, author } = await postPullReview(token, ref, {
		commitSha: pr.headSha,
		event: 'APPROVE',
		body: built.ids.length ? built.body : '',
		comments: built.comments
	});
	// The cached heads still say "not approved"; the card reads approvals from them.
	headsCache.delete(userId);
	// Recorded on the review of this commit when there is one, so the card shows it as approved.
	if (onHead) {
		const posted = new Set(built.ids);
		await db
			.update(review)
			.set({
				approvedUrl: url,
				postedUrl: onHead.postedUrl ?? url,
				postedBy: onHead.postedBy ?? author,
				findings: withUniqueIds(onHead.findings).map((f) =>
					posted.has(f.id as string) ? { ...f, outcome: 'posted' } : f
				)
			})
			.where(eq(review.id, onHead.id));
	}
	return { url };
}

export async function postGithubReview(userId: string, reviewId: string) {
	const { row, ref, token, built, headMoved } = await prepareGithubReview(userId, reviewId);
	if (headMoved) error(409, 'New commits landed since this review. Re-review before posting.');
	if (!built.ids.length) error(400, 'There are no findings to post.');
	const { url, author } = await postPullReview(token, ref, {
		commitSha: row.headSha,
		body: built.body,
		comments: built.comments
	});
	const posted = new Set(built.ids);
	await db
		.update(review)
		.set({
			postedUrl: url,
			// GitHub's record of who posted it; the standup only says "reviewed" when this matches
			// the connection's account.
			postedBy: author,
			findings: row.findings.map((f) =>
				posted.has(f.id as string) ? { ...f, outcome: 'posted' } : f
			)
		})
		.where(eq(review.id, reviewId));
	return { url };
}
