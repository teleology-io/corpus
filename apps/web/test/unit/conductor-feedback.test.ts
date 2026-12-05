import { describe, expect, it } from 'vitest';
import type { PullComment } from '@corpus/core/integrations';
import { prFeedback } from '../../src/lib/server/conductor-feedback';

const since = '2026-12-04T10:00:00.000Z';
const c = (body: string, extra: Partial<PullComment> = {}): PullComment => ({
	author: 'alice',
	body,
	kind: 'line',
	at: '2026-12-04T11:00:00Z',
	...extra
});
const kept = (comments: PullComment[]) =>
	prFeedback(comments, { author: 'me', since }).keep.map((x) => x.body);

describe('prFeedback', () => {
	it('keeps real feedback and change requests', () => {
		expect(
			kept([
				c('Please extract this into the existing retry helper.'),
				c('', { kind: 'review', state: 'CHANGES_REQUESTED' })
			])
		).toEqual(['Please extract this into the existing retry helper.', '']);
	});

	it('drops LGTMs, approvals and nits', () => {
		expect(
			kept([
				c('LGTM'),
				c('Looks good to me!'),
				c('👍'),
				c('nit: rename to fooCount'),
				c('Nitpick - trailing comma'),
				c('Minor: could be a const'),
				c('Ship it', { kind: 'review', state: 'APPROVED' }),
				c('Nice cleanup', { kind: 'review', state: 'APPROVED' })
			])
		).toEqual([]);
	});

	it('keeps a nit or approval that points at real harm', () => {
		expect(
			kept([
				c('nit: this breaks when the list is empty'),
				c('LGTM but this leaks the token into logs', { kind: 'review', state: 'APPROVED' })
			])
		).toHaveLength(2);
	});

	it('skips old comments, the PR author and conversation bots', () => {
		expect(
			kept([
				c('Old feedback', { at: '2026-12-04T09:00:00Z' }),
				c('Same second as the baseline', { at: '2026-12-04T10:00:00Z' }),
				c('My own note', { author: 'me' }),
				c('Preview deployed', { kind: 'issue', author: 'vercel[bot]' })
			])
		).toEqual([]);
	});

	it('moves past everything it saw, ignored comments included', () => {
		const { latest } = prFeedback([c('LGTM', { at: '2026-12-04T12:30:00Z' })], {
			author: 'me',
			since
		});
		expect(latest).toBe('2026-12-04T12:30:00.000Z');
	});
});
