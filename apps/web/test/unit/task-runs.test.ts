import { beforeEach, describe, expect, it, vi } from 'vitest';

type Task = {
	id: string;
	workspaceId: string;
	title: string;
	status: string;
	step: string;
	run?: { waiting: string | null; blocked: string | null; pr: object | null; ciCheckedAt: number };
};

const h = vi.hoisted(() => ({
	state: {
		tasks: [] as Task[],
		workspaces: [{ id: 'w1', projectId: 'p1' }],
		projects: [{ id: 'p1', path: '/repo/app', name: 'app' }]
	},
	snap: null as Record<string, unknown> | null,
	sent: [] as string[],
	pull: { state: 'open', checks: [] as { name: string; status: string; conclusion: string }[] }
}));

vi.mock('../../src/lib/server/wrx/index.js', () => ({
	taskHost: () => ({ state: h.state, changed: () => {} }),
	taskStatus: (step: string) => (step === 'todo' ? 'todo' : step === 'done' ? 'done' : 'doing'),
	conductorChat: () => h.snap,
	conductorSend: (_: string, __: string, text: string) => h.sent.push(text),
	conductorPush: async () => ({ repo: 'acme/app', branch: 'task/x', changed: true }),
	conductorDiff: async () => ({ stat: '', log: '', diff: '' }),
	conductorRepos: async () => [],
	conductorStart: async () => ({
		chatId: 'chat1',
		repos: [{ workspaceId: 'wt1', name: 'app', branch: 'task/x', base: 'main' }]
	})
}));
vi.mock('../../src/lib/server/conductor', () => ({
	githubToken: async () => 'token',
	prDescription: async () => 'body',
	ticketTeam: () => []
}));
vi.mock('@corpus/db', () => ({ db: {}, schema: { integrationConnection: {} } }));
vi.mock('@corpus/db/connections', () => ({ accessToken: async () => 'token' }));
vi.mock('@corpus/core/integrations', () => ({
	createPull: async () => ({ number: 7, url: 'https://github.com/acme/app/pull/7', draft: true }),
	pullDetails: async () => h.pull,
	updatePullBody: async () => {},
	searchLinearIssues: async () => []
}));

import { approvePlan, startTask, syncTasks } from '../../src/lib/server/task-runs';

const flush = () => new Promise((r) => setTimeout(r, 0));
let at = 0;
const reply = (text: string, extra: Record<string, unknown> = {}) => {
	h.snap = {
		status: 'idle',
		running: false,
		lastAgentText: text,
		lastAgentAt: `t${++at}`,
		...extra
	};
};

describe('task runs', () => {
	let task: Task;
	beforeEach(async () => {
		h.sent = [];
		h.pull = { state: 'open', checks: [] };
		h.snap = null;
		task = { id: 'task1', workspaceId: 'w1', title: 'Fix it', status: 'todo', step: 'todo' };
		h.state.tasks = [task];
		await startTask('u', 'task1', '/repo/app');
		h.snap = { status: 'running', running: true, reviewing: false };
	});

	it('waits for the plan, then builds once approved', () => {
		expect(task.step).toBe('plan');
		reply('Plan: change a.ts\nTASK: PLAN');
		syncTasks('u');
		expect(task.run!.waiting).toBe('plan');
		approvePlan('u', 'task1');
		expect(task.step).toBe('build');
		expect(h.sent.at(-1)).toContain('Plan approved');
	});

	it('moves to Review while a reviewer works, then opens a draft PR and finishes on green CI', async () => {
		approveAfterPlan();
		h.snap = { status: 'running', running: true, reviewing: true };
		syncTasks('u');
		expect(task.step).toBe('review');
		reply('Changed a.ts.\nTASK: DONE');
		syncTasks('u');
		expect(task.step).toBe('pr');
		await flush();
		expect(task.run!.pr).toMatchObject({ repo: 'app', number: 7 });
		task.run!.ciCheckedAt = 0;
		h.pull.checks = [{ name: 'test', status: 'completed', conclusion: 'success' }];
		syncTasks('u');
		await flush();
		expect(task.step).toBe('done');
		expect(task.status).toBe('done');
	});

	it('sends red CI back to the Builder', async () => {
		approveAfterPlan();
		reply('TASK: DONE');
		syncTasks('u');
		await flush();
		task.run!.ciCheckedAt = 0;
		h.pull.checks = [{ name: 'lint', status: 'completed', conclusion: 'failure' }];
		syncTasks('u');
		await flush();
		expect(task.step).toBe('build');
		expect(h.sent.at(-1)).toContain('CI failed on acme/app#7: lint');
	});

	it('nudges a reply with no closing line, then flags the task', () => {
		for (let i = 0; i < 3; i++) {
			reply('Still looking.');
			syncTasks('u');
		}
		expect(h.sent.filter((t) => t.includes('closing `TASK:` line'))).toHaveLength(2);
		expect(task.run!.blocked).toContain('stopped without finishing');
	});

	it('shows a question as blocked', () => {
		reply('TASK: BLOCKED Which table?');
		syncTasks('u');
		expect(task.run!.blocked).toBe('Which table?');
	});

	function approveAfterPlan() {
		reply('TASK: PLAN');
		syncTasks('u');
		approvePlan('u', 'task1');
	}
});
