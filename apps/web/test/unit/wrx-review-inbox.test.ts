import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// Open review requests the stubbed database returns, as the worker would have synced them.
const open: { id: string; title: string; pr: string; payload: object | null }[] = [];
vi.mock('@corpus/db', () => {
	const columns = new Proxy({}, { get: () => ({}) });
	const query = { from: () => query, innerJoin: () => query, where: async () => [...open] };
	return {
		optionalEnv: () => undefined,
		schema: { integrationItem: columns, integrationConnection: columns },
		db: { select: () => query }
	};
});

// Workbench keeps each user's state under WRX_DATA, read when index.js loads.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-review-inbox-'));
process.env.WRX_DATA = dir;
const { handleWrx, reviewEnded, checkReviewRequests } =
	await import('../../src/lib/server/wrx/index.js');

const call = async (route: string, body?: object) => {
	const res = await handleWrx({
		request: new Request(`http://localhost/api/wrx/${route}`, {
			method: body ? 'POST' : 'GET',
			headers: { 'Content-Type': 'application/json' },
			...(body ? { body: JSON.stringify(body) } : {})
		}),
		url: new URL(`http://localhost/api/wrx/${route}`),
		route,
		userId: 'u1',
		corpusWorkspaceId: 'w'
	});
	return res.json();
};
const ended = (id: string, itemId: string, status = 'findings') => ({
	id,
	itemId,
	title: 'Fix login',
	pr: 'acme/app#7',
	status,
	findings: 2
});

describe('"Needs you" for external reviews', () => {
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('lists a review that ended, once per pull request, until it is seen', async () => {
		reviewEnded('u1', ended('r1', 'pr-1'));
		reviewEnded('u1', ended('r2', 'pr-2', 'clean'));
		// A re-review of the same PR replaces the older entry.
		reviewEnded('u1', ended('r3', 'pr-1', 'failed'));
		let state = await call('state');
		expect(state.reviewInbox.map((r: { id: string }) => r.id)).toEqual(['r2', 'r3']);
		expect(state.reviewInbox[1]).toMatchObject({ status: 'failed', pr: 'acme/app#7' });
		expect(state.reviewInbox[1].at).toEqual(expect.any(String));

		await call('review-seen', { ids: ['r3'] });
		state = await call('state');
		expect(state.reviewInbox.map((r: { id: string }) => r.id)).toEqual(['r2']);
	});

	it('lists new review requests, not ones that were open before the first check', async () => {
		open.push({ id: 'pr-old', title: 'Old', pr: 'acme/app#1', payload: null });
		await checkReviewRequests();
		const ids = async () =>
			(await call('state')).reviewInbox.map((r: { id: string }) => r.id) as string[];
		expect(await ids()).toEqual(['r2']);

		open.push({ id: 'pr-9', title: 'Add search', pr: 'acme/app#9', payload: { author: 'dana' } });
		await checkReviewRequests();
		const state = await call('state');
		expect(state.reviewInbox.at(-1)).toMatchObject({
			id: 'request:pr-9',
			itemId: 'pr-9',
			status: 'requested',
			pr: 'acme/app#9',
			author: 'dana'
		});

		// Seen: a later check doesn't bring it back.
		await call('review-seen', { ids: ['request:pr-9'] });
		await checkReviewRequests();
		expect(await ids()).toEqual(['r2']);

		// A request that goes away takes its toast with it; a finished review replaces it.
		open.push({ id: 'pr-10', title: 'Gone', pr: 'acme/app#10', payload: null });
		open.push({ id: 'pr-11', title: 'Reviewed', pr: 'acme/app#11', payload: null });
		await checkReviewRequests();
		expect(await ids()).toEqual(['r2', 'request:pr-10', 'request:pr-11']);
		open.splice(
			open.findIndex((r) => r.id === 'pr-10'),
			1
		);
		await checkReviewRequests();
		reviewEnded('u1', ended('r4', 'pr-11'));
		expect(await ids()).toEqual(['r2', 'r4']);

		// Re-requested after it left the open list: news again.
		open.splice(
			open.findIndex((r) => r.id === 'pr-9'),
			1
		);
		await checkReviewRequests();
		open.push({ id: 'pr-9', title: 'Add search', pr: 'acme/app#9', payload: null });
		await checkReviewRequests();
		expect(await ids()).toEqual(['r2', 'r4', 'request:pr-9']);
	});
});
