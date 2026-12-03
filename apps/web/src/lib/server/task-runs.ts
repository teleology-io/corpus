// Task runs: a Workbench task worked by agents through the same steps every time. Start opens a
// thread in a new worktree with a Builder and two reviewers; the task then moves on its own:
// Plan (waits for the human's OK) → Build → Review (a reviewer is at work) → PR (pushed, draft PR
// opened) → Done (CI passed, or the PR closed). Like Conductor, it reads the Builder's closing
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
import { githubToken, prDescription, ticketTeam } from './conductor';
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
type Run = {
	chatId: string;
	workspaceId: string;
	repo: string;
	branch: string | null;
	base: string | null;
	pr: Pr | null;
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

export async function startTask(userId: string, taskId: string, repoPath?: string) {
	const { h, t } = find(userId, taskId);
	if (t.run && conductorChat(userId, t.run.chatId)) error(409, 'Agents are already on this task');
	const previous = t.run;
	let path = '';
	if (!previous) {
		const repos = await taskRepos(userId, t.workspaceId);
		path = repoPath || (repos.length === 1 ? repos[0]!.path : '');
		if (!path) error(400, 'Choose a repository');
		if (!repos.some((r) => r.path === path)) error(400, 'Unknown repository');
	}
	const ref = t.linear?.ref || null;
	const prompt = [
		`Work this task${ref ? ` (${ref})` : ''}: ${t.title}`,
		...(t.linear?.url ? [t.linear.url] : []),
		// Workbench wakes every @handle in a message, so break the ones in the description.
		...(t.body?.trim()
			? ['', 'Description:', t.body.slice(0, 20000).replace(/@(?=[a-z0-9])/gi, '@​')]
			: []),
		...(previous
			? [
					'',
					`A previous agent thread on this task was removed. Its changes may already be in this worktree${previous.pr ? ` and in ${previous.pr.repo}#${previous.pr.number}` : ''}. Review what is already changed and continue from there.`
				]
			: []),
		'',
		'Work in these steps:',
		"1. Plan. Inspect the code, then post a short plan: what you'll change and where, and how you'll check it. Don't edit files yet. End that reply with a last line that is exactly `TASK: PLAN`, then wait for my go.",
		"2. Build. Once I approve the plan, implement it and keep the change focused. You have full shell access: run the tests, type checks and builds that cover your change, and fix what fails. Commit if you like, but stay on your branch and don't push or open PRs: Workbench pushes and opens a draft PR when you finish.",
		// In code spans so this opening message wakes only the Builder, not the reviewers.
		'3. Review. Once the change is done and checked, ask `@integrator` and `@breaker` to review, in one message that mentions them (plain @mentions, not in code formatting). List every file you changed (absolute paths) and what each change does; they can read files but cannot run git. Address what they raise, or say why not. You have the last word: never end the thread on their reply.',
		'4. Finish. End your final reply with a short summary of what changed, then a last line that is exactly `TASK: DONE`.',
		'',
		'If you need a decision from me at any point, end with `TASK: BLOCKED <your question>`.'
	].join('\n');
	let started;
	try {
		started = await conductorStart(userId, {
			repoPaths: path ? [path] : [],
			workspaceIds: previous ? [previous.workspaceId] : [],
			branch: `task/${
				(ref ?? t.title)
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-+|-+$/g, '')
					.slice(0, 40) || 'task'
			}-${t.id.slice(0, 6)}`,
			title: ref ? `${ref} ${t.title}` : t.title,
			prompt,
			team: ticketTeam(userId, true)
		});
	} catch (e) {
		error(400, e instanceof Error ? e.message : 'Couldn’t start agents');
	}
	const r = started.repos?.[0];
	if (!previous && !r) error(500, 'No worktree was made for the task');
	t.run = {
		...(previous ?? {
			workspaceId: r!.workspaceId,
			repo: r!.name,
			branch: r!.branch,
			base: r!.base,
			pr: null,
			summary: null,
			ciCheckedAt: 0
		}),
		chatId: started.chatId,
		waiting: null,
		blocked: null,
		autoFixes: 0,
		handledAt: null
	};
	move(h, t, 'plan');
	watch(userId);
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
	if (t.step === 'pr' && run.pr && !run.blocked && Date.now() - run.ciCheckedAt > CI_EVERY_MS)
		background(userId, h, t, () => checkCi(userId, h, t));
}

/** Commits and pushes the worktree, then opens a draft PR (or updates the one it has). */
async function publish(userId: string, h: Host, t: Task) {
	const run = t.run!;
	if (!run.branch) throw new Error('The task isn’t in a Git worktree, so there is nothing to push');
	const ref = t.linear?.ref || null;
	const title = ref ? `${ref}: ${t.title}` : t.title;
	const pushed = await conductorPush(userId, run.workspaceId, title, run.base);
	if (!pushed.changed) throw new Error('The agent didn’t change anything');
	if (!pushed.repo) throw new Error(`${run.repo} isn’t a GitHub repository`);
	const [owner, repo] = pushed.repo.split('/') as [string, string];
	const body = await prDescription({
		ticket: { title: t.title, url: t.linear?.url ?? '', ref },
		ticketBody: t.body || null,
		summary: run.summary,
		repo: pushed.repo,
		diff: await conductorDiff(userId, run.workspaceId, run.base),
		related: []
	});
	const token = await githubToken(userId);
	if (run.pr)
		await updatePullBody(token, run.pr, body).catch((e) => console.error('task PR body', e));
	else {
		const pr = await createPull(
			token,
			{ owner, repo },
			{ title, head: run.branch, base: run.base || 'main', body, draft: true }
		);
		run.pr = { owner, repo, number: pr.number, url: pr.url };
	}
	run.ciCheckedAt = Date.now();
	h.changed();
}

/** Done once every check on the PR passed (or the PR closed); a failure goes back to Build. */
async function checkCi(userId: string, h: Host, t: Task) {
	const run = t.run!;
	run.ciCheckedAt = Date.now();
	const d = await pullDetails(await githubToken(userId), run.pr!);
	if (d.state !== 'open') return move(h, t, 'done');
	const failed = d.checks.filter(
		(c) =>
			c.status === 'completed' && !['success', 'neutral', 'skipped'].includes(c.conclusion ?? '')
	);
	if (failed.length) {
		const names = failed.map((x) => x.name).join(', ');
		const { owner, repo, number } = run.pr!;
		const sent = run.autoFixes < MAX_AUTO_FIXES;
		blocker(
			userId,
			h,
			t,
			`CI failed on ${repo}#${number}: ${names}`,
			`CI failed on ${owner}/${repo}#${number}: ${names}. Find out why (\`gh pr checks ${number} --repo ${owner}/${repo}\` and \`gh run view --log-failed\` if gh is available), fix it in your worktree and run the matching checks locally. Don’t push: Workbench pushes when you finish.`
		);
		if (sent) move(h, t, 'build');
		return;
	}
	if (d.checks.length && d.checks.every((c) => c.status === 'completed')) move(h, t, 'done');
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
