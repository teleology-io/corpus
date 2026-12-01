import { describe, expect, it } from 'vitest';
import { readThread, searchThread } from '../../src/lib/server/wrx/thread-search.js';

const chat = {
	members: [{ id: 'a', handle: 'claude' }],
	messages: [
		{ id: '0', role: 'user', text: 'Only @claude commits; push straight to master.', at: 't0' },
		{
			id: '1',
			role: 'agent',
			memberId: 'a',
			text: 'Rotation reads the last assistant event usage because result usage sums every call.',
			at: 't1'
		},
		{ id: '2', role: 'user', text: 'ok', at: 't2' },
		{
			id: '3',
			role: 'agent',
			memberId: 'a',
			text: `${'x'.repeat(2000)} the master branch ${'y'.repeat(2000)}`,
			at: 't3'
		},
		{
			id: '4',
			role: 'agent',
			memberId: 'a',
			text: 'master still running',
			status: 'running',
			at: 't4'
		},
		{ id: '5', role: 'agent', memberId: 'gone', text: 'Old note about usage.', at: 't5' }
	]
};

describe('thread search', () => {
	it('ranks by matched terms, rarer terms first, and skips running messages', () => {
		const r = searchThread(chat, 'rotation usage');
		expect(r[0]).toMatchObject({ index: 1, from: '@claude', matched: ['rotation', 'usage'] });
		expect(r.map((x) => x.index)).toEqual([1, 5]);
		expect(r[1].from).toBe('former agent');
		expect(searchThread(chat, 'master').map((x) => x.index)).toEqual([3, 0]);
	});

	it('excerpts long messages around the match', () => {
		const [hit] = searchThread(chat, 'branch');
		expect(hit.excerpt).toContain('the master branch');
		expect(hit.excerpt.length).toBeLessThanOrEqual(602);
		expect(hit.excerpt.startsWith('…')).toBe(true);
	});

	it('returns nothing for an empty query', () => {
		expect(searchThread(chat, ' ? ')).toEqual([]);
	});

	it('reads whole messages from an index, skipping running ones', () => {
		const r = readThread(chat, 3, 3);
		expect(r.messages.map((m) => m.index)).toEqual([3, 5]);
		expect(r.messages[0].text).toHaveLength(chat.messages[3].text.length);
		expect(r.total).toBe(6);
	});
});
