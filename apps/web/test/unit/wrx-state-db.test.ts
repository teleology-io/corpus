import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/lib/server/wrx/core.js';
import { hasState } from '../../src/lib/server/wrx/state-db.js';

let dir: string;
const stores: Store[] = [];

const open = () => {
	const s = new Store(dir);
	stores.push(s);
	return s;
};
const chat = (id: string, messages: object[]) => ({
	id,
	title: id,
	workspaceId: 'w1',
	status: 'idle',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z',
	members: [{ id: 'm1', name: 'Claude', handle: 'claude', provider: 'claude', status: 'idle' }],
	leadId: 'm1',
	events: [],
	messages
});
const msg = (id: string, extra: object = {}) => ({
	id,
	role: 'user',
	text: `text ${id}`,
	at: '2026-01-01T00:00:00.000Z',
	...extra
});
const legacy = (state: object) =>
	fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
const base = { projects: [], workspaces: [], environments: [], tasks: [] };

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-state-')));
});
afterEach(() => {
	for (const s of stores.splice(0)) {
		clearTimeout(s.syncTimer);
		s.disk.close();
	}
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('Workbench state on disk', () => {
	it('starts empty in a new directory', () => {
		expect(hasState(dir)).toBe(false);
		const s = open();
		expect(s.state.chats).toEqual([]);
		expect(hasState(dir)).toBe(true);
		expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
	});

	it('imports state.json once and keeps it as a backup', () => {
		legacy({ ...base, chats: [chat('c1', [msg('a'), msg('b')])], tasks: [{ id: 't1' }] });
		const s = open();
		expect(s.state.chats[0].messages.map((m: { id: string }) => m.id)).toEqual(['a', 'b']);
		expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
		expect(fs.existsSync(path.join(dir, 'state.json.bak'))).toBe(true);
		const again = open();
		// Loading gives a task from before steps its step.
		expect(again.state.tasks).toEqual([{ id: 't1', step: 'todo' }]);
		expect(again.state.chats[0].messages).toHaveLength(2);
	});

	it('re-imports a state.json written after the database (an older Corpus ran)', () => {
		legacy({ ...base, chats: [chat('c1', [msg('a')])] });
		open();
		const later = Date.now() / 1000 + 60;
		legacy({ ...base, chats: [chat('c2', [msg('x'), msg('y')])] });
		fs.utimesSync(path.join(dir, 'state.json'), later, later);
		const s = open();
		expect(s.state.chats.map((c: { id: string }) => c.id)).toEqual(['c2']);
		expect(s.state.chats[0].messages).toHaveLength(2);
		// The first backup is never overwritten.
		expect(fs.readdirSync(dir).filter((f) => f.startsWith('state.json.bak'))).toHaveLength(2);
		expect(open().state.chats.map((c: { id: string }) => c.id)).toEqual(['c2']);
	});

	it('ignores a state.json older than the database', () => {
		open().state.tasks.push({ id: 'kept' });
		stores[0].save();
		legacy({ ...base, chats: [], tasks: [{ id: 'old' }] });
		const past = Date.now() / 1000 - 3600;
		fs.utimesSync(path.join(dir, 'state.json'), past, past);
		expect(open().state.tasks).toEqual([{ id: 'kept', step: 'todo' }]);
	});

	it('saves appended messages, streaming edits and deletions', () => {
		const s = open();
		const c = chat('c1', [msg('a')]);
		s.state.chats.push(c);
		s.save();
		const turn = msg('b', { role: 'agent', status: 'running', text: '' });
		c.messages.push(turn);
		s.save();
		turn.text = 'partial';
		s.save();
		turn.text = 'final';
		turn.status = 'done';
		c.messages.push(msg('c'));
		s.save();
		const loaded = open().state.chats[0];
		expect(loaded.messages.map((m: { text: string }) => m.text)).toEqual([
			'text a',
			'final',
			'text c'
		]);
		expect(loaded.messages[1].status).toBe('done');

		s.state.chats = [];
		s.save();
		expect(open().state.chats).toEqual([]);
	});

	it('writes an older message changed in place once touched', () => {
		const s = open();
		const c = chat('c1', [msg('a', { paused: { memberIds: ['m1'] } }), msg('b')]);
		s.state.chats.push(c);
		s.save();
		delete (c.messages[0] as { paused?: object }).paused;
		s.touch(c, 0);
		s.save();
		expect(open().state.chats[0].messages[0].paused).toBeUndefined();
	});

	it('catches an untouched in-place change once threads are idle', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const s = open();
		const c = chat('c1', [msg('a'), msg('b')]);
		s.state.chats.push(c);
		s.save();
		(c.messages[0] as { text: string }).text = 'edited';
		c.updatedAt = 'later';
		s.save(); // the chat changed, so it's due a full comparison
		expect(open().state.chats[0].messages[0].text).toBe('text a');
		vi.runOnlyPendingTimers();
		vi.useRealTimers();
		expect(open().state.chats[0].messages[0].text).toBe('edited');
	});

	it('keeps thread order and settles running turns on restart', () => {
		const s = open();
		s.state.chats.push(
			chat('c2', [msg('x')]),
			chat('c1', [msg('a', { role: 'agent', memberId: 'm1', status: 'running' })])
		);
		s.state.chats[1].status = 'running';
		s.save();
		const loaded = open().state.chats;
		expect(loaded.map((c: { id: string }) => c.id)).toEqual(['c2', 'c1']);
		expect(loaded[1].messages[0].status).toBe('interrupted');
		expect(loaded[1].messages.at(-1).role).toBe('system');
	});
});
