import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain JS module
import { acknowledge, inboxWatcher, needsYou } from '../../src/lib/wrx/inbox.js';
import { markSeen } from '../../src/lib/server/wrx/core.js';

type Chat = {
	id: string;
	status: string;
	updatedAt?: string;
	seenAt?: string;
	awaitingReply?: boolean;
	messages: { role: string; text?: string }[];
};

const T = (n: number) => `2026-12-03T10:00:0${n}.000Z`;
const human = { role: 'user', text: 'go' };
const agent = { role: 'agent', text: 'done' };
const chat = (over: Partial<Chat> = {}): Chat => ({
	id: 'a',
	status: 'completed',
	updatedAt: T(1),
	messages: [human, agent],
	...over
});

describe('needsYou', () => {
	it('lists a finished, failed or paused thread until its turn end is seen', () => {
		expect(needsYou(chat())).toBe('Finished');
		expect(needsYou(chat({ status: 'failed' }))).toBe('Failed');
		expect(needsYou(chat({ awaitingReply: true }))).toBe('Paused');
		expect(needsYou(chat({ seenAt: T(1) }))).toBeNull();
		expect(needsYou(chat(), T(2))).toBeNull();
	});

	it('ignores a thread whose handoff is still running or queued', () => {
		expect(needsYou(chat({ status: 'running' }))).toBeNull();
		expect(needsYou(chat({ status: 'queued' }))).toBeNull();
	});
});

describe('inboxWatcher', () => {
	it('announces the first thread to finish after an empty initial load', () => {
		const watch = inboxWatcher();
		expect(watch([chat({ status: 'running' })], '')).toEqual([]);
		expect(watch([chat({ status: 'running' })], '')).toEqual([]);
		const fresh = watch([chat()], '');
		expect(fresh.map((x: { why: string }) => x.why)).toEqual(['Finished']);
	});

	it("doesn't announce what was already waiting at load, or the same turn end twice", () => {
		const watch = inboxWatcher();
		expect(watch([chat()], '')).toEqual([]);
		expect(watch([chat()], '')).toEqual([]);
		expect(watch([chat({ updatedAt: T(2) })], '')).toHaveLength(1);
	});

	it('announces once when a handoff ends with another agent’s turn', () => {
		const watch = inboxWatcher();
		watch([], '');
		// First agent finished and handed off; the second is queued, then running.
		expect(watch([chat({ status: 'queued', updatedAt: T(1) })], '')).toEqual([]);
		expect(watch([chat({ status: 'running', updatedAt: T(1) })], '')).toEqual([]);
		// Second agent's turn ends: one notification, for the thread's final state.
		expect(watch([chat({ updatedAt: T(2) })], '')).toHaveLength(1);
		expect(watch([chat({ updatedAt: T(2) })], '')).toEqual([]);
	});
});

describe('markSeen', () => {
	it('acknowledges only the turn end the client saw, not a later one', () => {
		// The human saw the first agent's turn end at T1; the next turn ended at T2 before the ack landed.
		const chats = [chat({ updatedAt: T(2) })];
		markSeen(chats, [{ id: 'a', at: T(1) }]);
		expect(chats[0].seenAt).toBe(T(1));
		expect(needsYou(chats[0])).toBe('Finished');
		markSeen(chats, [{ id: 'a', at: T(2) }]);
		expect(needsYou(chats[0])).toBeNull();
	});

	it('never moves seenAt backward and ignores unknown threads or bad input', () => {
		const chats = [chat({ seenAt: T(3) })];
		markSeen(chats, [
			{ id: 'a', at: T(1) },
			{ id: 'missing', at: T(5) },
			{ id: 'a', at: 5 as unknown as string }
		]);
		expect(chats[0].seenAt).toBe(T(3));
		markSeen(chats);
		expect(chats[0].seenAt).toBe(T(3));
	});
});

describe('acknowledge', () => {
	it('sends the turn end the toast showed and keeps the dismissal on success', async () => {
		const shown = new Map([['wrx-inbox:a', `${T(1)}:Finished`]]);
		const post = vi.fn().mockResolvedValue({});
		expect(await acknowledge(chat(), 'wrx-inbox:a', shown, post)).toBeNull();
		expect(post).toHaveBeenCalledWith({ seen: [{ id: 'a', at: T(1) }] });
		expect(shown.has('wrx-inbox:a')).toBe(true);
	});

	it('forgets the dismissal when the server never records it, so the toast comes back', async () => {
		const shown = new Map([['wrx-inbox:a', `${T(1)}:Finished`]]);
		const error = await acknowledge(chat(), 'wrx-inbox:a', shown, () =>
			Promise.reject(new Error('offline'))
		);
		expect(error?.message).toBe('offline');
		expect(shown.has('wrx-inbox:a')).toBe(false);
		// The thread was never marked seen, so it still needs the human.
		expect(needsYou(chat())).toBe('Finished');
	});
});
