import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, Store } from '../../src/lib/server/wrx/core.js';

type FakeClaude = EventEmitter & {
	args: string[];
	stdout: EventEmitter & { setEncoding: () => void };
	stderr: EventEmitter & { setEncoding: () => void };
	stdin: { on: () => void; write: (line: string) => void; end: () => void };
	lines: string[];
};

const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
const tick = () => new Promise((r) => setImmediate(r));

// A Claude member keeps one process across turns; Conductor's Add repository changes the thread's
// extra directories, which the process only takes at start.
describe('Claude session directories', () => {
	let dir: string;
	let engine: Engine;
	let procs: FakeClaude[];
	const chat = () => engine.store.get('chats', 'c');
	const turn = async (text: string) => {
		engine.turn('c', text);
		for (let i = 0; i < 5; i++) await tick();
		const p = procs.at(-1)!;
		p.stdout.emit(
			'data',
			`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })}\n${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 's1' })}\n`
		);
		for (let i = 0; i < 5; i++) await tick();
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-dirs-'));
		procs = [];
		vi.spyOn(process, 'kill').mockImplementation(() => true);
		const store = new Store(dir);
		store.state.workspaces.push({ id: 'w', path: dir, branch: 'main' });
		store.state.chats.push({
			id: 'c',
			workspaceId: 'w',
			title: 'Thread',
			status: 'idle',
			members: [
				{
					id: 'b',
					name: 'Builder',
					handle: 'builder',
					role: '',
					provider: 'claude',
					mode: 'implement',
					model: '',
					color: 0,
					sessionId: null,
					status: 'idle',
					seen: 0,
					costUsd: 0
				}
			],
			leadId: 'b',
			messages: [],
			events: []
		});
		engine = new Engine(store, () => {}, ((_bin: string, args: string[]) => {
			const p = Object.assign(new EventEmitter(), {
				pid: 9,
				args,
				stdout: stream(),
				stderr: stream(),
				lines: [] as string[],
				stdin: {
					on() {},
					end() {},
					write(line: string) {
						p.lines.push(line);
					}
				}
			}) as FakeClaude;
			procs.push(p);
			return p;
		}) as never);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		engine.flushChanges();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('reuses the process while the directories stay the same', async () => {
		await turn('one');
		await turn('two');
		expect(procs).toHaveLength(1);
		expect(procs[0].lines).toHaveLength(2);
	});

	it('starts a new process with the added directory, resuming the same session', async () => {
		await turn('one');
		chat().extraDirs = ['/repos/nuna-wt'];
		await turn('two');
		expect(procs).toHaveLength(2);
		const args = procs[1].args;
		expect(args[args.indexOf('/repos/nuna-wt') - 1]).toBe('--add-dir');
		expect(args[args.indexOf('--resume') + 1]).toBe('s1');
		expect(process.kill).toHaveBeenCalled();
	});
});
