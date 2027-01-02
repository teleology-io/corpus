import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpClient, parseAcpAgents } from '../../src/lib/server/wrx/acp.js';
import { Engine, grokGeneratedImages, grokImagePaths, Store } from '../../src/lib/server/wrx/core.js';

type Rpc = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
type FakeAgent = EventEmitter & {
	bin: string;
	args: string[];
	stdout: EventEmitter & { setEncoding: () => void };
	stderr: EventEmitter & { setEncoding: () => void };
	stdin: { on: () => void; write: (line: string) => void };
	received: Rpc[];
	prompt: Rpc | null;
};

const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
const tick = () => new Promise((r) => setImmediate(r));

// A scripted ACP agent: answers the handshake itself and leaves each prompt open for the test.
function fakeAgent(bin: string, args: string[], caps: Record<string, unknown>) {
	const child = Object.assign(new EventEmitter(), {
		pid: 7,
		bin,
		args,
		stdout: stream(),
		stderr: stream(),
		received: [] as Rpc[],
		prompt: null as Rpc | null,
		stdin: {
			on() {},
			write(line: string) {
				const msg = JSON.parse(line) as Rpc;
				child.received.push(msg);
				const send = (m: object) =>
					setImmediate(() => child.stdout.emit('data', `${JSON.stringify(m)}\n`));
				const result = (r: unknown) => send({ jsonrpc: '2.0', id: msg.id, result: r });
				if (msg.method === 'initialize') result({ protocolVersion: 1, agentCapabilities: caps });
				if (msg.method === 'session/new')
					result({
						sessionId: 'acp-1',
						modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] }
					});
				if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option')
					result({});
				if (msg.method === 'session/load') {
					// Replayed history, which the thread already shows.
					send({
						jsonrpc: '2.0',
						method: 'session/update',
						params: {
							update: {
								sessionUpdate: 'agent_message_chunk',
								content: { type: 'text', text: 'old' }
							}
						}
					});
					if (caps.loadFails)
						send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'gone' } });
					else result(null);
				}
				if (msg.method === 'session/prompt') child.prompt = msg;
			}
		}
	}) as FakeAgent;
	return child;
}

describe('ACP agents', () => {
	let dir: string;
	let engine: Engine;
	let agents: FakeAgent[];
	let caps: Record<string, unknown>;
	const chat = () => engine.store.get('chats', 'c');
	const last = () => chat().messages.at(-1);
	const send = (a: FakeAgent, m: object) => a.stdout.emit('data', `${JSON.stringify(m)}\n`);
	const update = (a: FakeAgent, u: object) =>
		send(a, {
			jsonrpc: '2.0',
			method: 'session/update',
			params: { sessionId: 'acp-1', update: u }
		});
	const end = (a: FakeAgent, stopReason = 'end_turn') =>
		send(a, { jsonrpc: '2.0', id: a.prompt!.id, result: { stopReason } });
	const member = (mode = 'assess', sessionId: string | null = null) => ({
		id: 'o',
		name: 'OpenCode',
		handle: 'opencode',
		role: '',
		provider: 'acp',
		agentId: 'opencode',
		agentName: 'OpenCode',
		mode,
		model: '',
		color: 0,
		sessionId,
		status: 'idle',
		seen: 0,
		costUsd: 0
	});
	const setup = (m = member()) => {
		engine.store.state.chats.push({
			id: 'c',
			workspaceId: 'w',
			title: 'Thread',
			status: 'idle',
			members: [m],
			leadId: 'o',
			messages: [],
			events: []
		});
	};
	// Sends a message and waits for the agent to receive its prompt.
	const start = async (text = 'hi') => {
		engine.turn('c', text);
		for (let i = 0; i < 5; i++) await tick();
		return agents.at(-1)!;
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-acp-'));
		agents = [];
		caps = {};
		vi.spyOn(process, 'kill').mockImplementation(() => true);
		const store = new Store(dir);
		store.state.workspaces.push({ id: 'w', path: dir, branch: 'main' });
		store.state.acpAgents = [{ id: 'opencode', name: 'OpenCode', command: 'opencode acp' }];
		engine = new Engine(store, () => {}, ((bin: string, args: string[]) => {
			const a = fakeAgent(bin, args, caps);
			agents.push(a);
			return a;
		}) as never);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		engine.flushChanges();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('runs a turn: handshake, streamed text, a tool call and the stop reason', async () => {
		setup();
		const a = await start();
		expect([a.bin, ...a.args]).toEqual(['opencode', 'acp']);
		expect(a.received.map((m) => m.method)).toEqual([
			'initialize',
			'session/new',
			'session/prompt'
		]);
		expect(a.received[0].params).toMatchObject({
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
		});
		expect(JSON.stringify(a.prompt!.params)).toContain('hi');

		update(a, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } });
		update(a, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } });
		update(a, {
			sessionUpdate: 'tool_call',
			toolCallId: 't1',
			kind: 'execute',
			title: 'pnpm test',
			status: 'pending'
		});
		update(a, {
			sessionUpdate: 'tool_call_update',
			toolCallId: 't1',
			status: 'completed',
			content: [{ type: 'content', content: { type: 'text', text: 'all green' } }]
		});
		update(a, {
			sessionUpdate: 'plan',
			entries: [{ content: 'Write tests', status: 'in_progress', priority: 'high' }]
		});
		update(a, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
		end(a);
		await tick();

		const msg = last();
		expect(msg.status).toBe('done');
		expect(msg.text).toBe('Hello\n\nDone.');
		expect(msg.blocks.find((b: { kind: string }) => b.kind === 'tool')).toMatchObject({
			name: 'Bash',
			summary: 'pnpm test',
			status: 'done',
			result: 'all green'
		});
		expect(msg.todos).toEqual([{ content: 'Write tests', status: 'in_progress' }]);
		expect(chat().members[0]).toMatchObject({ sessionId: 'acp-1', status: 'idle', live: true });
	});

	it('reuses the live process and session for the next turn', async () => {
		setup();
		const a = await start('one');
		end(a);
		await tick();
		await start('two');
		expect(agents).toHaveLength(1);
		expect(a.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2);
		expect(a.received.filter((m) => m.method === 'session/new')).toHaveLength(1);
	});

	it('answers permission requests by the member mode', async () => {
		const ask = (a: FakeAgent, id: number, kind: string) =>
			send(a, {
				jsonrpc: '2.0',
				id,
				method: 'session/request_permission',
				params: {
					sessionId: 'acp-1',
					toolCall: { toolCallId: `t${id}`, kind },
					options: [
						{ optionId: 'yes', kind: 'allow_once', name: 'Allow' },
						{ optionId: 'no', kind: 'reject_once', name: 'Reject' }
					]
				}
			});
		const answer = (a: FakeAgent, id: number) =>
			(a.received.find((m) => m.id === id && !m.method)?.result as { outcome: object }).outcome;

		setup();
		const a = await start();
		ask(a, 100, 'edit');
		ask(a, 101, 'read');
		expect(answer(a, 100)).toEqual({ outcome: 'selected', optionId: 'no' });
		expect(answer(a, 101)).toEqual({ outcome: 'selected', optionId: 'yes' });

		chat().members[0].mode = 'implement';
		ask(a, 102, 'execute');
		expect(answer(a, 102)).toEqual({ outcome: 'selected', optionId: 'yes' });
	});

	it('refuses client methods it did not advertise', async () => {
		setup();
		const a = await start();
		send(a, { jsonrpc: '2.0', id: 200, method: 'fs/write_text_file', params: { path: '/x' } });
		expect(a.received.find((m) => m.id === 200)).toMatchObject({ error: { code: -32601 } });
	});

	it('fails the turn on a stop reason other than end_turn', async () => {
		setup();
		const a = await start();
		end(a, 'refusal');
		await tick();
		expect(last()).toMatchObject({ status: 'failed', error: 'Agent stopped: refusal' });
	});

	it('fails the turn when the agent process dies mid-turn', async () => {
		setup();
		const a = await start();
		a.stderr.emit('data', 'boom\n');
		a.emit('close', 1);
		await tick();
		expect(last().status).toBe('failed');
		expect(chat().members[0].live).toBe(false);
	});

	it('fails with a clear message when the command is not installed', async () => {
		setup();
		engine.turn('c', 'hi');
		agents[0].emit(
			'error',
			Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT', path: 'opencode' })
		);
		await tick();
		expect(last().error).toMatch(/^opencode not found on this computer/);
	});

	it('stops a running turn and ends the process', async () => {
		setup();
		const a = await start();
		engine.cancel('c');
		a.emit('close', null);
		await tick();
		expect(last().status).toBe('cancelled');
		expect(process.kill).toHaveBeenCalled();
	});

	it('reloads a saved session when the agent supports it, without replaying history', async () => {
		caps = { loadSession: true };
		// Learned when its process first started, and saved with the member.
		setup({ ...member('assess', 'acp-old'), acpLoads: true });
		const a = await start();
		expect(a.received.map((m) => m.method)).toEqual([
			'initialize',
			'session/load',
			'session/prompt'
		]);
		expect(a.received[1].params).toMatchObject({ sessionId: 'acp-old', cwd: dir });
		end(a);
		await tick();
		expect(last().text).toBe('');
		expect(chat().members[0].sessionId).toBe('acp-old');
	});

	it('starts over with full context when the agent cannot reload its session', async () => {
		setup(member('assess', 'acp-old'));
		chat().messages.push({
			id: 'm0',
			role: 'user',
			text: 'earlier ask',
			at: new Date().toISOString()
		});
		const a = await start('next');
		expect(a.received.map((m) => m.method)).toEqual([
			'initialize',
			'session/new',
			'session/prompt'
		]);
		// A fresh session gets the thread intro and earlier messages again.
		expect(JSON.stringify(a.prompt!.params)).toContain('earlier ask');
		expect(JSON.stringify(a.prompt!.params)).toContain('one of several AI agents');
	});

	it('rebuilds the prompt with full context when reloading the session fails', async () => {
		caps = { loadSession: true, loadFails: true };
		setup({ ...member('assess', 'acp-old'), acpLoads: true, seen: 1 });
		chat().messages.push({
			id: 'm0',
			role: 'user',
			text: 'earlier ask',
			at: new Date().toISOString()
		});
		const a = await start('next');
		expect(a.received.map((m) => m.method)).toEqual([
			'initialize',
			'session/load',
			'session/new',
			'session/prompt'
		]);
		// Written for the old session it would carry only 'next'; the new one needs the intro too.
		expect(a.prompt!.params).toMatchObject({ sessionId: 'acp-1' });
		expect(JSON.stringify(a.prompt!.params)).toContain('earlier ask');
		expect(JSON.stringify(a.prompt!.params)).toContain('one of several AI agents');
		expect(chat().members[0].sessionId).toBe('acp-1');
	});

	it('tries to catch the summary up on a failed resume, and flags a handoff it could not', async () => {
		caps = { loadSession: true, loadFails: true };
		setup({ ...member('assess', 'acp-old'), acpLoads: true, seen: 40 });
		for (let i = 0; i < 40; i++)
			chat().messages.push({
				id: `m${i}`,
				role: 'user',
				text: `ask ${i}`,
				at: new Date().toISOString()
			});
		Object.assign(chat(), { summary: 'old summary', summaryUpTo: 2 });
		const a = await start('next');
		for (let i = 0; i < 5; i++) await tick();
		// No Claude or Codex teammate can write it, so the summary stays 39 messages behind.
		expect(chat().summaryTriedAt).toBeGreaterThan(40);
		expect(chat().events.at(-1)).toMatch(
			/couldn't resume its session; \d+ messages between the summary and its recent history are missing/
		);
		expect(a.prompt!.params).toMatchObject({ sessionId: 'acp-1' });
		expect(JSON.stringify(a.prompt!.params)).toContain('old summary');
	});

	describe('summary refresh on a failed resume, with a Claude teammate to write it', () => {
		let summary: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
		beforeEach(() => {
			caps = { loadSession: true, loadFails: true };
			setup({ ...member('assess', 'acp-old'), acpLoads: true, seen: 40 });
			chat().members.push({
				...member('implement'),
				id: 'x',
				handle: 'claude',
				provider: 'claude'
			});
			for (let i = 0; i < 40; i++)
				chat().messages.push({
					id: `m${i}`,
					role: 'user',
					text: `ask ${i}`,
					at: new Date().toISOString()
				});
			Object.assign(chat(), { summary: 'old summary', summaryUpTo: 2 });
			// The one-shot summary process stays open until the test ends it.
			const spawn = engine.spawn;
			engine.spawn = ((bin: string, args: string[], options: object) => {
				if (bin !== 'claude') return spawn(bin, args, options as never);
				summary = Object.assign(new EventEmitter(), {
					pid: 8,
					stdout: stream(),
					stderr: stream(),
					stdin: { on() {}, end() {} }
				});
				return summary;
			}) as never;
		});
		const write = (text: string) => {
			summary.stdout.emit('data', text);
			summary.emit('close', 0);
		};

		it('sends the rebuilt prompt with the refreshed summary', async () => {
			const a = await start('next');
			expect(a.prompt).toBeNull();
			write('new summary');
			for (let i = 0; i < 5; i++) await tick();
			expect(JSON.stringify(a.prompt!.params)).toContain('new summary');
			expect(chat().events.join('\n')).not.toMatch(/couldn't resume/);
		});

		it('sends nothing when the turn is stopped while the summary is written', async () => {
			const a = await start('next');
			engine.cancel('c');
			write('new summary');
			for (let i = 0; i < 5; i++) await tick();
			expect(a.received.map((m) => m.method)).not.toContain('session/prompt');
		});
	});

	it('a message sent with interrupt cancels the running turn and keeps the agent process', async () => {
		setup();
		const a = await start('build it');
		const kill = vi.mocked(process.kill);
		kill.mockClear();
		engine.turn('c', 'no, do the other thing', [], true);
		const stopped = chat().messages.find((m) => m.role === 'agent');
		expect(stopped).toMatchObject({ status: 'cancelled', redirected: true });
		expect(a.received.at(-1)).toMatchObject({
			method: 'session/cancel',
			params: { sessionId: 'acp-1' }
		});
		expect(kill).not.toHaveBeenCalled();
		end(a, 'cancelled');
		for (let i = 0; i < 5; i++) await tick();
		// The next turn runs in the same process and says why the last one ended.
		expect(agents.at(-1)).toBe(a);
		const text = JSON.stringify(a.prompt!.params);
		expect(text).toContain('no, do the other thing');
		expect(text).toContain('interrupted your last turn');
		expect(
			chat()
				.messages.filter((m) => m.role === 'agent')
				.map((m) => m.status)
		).toEqual(['cancelled', 'running']);
	});

	it('an agent that ignores the cancel is killed and the redirect runs in a new process', async () => {
		setup();
		const a = await start('build it');
		const kill = vi.mocked(process.kill);
		kill.mockClear();
		vi.useFakeTimers({ toFake: ['setTimeout'] });
		try {
			engine.turn('c', 'no, do the other thing', [], true);
			vi.advanceTimersByTime(5000);
		} finally {
			vi.useRealTimers();
		}
		expect(kill).toHaveBeenCalledWith(-7, 'SIGTERM');
		a.emit('close', null);
		for (let i = 0; i < 5; i++) await tick();
		const b = agents.at(-1)!;
		expect(b).not.toBe(a);
		expect(JSON.stringify(b.prompt!.params)).toContain('no, do the other thing');
	});

	it('a message sent without interrupt waits for the running turn', async () => {
		setup();
		const a = await start('build it');
		engine.turn('c', 'also this', []);
		expect(chat().messages.find((m) => m.role === 'agent')!.status).toBe('running');
		expect(chat().members[0].status).toBe('running');
		expect(engine.queue).toHaveLength(1);
		end(a);
		for (let i = 0; i < 5; i++) await tick();
		expect(JSON.stringify(a.prompt!.params)).toContain('also this');
		expect(JSON.stringify(a.prompt!.params)).not.toContain('interrupted your last turn');
	});

	it('offers Corpus tools only to agents with HTTP MCP support', async () => {
		engine.mcpUrl = 'http://localhost/mcp';
		setup();
		let a = await start();
		expect(a.received[1].params).toMatchObject({ mcpServers: [] });
		expect(chat().members[0].corpusTools).toMatch(/^not offered/);
		end(a);
		await tick();

		engine.cancel('c');
		a.emit('close', null);
		caps = { mcpCapabilities: { http: true } };
		a = await start();
		const [server] = (a.received[1].params as { mcpServers: { headers: { value: string }[] }[] })
			.mcpServers;
		expect(server).toMatchObject({ type: 'http', name: 'corpus', url: 'http://localhost/mcp' });
		expect(chat().members[0].corpusTools).toBe('offered');
		// The first call on its token is what shows it connected.
		engine.mcpAgent(server.headers[0].value.replace('Bearer ', ''));
		expect(chat().members[0].corpusTools).toBe('connected');
	});

	it('takes the edit lock for every directory its thread spans, in any mode', () => {
		setup();
		engine.store.state.chats.push({
			id: 'd',
			workspaceId: 'w',
			title: 'Other',
			status: 'idle',
			members: [{ ...member('implement'), id: 'x', provider: 'claude' }],
			leadId: 'x',
			messages: [],
			events: []
		});
		const w = engine.store.get('workspaces', 'w');
		const other = engine.store.get('chats', 'd');
		// An assess-mode ACP turn still holds the lock against a writer elsewhere.
		engine.running.set('c:o', {
			chatId: 'c',
			memberId: 'o',
			workspaceId: 'w',
			writer: true,
			child: null
		});
		expect(engine.blockedBy(other, other.members[0], w)).toMatch(/^the edit lock \(@opencode/);
		// And an ACP agent waits on a writer in a thread whose extra repositories overlap its own.
		engine.running.clear();
		other.workspaceId = 'elsewhere';
		other.extraDirs = [dir];
		engine.running.set('d:x', {
			chatId: 'd',
			memberId: 'x',
			workspaceId: 'elsewhere',
			writer: true,
			child: null
		});
		expect(engine.blockedBy(chat(), chat().members[0], w)).toMatch(/^the edit lock/);
	});

	it('lets writers in one thread edit at once, but not writers in another thread', () => {
		setup();
		const writer = (id: string) => ({ ...member('implement'), id, handle: id, provider: 'claude' });
		const thread = (id: string, ...ids: string[]) => ({
			id,
			workspaceId: 'w',
			title: id,
			status: 'idle',
			members: ids.map(writer),
			leadId: ids[0],
			messages: [],
			events: []
		});
		engine.store.state.chats.push(thread('d', 'x', 'y'), thread('e', 'z'));
		const w = engine.store.get('workspaces', 'w');
		const team = engine.store.get('chats', 'd');
		const other = engine.store.get('chats', 'e');
		engine.running.set('d:x', {
			chatId: 'd',
			memberId: 'x',
			workspaceId: 'w',
			writer: true,
			child: null
		});
		expect(engine.blockedBy(team, team.members[1], w)).toBeNull();
		expect(engine.blockedBy(other, other.members[0], w)).toMatch(/^the edit lock \(@x in “d”/);
	});

	it('locks against a thread whose edits moved it into the ACP checkout', () => {
		setup();
		// A Claude thread started in another workspace, then edited files in this one's checkout.
		fs.mkdirSync(path.join(dir, '.git'));
		engine.store.state.chats.push({
			id: 'd',
			workspaceId: 'elsewhere',
			title: 'Other',
			status: 'idle',
			members: [{ ...member('implement'), id: 'x', provider: 'claude' }],
			leadId: 'x',
			messages: [
				{
					id: 'e',
					role: 'agent',
					memberId: 'x',
					text: '',
					blocks: [{ kind: 'tool', name: 'Edit', path: path.join(dir, 'a.js') }]
				}
			],
			events: []
		});
		const w = engine.store.get('workspaces', 'w');
		const other = engine.store.get('chats', 'd');
		engine.running.set('d:x', {
			chatId: 'd',
			memberId: 'x',
			workspaceId: 'elsewhere',
			writer: true,
			child: null
		});
		expect(engine.blockedBy(chat(), chat().members[0], w)).toMatch(/^the edit lock \(@opencode/);
		// And the other way round: the Claude thread waits on the ACP turn.
		engine.running.clear();
		engine.running.set('c:o', {
			chatId: 'c',
			memberId: 'o',
			workspaceId: 'w',
			writer: true,
			child: null
		});
		expect(engine.blockedBy(other, other.members[0], w)).toMatch(/^the edit lock \(@opencode/);
	});

	it('adds an ACP member from Settings and rejects an unknown one', () => {
		setup();
		const m = engine.addMember('c', { provider: 'acp:opencode', mode: 'implement', model: 'x' });
		expect(m).toMatchObject({
			provider: 'acp',
			agentId: 'opencode',
			name: 'OpenCode 2',
			// Kept: the session switches to it over ACP (see ACP model selection).
			model: 'x'
		});
		expect(() => engine.addMember('c', { provider: 'acp:gone' })).toThrow(/ACP agent/);
	});
});

describe('Grok provider', () => {
	let dir: string;
	let engine: Engine;
	let agents: FakeAgent[];
	const member = (mode = 'assess', extra: Record<string, unknown> = {}) => ({
		id: 'g',
		name: 'Grok',
		handle: 'grok',
		role: '',
		provider: 'grok',
		mode,
		model: '',
		color: 0,
		sessionId: null,
		status: 'idle',
		seen: 0,
		costUsd: 0,
		...extra
	});
	const setup = (m = member()) => {
		engine.store.state.chats.push({
			id: 'c',
			workspaceId: 'w',
			title: 'Thread',
			status: 'idle',
			members: [m],
			leadId: 'g',
			messages: [],
			events: []
		});
	};
	const start = async (text = 'hi') => {
		engine.turn('c', text);
		for (let i = 0; i < 8; i++) await tick();
		return agents.at(-1)!;
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-grok-'));
		agents = [];
		vi.spyOn(process, 'kill').mockImplementation(() => true);
		const store = new Store(dir);
		store.state.workspaces.push({ id: 'w', path: dir, branch: 'main' });
		engine = new Engine(store, () => {}, ((bin: string, args: string[]) => {
			const a = fakeAgent(bin, args, { loadSession: true, mcpCapabilities: { http: true } });
			agents.push(a);
			return a;
		}) as never);
		engine.mcpUrl = 'http://localhost:2222/api/mcp' as never;
	});
	afterEach(() => {
		vi.restoreAllMocks();
		engine.flushChanges();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('starts Grok over ACP, offers Corpus tools, and uses Ask mode when read-only', async () => {
		setup();
		const a = await start();
		expect(a.bin).toBe('grok');
		expect(a.args).toEqual(expect.arrayContaining(['agent', '--no-leader', 'stdio']));
		expect(a.args).not.toContain('--always-approve');
		expect(a.received.map((m) => m.method)).toEqual([
			'initialize',
			'session/new',
			'session/set_mode',
			'session/prompt'
		]);
		expect(a.received.find((m) => m.method === 'session/new')!.params).toMatchObject({
			mcpServers: [{ type: 'http', name: 'corpus' }]
		});
		expect(a.received.find((m) => m.method === 'session/set_mode')!.params).toMatchObject({
			modeId: 'ask'
		});
	});

	it('lets a writer use Agent mode and always-approve with full access', async () => {
		setup(member('implement', { fullAccess: true }));
		const a = await start();
		expect(a.args).toContain('--always-approve');
		expect(a.received.find((m) => m.method === 'session/set_mode')).toBeUndefined();
	});

	it('adds a Grok member and rejects an unknown provider', () => {
		setup();
		const m = engine.addMember('c', { provider: 'grok', mode: 'implement' });
		expect(m).toMatchObject({ provider: 'grok', name: 'Grok 2' });
		expect(() => engine.addMember('c', { provider: 'gemini' })).toThrow(/Grok/);
	});

	it('posts Grok-generated images to the thread and moves them into the project', async () => {
		const grokHome = path.join(dir, 'grok-home');
		const prev = process.env.GROK_HOME;
		process.env.GROK_HOME = grokHome;
		try {
			setup(member('implement'));
			const a = await start();
			const slug = path.resolve(dir).replace(/^[\\/]+/, '').replace(/[/\\]/g, '-');
			const assets = path.join(grokHome, 'agent-host', 'projects', slug, 'assets');
			fs.mkdirSync(assets, { recursive: true });
			const png = Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
				'base64'
			);
			const generated = path.join(assets, 'sad-puppy.png');
			const inbound = path.join(assets, 'image-1798852855249-0.png');
			fs.writeFileSync(generated, png);
			fs.writeFileSync(inbound, png);
			fs.writeFileSync(path.join(dir, 'sad-puppy.png'), Buffer.from('taken'));
			a.stdout.emit(
				'data',
				`${JSON.stringify({
					jsonrpc: '2.0',
					method: 'session/update',
					params: {
						update: {
							sessionUpdate: 'tool_call',
							toolCallId: 'img1',
							kind: 'other',
							title: 'GenerateImage',
							status: 'completed',
							content: [
								{
									type: 'content',
									content: {
										type: 'text',
										text: `Successfully generated image at: ${generated}`
									}
								}
							]
						}
					}
				})}\n`
			);
			await tick();
			a.stdout.emit(
				'data',
				`${JSON.stringify({ jsonrpc: '2.0', id: a.prompt!.id, result: { stopReason: 'end_turn' } })}\n`
			);
			await tick();
			const msg = engine.store.get('chats', 'c').messages.at(-1);
			expect(msg.images).toEqual([
				expect.objectContaining({ name: 'sad-puppy.png', generated: true })
			]);
			expect(fs.existsSync(path.join(dir, 'uploads', 'c', `${msg.id}-0.png`))).toBe(true);
			expect(fs.readFileSync(path.join(dir, 'sad-puppy.png')).toString()).toBe('taken');
			expect(fs.readFileSync(path.join(dir, 'sad-puppy-1.png'))).toEqual(png);
			expect(fs.existsSync(generated)).toBe(false);
			expect(fs.existsSync(inbound)).toBe(true);
		} finally {
			if (prev === undefined) delete process.env.GROK_HOME;
			else process.env.GROK_HOME = prev;
		}
	});
});

describe('grokGeneratedImages', () => {
	it('reads Grok Build assets for the workspace slug', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-grok-assets-'));
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-grok-home-'));
		try {
			const slug = path.resolve(root).replace(/^[\\/]+/, '').replace(/[/\\]/g, '-');
			const assets = path.join(home, 'agent-host', 'projects', slug, 'assets');
			fs.mkdirSync(assets, { recursive: true });
			const png = Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
				'base64'
			);
			fs.writeFileSync(path.join(assets, 'out.png'), png);
			fs.writeFileSync(path.join(assets, 'image-1798852855249-0.png'), png);
			expect(grokGeneratedImages(root, Date.now(), { GROK_HOME: home }).map((f) => f.name)).toEqual([
				'out.png'
			]);
			expect(grokGeneratedImages(root, Date.now() + 10_000, { GROK_HOME: home })).toEqual([]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it('takes only GenerateImage result paths inside this workspace assets dir', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-grok-paths-'));
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-grok-home-'));
		try {
			const slug = path.resolve(root).replace(/^[\\/]+/, '').replace(/[/\\]/g, '-');
			const assets = path.join(home, 'agent-host', 'projects', slug, 'assets');
			fs.mkdirSync(assets, { recursive: true });
			const png = Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
				'base64'
			);
			const out = path.join(assets, 'out.png');
			const inbound = path.join(assets, 'image-1798852855249-0.png');
			const other = path.join(root, 'other.png');
			fs.writeFileSync(out, png);
			fs.writeFileSync(inbound, png);
			fs.writeFileSync(other, png);
			const env = { GROK_HOME: home };
			expect(
				grokImagePaths(
					[
						{
							kind: 'tool',
							name: 'GenerateImage',
							status: 'done',
							result: `generated ${out} and also ${inbound} and ${other}`
						},
						{ kind: 'tool', name: 'Read', status: 'done', result: other }
					],
					root,
					Date.now(),
					env
				)
			).toEqual([out]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(home, { recursive: true, force: true });
		}
	});
});

describe('ACP model selection', () => {
	// A client whose agent answers session/new with `session`, recording what it was sent.
	function client(session: Record<string, unknown>) {
		const sent: Rpc[] = [];
		const c: AcpClient = new AcpClient(
			(line: string) => {
				const msg = JSON.parse(line) as Rpc;
				sent.push(msg);
				const result =
					msg.method === 'initialize'
						? { protocolVersion: 1, agentCapabilities: {} }
						: msg.method === 'session/new'
							? { sessionId: 's1', ...session }
							: {};
				setImmediate(() => c.receive({ jsonrpc: '2.0', id: msg.id, result }));
			},
			{ emit: () => {}, writes: () => false }
		);
		return { c, sent };
	}
	const start = (c: AcpClient, model: string) =>
		c.start({ cwd: '/tmp', sessionId: null, model, mcp: () => [] });
	const configOption = {
		configOptions: [
			{
				id: 'model',
				name: 'Model',
				category: 'model',
				type: 'select',
				currentValue: 'a',
				options: [
					{
						group: 'g',
						name: 'G',
						options: [
							{ value: 'a', name: 'A' },
							{ value: 'b', name: 'B' }
						]
					}
				]
			}
		]
	};

	it('switches the model through the session config option', async () => {
		const { c, sent } = client(configOption);
		await start(c, 'b');
		expect(sent.at(-1)).toMatchObject({
			method: 'session/set_config_option',
			params: { sessionId: 's1', configId: 'model', value: 'b' }
		});
		expect(c.modelOption()?.options[0].options).toHaveLength(2);
	});

	it('sends nothing when the session is already on that model, or no model is asked for', async () => {
		for (const model of ['a', '']) {
			const { c, sent } = client(configOption);
			await start(c, model);
			expect(sent.at(-1)?.method).toBe('session/new');
		}
	});

	it('falls back to session/set_model for agents that send the older models field', async () => {
		const { c, sent } = client({
			models: { currentModelId: 'x', availableModels: [{ modelId: 'x' }, { modelId: 'y' }] }
		});
		await start(c, 'y');
		expect(sent.at(-1)).toMatchObject({
			method: 'session/set_model',
			params: { sessionId: 's1', modelId: 'y' }
		});
	});

	it('fails to start when a model is asked of an agent that offers no choice', async () => {
		const { c } = client({});
		await expect(start(c, 'y')).rejects.toThrow(/doesn't let Workbench pick its model/);
	});
});

describe('parseAcpAgents', () => {
	it('reads one "Name: command" per line', () => {
		expect(parseAcpAgents('OpenCode: opencode acp\n\n  Gemini CLI:  gemini --acp  ')).toEqual([
			{ id: 'opencode', name: 'OpenCode', command: 'opencode acp' },
			{ id: 'gemini-cli', name: 'Gemini CLI', command: 'gemini --acp' }
		]);
	});
	it('rejects lines without a command and duplicate names', () => {
		expect(() => parseAcpAgents('opencode acp')).toThrow(/Name: command/);
		expect(() => parseAcpAgents('A: x\na: y')).toThrow(/Two agents/);
	});
});
