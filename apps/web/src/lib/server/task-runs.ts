// Task runs: a Workbench task worked by agents through the same steps every time. Start opens a
// thread with a new worktree per chosen repository, a Builder and (unless the task skips review) two
// reviewers; the task then moves on its own: Plan (waits for the human's OK unless the task skips it)
// → Build → Review (a reviewer is at work) → PR (pushed, one PR per changed repository) → Done (a draft
// PR is up, or CI passed on every PR, as the task says; or the PRs closed). Like Conductor, it reads the Builder's closing
// `TASK:` line and reuses Conductor's team, PR description and GitHub calls. Tasks themselves live in
// Workbench state (wrx), not in the database.
import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '@corpus/db';
import { accessToken } from '@corpus/db/connections';
import {
	createPull,
	pullDetails,
	searchLinearIssues,
	updatePullBody
} from '@corpus/core/integrations';
import { conductorSettings, githubToken, prDescription, ticketTeam } from './conductor';
import {
	conductorChat,
	conductorDiff,
	conductorPush,
	conductorRepos,
	conductorSend,
	conductorStart,
	taskHost,
	taskStatus
} from './wrx/index.js';

type Step = 'todo' | 'plan' | 'build' | 'review' | 'pr' | 'done';
type Pr = { owner: string; repo: string; number: number; url: string };
/** One repository of a run: its worktree, branch and PR. */
type RepoRun = {
	workspaceId: string;
	name: string;
	branch: string | null;
	base: string | null;
	pr: Pr | null;
};
type Run = {
	chatId: string;
	/** The thread's workspace: the first repository's worktree. */
	workspaceId: string;
	repos: RepoRun[];
	/** 'plan': the Builder posted its plan and waits for the human's go. */
	waiting: 'plan' | null;
	blocked: string | null;
	autoFixes: number;
	/** The agent reply last acted on, so no reply is acted on twice. */
	handledAt: string | null;
	ciCheckedAt: number;
	summary: string | null;
};
type Task = {
	id: string;
	workspaceId: string;
	title: string;
	body?: string;
	linear?: { id: string; ref: string; url: string } | null;
	/** The human's own words for the agent: a plan or a sharper definition, sent word for word. */
	kickoff?: string;
	/** Repositories picked when the task was added; Start asks when empty and there are several. */
	repoPaths?: string[];
	readyWhen?: 'draft_pr' | 'ci_green';
	preReview?: boolean;
	skipPlan?: boolean;
	status: string;
	step: Step;
	completedAt?: string | null;
	run?: Run;
};
type Host = ReturnType<typeof taskHost>;

const MARKER = /^\s*TASK:\s*(PLAN|DONE|BLOCKED)\b[:\s-]*(.*)$/im;
const CLOSING =
	'End with `TASK: DONE` when it is done and reviewed, `TASK: PLAN` if you post a new plan, or `TASK: BLOCKED <question>` if you need me.';
// A blocker the agent can fix (red CI, a failed push, a crashed turn, no closing line) goes back to it
// this many times before the task waits for the human.
const MAX_AUTO_FIXES = 2;
const WATCH_MS = 15_000;
const CI_EVERY_MS = 60_000;
const ACTIVE: Step[] = ['plan', 'build', 'review', 'pr'];

const g = globalThis as { __taskWatchers?: Map<string, NodeJS.Timeout>; __taskBusy?: Set<string> };
const watchers = (g.__taskWatchers ??= new Map());
// Push and CI work per task, so a slow push never runs twice.
const busy = (g.__taskBusy ??= new Set());

function find(userId: string, taskId: string) {
	const h = taskHost(userId);
	const t = (h.state.tasks as Task[]).find((x) => x.id === taskId);
	if (!t) error(404, 'Task not found');
	return { h, t };
}

function move(h: Host, t: Task, step: Step) {
	t.step = step;
	t.status = taskStatus(step);
	t.completedAt = step === 'done' ? (t.completedAt ?? new Date().toISOString()) : null;
	h.changed();
}

/** Sends a fixable problem back to the agent, up to MAX_AUTO_FIXES times; otherwise flags the task. */
function blocker(userId: string, h: Host, t: Task, reason: string, fix: string | null) {
	const run = t.run!;
	if (fix && run.autoFixes < MAX_AUTO_FIXES && conductorChat(userId, run.chatId)) {
		conductorSend(userId, run.chatId, `${fix}\n\n${CLOSING}`);
		run.autoFixes++;
		run.blocked = null;
	} else run.blocked = reason;
	h.changed();
}

function background(userId: string, h: Host, t: Task, work: () => Promise<void>) {
	if (busy.has(t.id)) return;
	busy.add(t.id);
	void work()
		.catch((e) => {
			const message = e instanceof Error ? e.message : String(e);
			blocker(
				userId,
				h,
				t,
				`Couldn't push or open the PR: ${message}`,
				/Connect GitHub|isn’t a GitHub repository/.test(message)
					? null
					: `Workbench couldn't push your work or open the PR: ${message}\n\nFix the cause in your worktree, for example a failing commit hook, a conflict with the base branch or no changes at all. Don't push or open PRs yourself.`
			);
		})
		.finally(() => busy.delete(t.id));
}

/** The repositories a task in this workspace can run in: the project's, or each one in a folder. */
export async function taskRepos(userId: string, workspaceId: string) {
	const { state } = taskHost(userId);
	const w = state.workspaces.find((x: { id: string }) => x.id === workspaceId);
	const p = w && state.projects.find((x: { id: string }) => x.id === w.projectId);
	if (!p) error(404, 'Workspace not found');
	if (!p.folder) return [{ path: p.path as string, name: p.name as string }];
	return (await conductorRepos(p.path).catch(() => [])) as { path: string; name: string }[];
}

export async function startTask(userId: string, taskId: string, repoPaths: string[] = []) {
	const { h, t } = find(userId, taskId);
	if (t.run && conductorChat(userId, t.run.chatId)) error(409, 'Agents are already on this task');
	const previous = t.run;
	let chosen: string[] = [];
	let available: { path: string; name: string }[] = [];
	if (!previous) {
		available = await taskRepos(userId, t.workspaceId);
		chosen = repoPaths.length
			? repoPaths
			: t.repoPaths?.length
				? t.repoPaths
				: available.length === 1
					? [available[0]!.path]
					: [];
		if (!chosen.length) error(400, 'Choose at least one repository');
		const allowed = new Set(available.map((r) => r.path));
		if (chosen.some((p) => !allowed.has(p))) error(400, 'Unknown repository');
		t.repoPaths = chosen;
	}
	const defaults = await conductorSettings(userId);
	const readyWhen = t.readyWhen ?? defaults.readyWhen;
	const preReview = t.preReview ?? defaults.preReview;
	const ref = t.linear?.ref || null;
	const repoLines = previous
		? []
		: chosen.map((p) => `- ${available.find((r) => r.path === p)?.name ?? p} (${p})`);
	const prs = (previous?.repos ?? []).flatMap((r) => (r.pr ? [`${r.pr.repo}#${r.pr.number}`] : []));
	// Workbench wakes every @handle in a message, so break the ones in text the human didn't aim at us.
	const quiet = (text: string) => text.slice(0, 20000).replace(/@(?=[a-z0-9])/gi, '@\u200b');
	let n = 0;
	const prompt = [
		`Work this task${ref ? ` (${ref})` : ''}: ${t.title}`,
		...(t.linear?.url ? [t.linear.url] : []),
		...(t.body?.trim() ? ['', 'Description:', quiet(t.body)] : []),
		...(t.kickoff?.trim()
			? [
					'',
					'From me, word for word (follow it over the description where they differ):',
					quiet(t.kickoff)
				]
			: []),
		...(repoLines.length > 1
			? [
					'',
					'Repositories for this task (the first is your working directory; edit the others in their worktrees as listed in your context):',
					...repoLines
				]
			: []),
		...(previous
			? [
					'',
					`A previous agent thread on this task was removed. Its changes may already be in these worktrees${prs.length ? ` and in ${prs.join(', ')}` : ''}. Review what is already changed and continue from there.`
				]
			: []),
		'',
		'Work in these steps:',
		...(t.skipPlan
			? []
			: [
					`${++n}. Plan. Inspect the code, then post a short plan: what you'll change and where, and how you'll check it. Don't edit files yet. End that reply with a last line that is exactly \`TASK: PLAN\`, then wait for my go.`
				]),
		`${++n}. Build. ${t.skipPlan ? 'Inspect the code, then implement the task' : 'Once I approve the plan, implement it'} and keep the change focused. You have full shell access: run the tests, type checks and builds that cover your change, and fix what fails. Commit if you like, but stay on your branch and don't push or open PRs: Workbench pushes and opens ${readyWhen === 'draft_pr' ? 'a draft PR' : 'a PR ready for review'} per changed repository when you finish.`,
		// In code spans so this opening message wakes only the Builder, not the reviewers.
		...(preReview
			? [
					`${++n}. Review. Once the change is done and checked, ask \`@integrator\` and \`@breaker\` to review, in one message that mentions them (plain @mentions, not in code formatting). List every file you changed (absolute paths) and what each change does; they can read files but cannot run git. Address what they raise, or say why not. You have the last word: never end the thread on their reply.`
				]
			: []),
		`${n + 1}. Finish. End your final reply with a short summary of what changed, then a last line that is exactly \`TASK: DONE\`.`,
		'',
		'If you need a decision from me at any point, end with `TASK: BLOCKED <your question>`.'
	].join('\n');
	let started;
	try {
		started = await conductorStart(userId, {
			repoPaths: chosen,
			workspaceIds: previous ? previous.repos.map((r) => r.workspaceId) : [],
			branch: `task/${
				(ref ?? t.title)
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-+|-+$/g, '')
					.slice(0, 40) || 'task'
			}-${t.id.slice(0, 6)}`,
			title: ref ? `${ref} ${t.title}` : t.title,
			prompt,
			team: ticketTeam(userId, preReview)
		});
	} catch (e) {
		error(400, e instanceof Error ? e.message : 'Couldn’t start agents');
	}
	const made = started.repos ?? [];
	if (!previous && !made.length) error(500, 'No worktree was made for the task');
	t.readyWhen = readyWhen;
	t.preReview = preReview;
	t.run = {
		...(previous ?? {
			workspaceId: made[0]!.workspaceId,
			repos: made.map((r) => ({
				workspaceId: r.workspaceId,
				name: r.name,
				branch: r.branch,
				base: r.base,
				pr: null
			})),
			summary: null,
			ciCheckedAt: 0
		}),
		chatId: started.chatId,
		waiting: null,
		blocked: null,
		autoFixes: 0,
		handledAt: null
	};
	move(h, t, t.skipPlan ? 'build' : 'plan');
	watch(userId);
}

/** Removes a task. Its thread, worktrees and PRs stay. */
export function deleteTask(userId: string, taskId: string) {
	const { h, t } = find(userId, taskId);
	h.state.tasks = (h.state.tasks as Task[]).filter((x) => x !== t);
	h.changed();
}

export function approvePlan(userId: string, taskId: string) {
	const { h, t } = find(userId, taskId);
	if (!t.run || t.run.waiting !== 'plan') error(409, 'No plan is waiting for approval');
	conductorSend(
		userId,
		t.run.chatId,
		'Plan approved. Build it, have it reviewed, and finish as described.'
	);
	t.run.waiting = null;
	t.run.blocked = null;
	move(h, t, 'build');
	watch(userId);
}

export function sendBackTask(userId: string, taskId: string, note: string) {
	const { h, t } = find(userId, taskId);
	if (!t.run || !conductorChat(userId, t.run.chatId)) error(409, 'This task has no agent thread');
	conductorSend(userId, t.run.chatId, `${note}\n\n${CLOSING}`);
	Object.assign(t.run, { waiting: null, blocked: null, autoFixes: 0 });
	if (t.step === 'pr' || t.step === 'done') move(h, t, 'build');
	else h.changed();
	watch(userId);
}

/** Acts on each running task's thread. Returns how many tasks are still running. */
export function syncTasks(userId: string) {
	const h = taskHost(userId);
	const active = (h.state.tasks as Task[]).filter((t) => t.run && ACTIVE.includes(t.step));
	for (const t of active) advance(userId, h, t);
	return active.length;
}

function advance(userId: string, h: Host, t: Task) {
	const run = t.run!;
	const snap = conductorChat(userId, run.chatId);
	if (!snap) {
		if (!run.blocked) {
			run.blocked = 'The agent thread was deleted. Start opens a new one.';
			h.changed();
		}
		return;
	}
	if (snap.running) {
		if (run.blocked) {
			run.blocked = null;
			h.changed();
		}
		if (t.step === 'build' && snap.reviewing) move(h, t, 'review');
		return;
	}
	if (snap.lastAgentAt && snap.lastAgentAt !== run.handledAt) {
		run.handledAt = snap.lastAgentAt;
		h.changed();
		const text = snap.lastAgentText ?? '';
		const m = MARKER.exec(text);
		const kind = m?.[1]?.toUpperCase();
		if (snap.status === 'failed' || snap.status === 'cancelled')
			return blocker(
				userId,
				h,
				t,
				`Agent ${snap.status}${snap.error ? `: ${snap.error}` : ''}`,
				// You stopped it: that's yours to pick up, not the agent's.
				snap.status === 'failed'
					? 'Your last turn failed. Pick up where you left off and finish the task.'
					: null
			);
		if (kind === 'PLAN') {
			run.waiting = 'plan';
			run.blocked = null;
			return move(h, t, 'plan');
		}
		if (kind === 'DONE') {
			run.summary = text.replace(MARKER, '').trim().slice(0, 4000) || null;
			run.blocked = null;
			move(h, t, 'pr');
			return background(userId, h, t, () => publish(userId, h, t));
		}
		if (kind === 'BLOCKED') {
			run.blocked = m?.[2]?.trim() || 'The agent has a question. Check the thread.';
			return h.changed();
		}
		return blocker(
			userId,
			h,
			t,
			'The agent stopped without finishing. Check the thread.',
			"You stopped without a closing `TASK:` line. If you're still working, keep going."
		);
	}
	if (
		t.step === 'pr' &&
		run.repos.some((r) => r.pr) &&
		!run.blocked &&
		Date.now() - run.ciCheckedAt > CI_EVERY_MS
	)
		background(userId, h, t, () => checkCi(userId, h, t));
}

/**
 * Commits and pushes each worktree, then opens a PR per changed repository (or updates the one it
 * has). A draft-PR task is Done once its PRs are up; otherwise CI decides.
 */
async function publish(userId: string, h: Host, t: Task) {
	const run = t.run!;
	const ref = t.linear?.ref || null;
	const title = ref ? `${ref}: ${t.title}` : t.title;
	const draft = (t.readyWhen ?? 'draft_pr') === 'draft_pr';
	const token = await githubToken(userId);
	const related = run.repos.flatMap((r) => (r.pr ? [r.pr] : []));
	let changed = 0;
	for (const r of run.repos) {
		if (!r.branch) continue;
		const pushed = await conductorPush(userId, r.workspaceId, title, r.base);
		if (!pushed.changed) continue;
		if (!pushed.repo) throw new Error(`${r.name} isn’t a GitHub repository`);
		changed++;
		const [owner, repo] = pushed.repo.split('/') as [string, string];
		const body = await prDescription({
			ticket: { title: t.title, url: t.linear?.url ?? '', ref },
			ticketBody: t.body || null,
			summary: run.summary,
			repo: pushed.repo,
			diff: await conductorDiff(userId, r.workspaceId, r.base),
			related: related.filter((p) => p !== r.pr).map((p) => p.url)
		});
		if (r.pr)
			await updatePullBody(token, r.pr, body).catch((e) => console.error('task PR body', e));
		else {
			const pr = await createPull(
				token,
				{ owner, repo },
				{ title, head: r.branch, base: r.base || 'main', body, draft }
			);
			r.pr = { owner, repo, number: pr.number, url: pr.url };
			related.push(r.pr);
		}
		h.changed();
	}
	if (!run.repos.some((r) => r.branch))
		throw new Error('The task isn’t in a Git worktree, so there is nothing to push');
	if (!changed && !run.repos.some((r) => r.pr)) throw new Error('The agent didn’t change anything');
	run.ciCheckedAt = Date.now();
	if (draft) move(h, t, 'done');
	else h.changed();
}

/** Done once every check on every PR passed (or the PRs closed); a failure goes back to Build. */
async function checkCi(userId: string, h: Host, t: Task) {
	const run = t.run!;
	run.ciCheckedAt = Date.now();
	const token = await githubToken(userId);
	const prs = run.repos.flatMap((r) => (r.pr ? [r.pr] : []));
	const details = await Promise.all(prs.map((pr) => pullDetails(token, pr)));
	const open = details.filter((d) => d.state === 'open');
	if (!open.length) return move(h, t, 'done');
	const failed = details.flatMap((d, i) =>
		d.state !== 'open'
			? []
			: d.checks
					.filter(
						(c) =>
							c.status === 'completed' &&
							!['success', 'neutral', 'skipped'].includes(c.conclusion ?? '')
					)
					.map((c) => ({ pr: prs[i]!, name: c.name }))
	);
	if (failed.length) {
		const where = [...new Set(failed.map((f) => `${f.pr.owner}/${f.pr.repo}#${f.pr.number}`))];
		const names = failed.map((f) => f.name).join(', ');
		const sent = run.autoFixes < MAX_AUTO_FIXES;
		const first = failed[0]!.pr;
		blocker(
			userId,
			h,
			t,
			`CI failed on ${where.join(', ')}: ${names}`,
			`CI failed on ${where.join(', ')}: ${names}. Find out why (\`gh pr checks ${first.number} --repo ${first.owner}/${first.repo}\` and \`gh run view --log-failed\` if gh is available), fix it in your worktree and run the matching checks locally. Don’t push: Workbench pushes when you finish.`
		);
		if (sent) move(h, t, 'build');
		return;
	}
	if (open.every((d) => d.checks.length && d.checks.every((c) => c.status === 'completed')))
		move(h, t, 'done');
	else h.changed();
}

/** Keeps running tasks moving while any exist; stops itself when none are left. */
export function watch(userId: string) {
	if (watchers.has(userId)) return;
	const timer = setInterval(() => {
		try {
			if (syncTasks(userId)) return;
		} catch (e) {
			console.error('task runs: watch', e);
		}
		clearInterval(timer);
		watchers.delete(userId);
	}, WATCH_MS);
	timer.unref?.();
	watchers.set(userId, timer);
}

/** Live search of the user's Linear workspace. */
export async function searchLinear(userId: string, term: string) {
	const conn = schema.integrationConnection;
	const [c] = await db
		.select()
		.from(conn)
		.where(and(eq(conn.userId, userId), eq(conn.provider, 'linear'), eq(conn.status, 'active')))
		.limit(1);
	if (!c) error(400, 'Connect Linear in Integrations first');
	return searchLinearIssues(await accessToken(c), term);
}
