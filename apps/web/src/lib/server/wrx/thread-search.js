/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Search over a thread's own messages, for agents that need a detail the summary dropped. Plain
// in-memory scoring: a thread holds at most a few thousand messages, all already loaded.

const EXCERPT = 600;
const READ_CHARS = 20000;

/** Who wrote a message, as agents see it in their prompt. */
export function speaker(chat, m) {
	if (m.role === 'user') return '@you';
	if (m.role === 'system') return 'Workbench';
	const x = chat.members.find((y) => y.id === m.memberId);
	return x ? `@${x.handle}` : 'former agent';
}

const terms = (s) => [
	...new Set(
		String(s)
			.toLowerCase()
			.match(/[\p{L}\p{N}_./-]{2,}/gu) ?? []
	)
];
const done = (m) => m.text && m.status !== 'running';

/**
 * The messages that best match `query`, best first: each query term a message contains counts, rarer
 * terms more (a term in every message says little). Ties go to the newer message.
 */
export function searchThread(chat, query, { limit = 5 } = {}) {
	const want = terms(query);
	if (!want.length) return [];
	const messages = chat.messages.map((m, index) => ({ m, index })).filter((x) => done(x.m));
	const lower = messages.map((x) => x.m.text.toLowerCase());
	const weight = new Map(
		want.map((t) => {
			const df = lower.filter((s) => s.includes(t)).length;
			return [t, df ? Math.log(1 + messages.length / df) : 0];
		})
	);
	return messages
		.map((x, i) => {
			const hits = want.filter((t) => lower[i].includes(t));
			return { ...x, hits, score: hits.reduce((s, t) => s + weight.get(t), 0) };
		})
		.filter((x) => x.score > 0)
		.sort((a, b) => b.score - a.score || b.index - a.index)
		.slice(0, limit)
		.map(({ m, index, hits }) => ({
			index,
			from: speaker(chat, m),
			at: m.at || null,
			matched: hits,
			excerpt: excerpt(m.text, hits)
		}));
}

// The text around the first match of the rarest-looking (longest) matched term.
function excerpt(text, hits) {
	if (text.length <= EXCERPT) return text;
	const term = [...hits].sort((a, b) => b.length - a.length)[0];
	const at = Math.max(0, text.toLowerCase().indexOf(term));
	const start = Math.max(0, Math.min(at - EXCERPT / 3, text.length - EXCERPT));
	return `${start > 0 ? '…' : ''}${text.slice(start, start + EXCERPT)}${start + EXCERPT < text.length ? '…' : ''}`;
}

/** Whole messages from `index` on (as thread_search numbers them), up to `count` or READ_CHARS. */
export function readThread(chat, index, count = 1) {
	const out = [];
	let size = 0;
	for (let i = index; i < chat.messages.length && out.length < count; i++) {
		const m = chat.messages[i];
		if (!done(m)) continue;
		const text = m.text.slice(0, READ_CHARS - size);
		out.push({ index: i, from: speaker(chat, m), at: m.at || null, text });
		size += text.length;
		if (size >= READ_CHARS) break;
	}
	return { messages: out, total: chat.messages.length };
}
