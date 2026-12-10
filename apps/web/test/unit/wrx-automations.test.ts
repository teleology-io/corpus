import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	cronNext,
	readRuns,
	runAutomation,
	stopAutomation
} from '../../src/lib/server/wrx/automations.js';

describe('cronNext', () => {
	const from = new Date(2026, 11, 7, 10, 7, 30); // Mon 7 Dec 2026, 10:07:30 local
	it('steps to the next matching minute', () => {
		expect(cronNext('*/15 * * * *', from)).toEqual(new Date(2026, 11, 7, 10, 15));
		expect(cronNext('0 * * * *', from)).toEqual(new Date(2026, 11, 7, 11, 0));
		expect(cronNext('0 9 * * *', from)).toEqual(new Date(2026, 11, 8, 9, 0));
	});
	it('handles weekdays, ranges and lists', () => {
		// Friday 11 Dec at 17:00 → next weekday 9:00 is Monday 14 Dec.
		expect(cronNext('0 9 * * 1-5', new Date(2026, 11, 11, 17, 0))).toEqual(
			new Date(2026, 11, 14, 9, 0)
		);
		expect(cronNext('30 8,20 * * 0', from)).toEqual(new Date(2026, 11, 13, 8, 30));
		expect(cronNext('0 0 1 1 *', from)).toEqual(new Date(2027, 0, 1, 0, 0));
	});
	it('rejects schedules it cannot read', () => {
		expect(() => cronNext('* * *')).toThrow(/5 cron fields/);
		expect(() => cronNext('61 * * * *')).toThrow(/out of range/);
		expect(() => cronNext('x * * * *')).toThrow(/Can't read/);
		expect(() => cronNext('0 0 31 2 *')).toThrow(/never runs/);
	});
});

describe('runAutomation', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-automations-'));
	afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));
	const host = (automations: object[]) => {
		const chats: { id: string; title: string; workspaceId: string; turns: string[] }[] = [];
		const store = {
			state: {
				workspaces: [{ id: 'w1', path: directory }],
				environments: [],
				chats,
				automations,
				automationInbox: [] as { title: string; body: string; tone: string }[]
			}
		};
		const engine = {
			spawn,
			workspaceEnv: () => ({ ...process.env }),
			changed: () => {},
			chat: ({ title, workspaceId }: { title: string; workspaceId: string }) => {
				const chat = { id: `c${chats.length}`, title, workspaceId, turns: [] as string[] };
				chats.push(chat);
				return chat;
			},
			turn: (chatId: string, text: string) => chats.find((c) => c.id === chatId)!.turns.push(text)
		};
		return { store, engine, directory };
	};
	const automation = (fields: object) => ({
		id: `a${Math.random()}`,
		workspaceId: 'w1',
		name: 'Alerts',
		enabled: true,
		running: false,
		check: { kind: 'command', command: 'echo "2 alerts firing"' },
		condition: { kind: 'contains', value: 'firing' },
		then: [],
		else: [],
		...fields
	});

	it('takes Then when the condition holds and runs its actions', async () => {
		const a = automation({
			then: [
				{ kind: 'command', command: 'printf "got: %s" "$CHECK_OUTPUT"' },
				{ kind: 'thread', prompt: 'Look into: {output}', mode: 'assess' },
				{ kind: 'notify', text: 'Alerts: {output}' }
			],
			else: [{ kind: 'notify', text: 'never' }]
		});
		const h = host([a]);
		await runAutomation(h, a, 'manual');
		const [run] = readRuns(directory, a.id);
		expect(run).toMatchObject({ status: 'ok', branch: 'then', trigger: 'manual' });
		expect(run.steps[1].output).toBe('got: 2 alerts firing\n');
		expect(h.store.state.chats[0].turns[0]).toContain('Look into: 2 alerts firing');
		expect(h.store.state.automationInbox).toMatchObject([
			{ title: 'Alerts', body: 'Alerts: 2 alerts firing', tone: 'info' }
		]);
		expect(a).toMatchObject({ running: false, last: { status: 'ok', branch: 'then' } });
	});

	it('takes Else on a failing exit code, and reports failed actions', async () => {
		const a = automation({
			check: { kind: 'command', command: 'echo quiet | grep firing' },
			condition: { kind: 'exit0', value: '' },
			else: [{ kind: 'command', command: 'exit 3' }]
		});
		const h = host([a]);
		await runAutomation(h, a, 'schedule');
		const [run] = readRuns(directory, a.id);
		expect(run).toMatchObject({ status: 'failed', branch: 'else' });
		expect(run.error).toContain('exited with code 3');
		expect(h.store.state.automationInbox).toMatchObject([
			{ title: 'Alerts failed', tone: 'error' }
		]);
	});

	it('chains into another automation', async () => {
		const next = automation({ name: 'Next', then: [{ kind: 'notify', text: 'from next' }] });
		const a = automation({ then: [{ kind: 'automation', automationId: next.id }] });
		const h = host([a, next]);
		await runAutomation(h, a, 'manual');
		expect(readRuns(directory, next.id)[0]).toMatchObject({ trigger: 'Alerts', status: 'ok' });
		expect(h.store.state.automationInbox).toMatchObject([{ title: 'Next', body: 'from next' }]);
	});
	it('stops a run: kills its check and skips its actions, without a failure', async () => {
		const a = automation({
			check: { kind: 'command', command: 'sleep 30; echo firing' },
			then: [{ kind: 'notify', text: 'never' }],
			else: [{ kind: 'notify', text: 'never' }]
		});
		const h = host([a]);
		const started = Date.now();
		const run = runAutomation(h, a, 'manual');
		expect(stopAutomation(a.id)).toBe(true);
		await run;
		expect(Date.now() - started).toBeLessThan(5000);
		expect(readRuns(directory, a.id)[0]).toMatchObject({ status: 'stopped', error: null });
		expect(a).toMatchObject({ running: false, last: { status: 'stopped' } });
		expect(h.store.state.automationInbox).toEqual([]);
		expect(stopAutomation(a.id)).toBe(false);
	});
	it("uses the automation's own timeout", async () => {
		// 0.01 minutes is 600ms; the dialog only allows whole minutes, this keeps the test quick.
		const a = automation({ check: { kind: 'command', command: 'sleep 5' }, timeoutMinutes: 0.01 });
		const h = host([a]);
		const started = Date.now();
		await runAutomation(h, a, 'manual');
		expect(Date.now() - started).toBeLessThan(4000);
		expect(readRuns(directory, a.id)[0]).toMatchObject({ status: 'failed' });
		expect(readRuns(directory, a.id)[0].error).toMatch(/timed out/i);
	});

	it('keeps one thread for every run when the thread action reuses it', async () => {
		const a = automation({
			then: [{ kind: 'thread', prompt: 'Look into: {output}', mode: 'assess', reuse: true }]
		});
		const h = host([a]);
		await runAutomation(h, a, 'manual');
		await runAutomation(h, a, 'manual');
		expect(h.store.state.chats).toHaveLength(1);
		expect(h.store.state.chats[0].turns).toHaveLength(2);
		expect(h.store.state.chats[0].turns[1]).toMatch(/2 alerts firing/);
	});

	it('turns itself off after 3 failures in a row', async () => {
		const a = automation({
			check: { kind: 'command', command: 'exit 0' },
			then: [{ kind: 'command', command: 'exit 1' }],
			condition: { kind: 'exit0', value: '' }
		});
		const h = host([a]);
		await runAutomation(h, a, 'schedule');
		await runAutomation(h, a, 'schedule');
		expect(a.enabled).toBe(true);
		await runAutomation(h, a, 'schedule');
		expect(a.enabled).toBe(false);
		expect(h.store.state.automationInbox.at(-1)!.title).toMatch(/turned off/);
	});
});
