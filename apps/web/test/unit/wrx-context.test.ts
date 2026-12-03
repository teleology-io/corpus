import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	Engine,
	ROTATE_CONTEXT_TOKENS,
	ROTATE_TURNS,
	Store,
	clientChats,
	earlierHumanMessages,
	freshHistory,
	promptTranscript,
	turnCosts
} from '../../src/lib/server/wrx/core.js';

type FakeChild = EventEmitter & {
	stdout: EventEmitter & { setEncoding: () => void };
	stderr: EventEmitter & { setEncoding: () => void };
	stdin: { on: () => void; end: (text: string) => void; write: (text: string) => void };
	prompt: string;
	writes: number;
	args: string[];
};

const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });

const agent = (id: string, sessionId: string | null = null) => ({
	id,
	name: id.toUpperCase(),
	handle: id,
	role: '',
	provider: 'claude',
	mode: 'assess',
	model: '',
	color: 0,
	sessionId,
	status: 'idle',
	seen: 0,
	costUsd: 0
});

describe('workbench agent context', () => {
	let dir: string;
	let engine: Engine;
	let children: FakeChild[];

	const reply = (child: FakeChild, text: string) =>
		child.stdout.emit(
			'data',
			`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`
		);
	const finish = (child: FakeChild, session: string) => {
		child.stdout.emit('data', `${JSON.stringify({ session_id: session })}\n`);
		child.emit('close', 0);
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-context-'));
		children = [];
		const store = new Store(dir);
		store.state.workspaces.push({ id: 'w', path: dir, branch: 'main' });
		store.state.chats.push({
			id: 'c',
			workspaceId: 'w',
			title: 'Thread',
			status: 'idle',
			members: [agent('a'), agent('b')],
			leadId: 'a',
			messages: [],
			events: []
		});
		engine = new Engine(store, () => {}, ((_bin: string, args: string[]) => {
			const child = Object.assign(new EventEmitter(), {
				stdout: stream(),
				stderr: stream(),
				prompt: '',
				writes: 0,
				args,
				stdin: {
					on() {},
					end(text: string) {
						child.prompt = text;
					},
					// Claude turns arrive as stream-json user lines; keep just their text.
					write(text: string) {
						child.writes++;
						child.prompt = JSON.parse(text)
							.message.content.filter((c: { type: string }) => c.type === 'text')
							.map((c: { text: string }) => c.text)
							.join('');
					}
				}
			}) as FakeChild;
			children.push(child);
			return child;
		}) as never);
	});

	afterEach(() => {
		engine.flushChanges();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('delivers a reply that was still running when a teammate started', () => {
		engine.turn('c', '@a start');
		const [a] = children;
		reply(a, 'partial from a');

		engine.turn('c', '@b look');
		const [, b] = children;
		expect(b.prompt).toContain('@b look');
		expect(b.prompt).not.toContain('partial from a');
		finish(b, 'b-session');

		reply(a, 'final from a');
		finish(a, 'a-session');

		engine.turn('c', '@b again');
		const next = children[2];
		expect(next.prompt).toContain('partial from a\n\nfinal from a');
		expect(next.prompt).toContain('@b again');
		expect(next.prompt).not.toContain('@b look');
	});

	it('does not repeat a withheld reply once it was delivered', () => {
		engine.turn('c', '@a start');
		engine.turn('c', '@b look');
		const [a, b] = children;
		finish(b, 'b-session');
		reply(a, 'final from a');
		finish(a, 'a-session');

		engine.turn('c', '@b again');
		finish(children[2], 'b-session');
		engine.turn('c', '@b third');
		expect(children[3].prompt).toContain('@b third');
		expect(children[3].prompt).not.toContain('final from a');
	});

	it('shows a fresh session its own earlier replies', () => {
		engine.turn('c', '@a propose options');
		reply(children[0], 'three options from a');
		finish(children[0], 'a-session');
		engine.store.state.chats[0].members[0].sessionId = null;

		engine.turn('c', '@a do all 3');
		expect(children[1].prompt).toContain('[A (@a)] three options from a');
		expect(children[1].prompt).toContain('@a do all 3');
	});

	it('keeps withholding a reply across turns until it finishes', () => {
		engine.turn('c', '@a start');
		engine.turn('c', '@b look');
		const [a, b] = children;
		reply(a, 'partial from a');
		finish(b, 'b-session');

		engine.turn('c', '@b again');
		expect(children[2].prompt).not.toContain('partial from a');
		finish(children[2], 'b-session');

		finish(a, 'a-session');
		engine.turn('c', '@b third');
		expect(children[3].prompt).toContain('partial from a');
	});

	const longThread = (n = 40) => {
		const chat = engine.store.get('chats', 'c');
		for (let i = 0; i < n; i++)
			chat.messages.push({ id: `old${i}`, role: 'user', text: `old message ${i}`, at: '' });
		return chat;
	};
	const settle = () => new Promise((r) => setTimeout(r, 0));

	it('rotates a long-running session onto a fresh summary plus recent messages', async () => {
		const chat = longThread();
		Object.assign(chat.members[0], { sessionId: 'a-old', turns: ROTATE_TURNS });
		engine.turn('c', '@a keep going');
		const [summarizer] = children;
		expect(summarizer.args).toEqual(expect.arrayContaining(['--print', 'haiku']));
		expect(summarizer.prompt).toContain('old message 0');
		expect(chat.summarizing).toBe(true);
		summarizer.stdout.emit('data', '- Goal: speed up long threads');
		summarizer.emit('close', 0);
		await settle();
		const agentRun = children[1];
		expect(agentRun.args).not.toContain('--resume');
		expect(agentRun.prompt).toContain('- Goal: speed up long threads');
		expect(agentRun.prompt).toContain('@a keep going');
		// The summary covers old message 0, so the transcript leaves it out, but the human's own
		// words come through verbatim in their own section.
		const [earlier, latest] = agentRun.prompt.split('Latest thread messages');
		expect(latest).not.toContain('old message 0');
		expect(earlier).toContain('word for word, oldest first');
		expect(earlier).toContain('- old message 0\n');
		expect(chat.members[0].turns).toBe(1);
		expect(chat.summaryUpTo).toBe(41);
	});

	it('rotates a session whose context passed the token limit before ROTATE_TURNS', () => {
		const chat = engine.store.get('chats', 'c');
		Object.assign(chat.members[0], {
			sessionId: 'a-old',
			turns: 3,
			seen: 0,
			contextTokens: ROTATE_CONTEXT_TOKENS
		});
		engine.turn('c', '@a next');
		expect(children[0].args).not.toContain('--resume');
		expect(chat.members[0].contextTokens).toBe(0);
	});

	it('keeps resuming a session below the rotation threshold', () => {
		const chat = longThread();
		Object.assign(chat.members[0], { sessionId: 'a-old', turns: 3, seen: 40 });
		engine.turn('c', '@a next');
		expect(children).toHaveLength(1);
		expect(children[0].args).toEqual(expect.arrayContaining(['--resume', 'a-old']));
		expect(chat.members[0].turns).toBe(4);
	});

	it('still starts the turn when the summary fails', async () => {
		const chat = longThread();
		engine.turn('c', '@b hello');
		const [summarizer] = children;
		summarizer.emit('close', 1);
		await settle();
		expect(chat.summary).toBeUndefined();
		expect(chat.summaryError).toContain('code 1');
		expect(children[1].prompt).toContain('@b hello');
		expect(children[1].prompt).toContain('old message 39');
	});

	it('keeps the session when the summary for a rotation fails', async () => {
		const chat = longThread();
		Object.assign(chat.members[0], { sessionId: 'a-old', turns: ROTATE_TURNS, seen: 40 });
		engine.turn('c', '@a keep going');
		children[0].emit('close', 1);
		await settle();
		expect(children[1].args).toEqual(expect.arrayContaining(['--resume', 'a-old']));
	});

	it('logs a reset that goes ahead with the summary behind', async () => {
		const chat = longThread();
		Object.assign(chat.members[0], { sessionId: 'a-old', turns: ROTATE_TURNS * 2, seen: 40 });
		engine.turn('c', '@a keep going');
		children[0].emit('close', 1);
		await settle();
		expect(children[1].args).not.toContain('--resume');
		expect(chat.events.at(-1)).toContain('summary 41 messages behind');
	});

	it('starts a fresh session from where the summary ends, not only the last few messages', () => {
		const chat = longThread();
		Object.assign(chat, { summary: '- Goal: older work', summaryUpTo: 30, summaryTriedAt: 41 });
		engine.turn('c', '@b hello');
		const [run] = children;
		expect(run.prompt).toContain('- Goal: older work');
		expect(run.prompt).toContain('old message 30');
		// Short messages: older ones fill in, up to 30 in all (the 41st is the new one).
		expect(run.prompt).toContain('old message 11');
		expect(run.prompt.split('Latest thread messages')[1]).not.toContain('old message 10');
	});

	it('points a fresh session at thread_search when it has Corpus tools', () => {
		const chat = longThread();
		Object.assign(chat, { summary: '- Goal: older work', summaryUpTo: 30, summaryTriedAt: 41 });
		engine.mcpUrl = 'http://localhost:2222/api/mcp' as never;
		engine.turn('c', '@b hello');
		expect(children[0].prompt).toContain('search with thread_search');
	});

	it('fills a fresh start with older messages only while they fit the transcript budget', () => {
		const chat = longThread();
		for (const m of chat.messages.slice(0, 30)) m.text = `${m.text} ${'x'.repeat(3000)}`;
		Object.assign(chat, { summary: '- Goal: older work', summaryUpTo: 30, summaryTriedAt: 41 });
		const history = freshHistory(chat);
		// The 11 messages after the summary, then about 7 of the 3k-character ones before it.
		expect(history[0].text).toMatch(/^old message 2[2-4] /);
		expect(history.at(-1).text).toBe('old message 39');
		expect(promptTranscript(chat, history).length).toBeLessThanOrEqual(24000);
	});

	it("carries the human's earlier messages verbatim, newest first within the budget", () => {
		const chat = longThread();
		chat.messages.splice(5, 0, { id: 'agent', role: 'agent', text: 'agent reply', at: '' });
		chat.messages[2].text = 'z'.repeat(5000);
		const history = chat.messages.slice(-10);
		const said = earlierHumanMessages(chat, history);
		expect(said).not.toContain('agent reply');
		expect(said).not.toContain('old message 30');
		expect(said.split('\n').at(-1)).toBe('- old message 29');
		expect(said).toContain(`- ${'z'.repeat(1500)}… [cut; thread_read has the rest]`);
		chat.messages.push(
			...Array.from({ length: 20 }, (_, i) => ({
				id: `big${i}`,
				role: 'user',
				text: `big ${i} ${'q'.repeat(1400)}`,
				at: ''
			}))
		);
		const capped = earlierHumanMessages(chat, chat.messages.slice(-1));
		expect(capped.length).toBeLessThanOrEqual(12000);
		expect(capped).toContain('big 18 ');
		expect(capped).not.toContain('big 0 ');
		expect(earlierHumanMessages(chat, chat.messages)).toBe('');
	});

	it('trims the prompt transcript by whole messages', () => {
		const chat = engine.store.get('chats', 'c');
		const history = [0, 1, 2].map((i) => ({
			id: `m${i}`,
			role: 'user',
			text: `${i}:${'y'.repeat(10000)}`,
			at: ''
		}));
		const text = promptTranscript(chat, history);
		expect(text.startsWith('[You (@you, the human)] 1:')).toBe(true);
		const huge = promptTranscript(chat, [{ ...history[0], text: 'z'.repeat(30000) }]);
		expect(huge).toHaveLength(24000);
	});

	it('sends the open chat windowed and other chats as a preview', () => {
		const chat = longThread(100);
		const other = { ...chat, id: 'd', messages: chat.messages.slice(), summary: 'secret' };
		const [open, preview] = clientChats([chat, other], 'c', 60);
		expect(open.messages).toHaveLength(60);
		expect(open.messageCount).toBe(100);
		expect(open.messages.at(-1).text).toBe('old message 99');
		expect(preview.partial).toBe(true);
		expect(preview.messages).toEqual([expect.objectContaining({ text: 'old message 99' })]);
		expect(preview.summary).toBeUndefined();
	});
});

describe('persistent Claude sessions', () => {
	let dir: string;
	let engine: Engine;
	let children: FakeChild[];
	const chat = () => engine.store.get('chats', 'c');
	const emit = (child: FakeChild, data: object) =>
		child.stdout.emit('data', `${JSON.stringify(data)}\n`);
	const say = (child: FakeChild, text: string) =>
		emit(child, { type: 'assistant', message: { content: [{ type: 'text', text }] } });
	const result = (child: FakeChild, cost = 0.01) =>
		emit(child, { type: 'result', session_id: 's1', total_cost_usd: cost, duration_ms: 5 });

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-session-'));
		children = [];
		vi.spyOn(process, 'kill').mockImplementation(() => true);
		const store = new Store(dir);
		store.state.workspaces.push({ id: 'w', path: dir, branch: 'main' });
		store.state.chats.push({
			id: 'c',
			workspaceId: 'w',
			title: 'Thread',
			status: 'idle',
			members: [agent('a')],
			leadId: 'a',
			messages: [],
			events: []
		});
		engine = new Engine(store, () => {}, ((_bin: string, args: string[]) => {
			const child = Object.assign(new EventEmitter(), {
				pid: 1,
				stdout: stream(),
				stderr: stream(),
				prompt: '',
				writes: 0,
				args,
				stdin: {
					on() {},
					end() {
						throw new Error('Claude stdin must stay open');
					},
					write(text: string) {
						child.writes++;
						child.prompt = JSON.parse(text).message.content[0].text;
					}
				}
			}) as FakeChild;
			children.push(child);
			return child;
		}) as never);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		engine.flushChanges();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("records the session's context size from the latest model call", () => {
		engine.turn('c', 'hi');
		const [a] = children;
		const usage = (input: number) =>
			emit(a, {
				type: 'assistant',
				message: {
					content: [{ type: 'text', text: 'ok' }],
					usage: {
						input_tokens: input,
						cache_read_input_tokens: 1000,
						cache_creation_input_tokens: 10
					}
				}
			});
		usage(5);
		usage(7);
		result(a);
		expect(chat().members[0].contextTokens).toBe(1017);
		expect(chat().messages.at(-1).contextTokens).toBe(1017);
	});

	it('ends the turn on result and reuses the live process for the next message', () => {
		engine.turn('c', 'arm a monitor');
		const [a] = children;
		expect(a.args).toEqual(expect.arrayContaining(['--input-format', 'stream-json']));
		say(a, 'armed');
		result(a);
		const reply = chat().messages.at(-1);
		expect(reply.status).toBe('done');
		expect(reply.costUsd).toBe(0.01);
		expect(chat().members[0].status).toBe('idle');
		expect(chat().members[0].live).toBe(true);

		engine.turn('c', 'hard stop at 5am');
		expect(children).toHaveLength(1);
		expect(a.writes).toBe(2);
		expect(a.prompt).toContain('hard stop at 5am');
		expect(chat().members[0].status).toBe('running');
	});

	it('posts output a background task wakes as its own message', () => {
		engine.turn('c', 'watch the run');
		const [a] = children;
		result(a);
		emit(a, { type: 'system', subtype: 'task_notification' });
		expect(chat().messages).toHaveLength(2);

		say(a, 'GAN finished, e2e started');
		const woke = chat().messages.at(-1);
		expect(woke.by).toBe('background');
		expect(woke.status).toBe('running');
		expect(chat().status).toBe('running');
		result(a, 0.03); // the process reports its running total
		expect(woke.status).toBe('done');
		expect(woke.text).toBe('GAN finished, e2e started');
		expect(woke.costUsd).toBeCloseTo(0.02);
		expect(chat().members[0].costUsd).toBeCloseTo(0.03);
	});

	it("counts each turn's own cost from the process's running total", () => {
		engine.turn('c', 'one');
		const [a] = children;
		result(a, 0.5);
		engine.turn('c', 'two');
		result(a, 0.75);
		engine.turn('c', 'three');
		result(a, 0.75); // a turn that spent nothing
		const costs = chat()
			.messages.filter((m: { role: string }) => m.role === 'agent')
			.map((m: { costUsd?: number }) => m.costUsd ?? 0);
		expect(costs[0]).toBeCloseTo(0.5);
		expect(costs[1]).toBeCloseTo(0.25);
		expect(costs[2] ?? 0).toBe(0);
		expect(chat().members[0].costUsd).toBeCloseTo(0.75);
	});

	it('queues a message sent during a background turn until it ends', () => {
		engine.turn('c', 'watch');
		const [a] = children;
		result(a);
		say(a, 'stall flagged');
		engine.turn('c', 'what happened?');
		expect(a.writes).toBe(1);
		result(a);
		expect(a.writes).toBe(2);
		expect(a.prompt).toContain('what happened?');
	});

	it('stop ends an idle session and the next message starts a new one', () => {
		engine.turn('c', 'watch');
		const [a] = children;
		result(a);
		engine.cancel('c');
		expect(process.kill).toHaveBeenCalled();
		expect(chat().members[0].live).toBe(false);
		say(a, 'late output from the dying process');
		expect(chat().messages).toHaveLength(2);
		a.emit('close', null);

		engine.turn('c', 'status');
		expect(children).toHaveLength(2);
		expect(children[1].args).toEqual(expect.arrayContaining(['--resume', 's1']));
	});

	it('fails the turn when the process dies mid-turn', () => {
		engine.turn('c', 'go');
		const [a] = children;
		a.stderr.emit('data', 'boom');
		a.emit('close', 1);
		const msg = chat().messages.at(-1);
		expect(msg.status).toBe('failed');
		expect(msg.error).toBe('boom');
		expect(chat().members[0].live).toBe(false);
	});
});

describe('turn costs', () => {
	const msg = (id: string, memberId: string, costUsd?: number, extra = {}) => ({
		id,
		role: 'agent',
		memberId,
		text: id,
		status: 'done',
		...(costUsd === undefined ? {} : { costUsd }),
		...extra
	});

	it('reads older costs as running totals per member, restarting when one drops', () => {
		const chat = {
			messages: [
				msg('1', 'a', 1),
				msg('2', 'b', 0.5),
				msg('3', 'a', 1.5),
				msg('4', 'a', 0.25), // a new process
				msg('5', 'a'), // no result
				msg('6', 'a', 0.1, { sessionCostUsd: 0.35 }) // already its own cost
			]
		};
		const costs = turnCosts(chat);
		expect(costs.get('1')).toBeCloseTo(1);
		expect(costs.get('2')).toBeCloseTo(0.5);
		expect(costs.get('3')).toBeCloseTo(0.5);
		expect(costs.get('4')).toBeCloseTo(0.25);
		expect(costs.has('5')).toBe(false);
		expect(costs.get('6')).toBeCloseTo(0.1);
	});

	it('recounts saved threads once on load', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-costs-'));
		try {
			const chat = {
				id: 'c',
				workspaceId: 'w',
				title: 'T',
				status: 'idle',
				members: [{ ...agent('a'), costUsd: 4 }],
				leadId: 'a',
				messages: [msg('1', 'a', 1), msg('2', 'a', 3)],
				events: []
			};
			fs.writeFileSync(
				path.join(dir, 'state.json'),
				JSON.stringify({ projects: [], workspaces: [], environments: [], chats: [chat], tasks: [] })
			);
			const store = new Store(dir);
			const [loaded] = store.state.chats;
			expect(loaded.messages.map((m: { costUsd: number }) => m.costUsd)).toEqual([1, 2]);
			expect(loaded.messages[1].sessionCostUsd).toBe(3);
			expect(loaded.members[0].costUsd).toBeCloseTo(3);
			expect(loaded.turnCosts).toBe(true);
			store.disk.close();
			const again = new Store(dir).state.chats[0];
			expect(again.messages.map((m: { costUsd: number }) => m.costUsd)).toEqual([1, 2]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
