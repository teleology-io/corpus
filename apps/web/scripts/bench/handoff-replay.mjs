// Tier 1 benchmark: how much a fresh session's handoff keeps, replayed offline from saved threads.
//
//   node scripts/bench/handoff-replay.mjs [--state <state.db>] [--threads 4] [--cuts 2] [--min 36]
//                                         [--every 30] [--model haiku] [--dry]
//
// For each of the longest threads, at a few cut points, it rebuilds the summary the way Workbench does
// (summaryPrompt over summaryInput, folded every --every messages and at each cut) and the transcript a
// fresh session gets (freshHistory + promptTranscript). It compares that handoff with the no-summary
// handoff before the fill change (summary + messages after it, minimum 6, cut at 24k characters
// mid-message: "before") and with the no-summary fallback (the last 30 messages: "recent") on:
//   - size, in rough tokens;
//   - a deterministic checklist: file paths, commit hashes and `code` names mentioned in 2+ messages
//     before the cut, and how many of them each handoff still contains;
//   - a quiz: Haiku writes questions with answers from the full thread so far, answers them from each
//     handoff alone, and a blind grader scores both (0 wrong or missing, 1 partial, 2 right).
// --dry skips every model call (checklist and sizes only). Results go to .wrx/bench/handoff-<time>/.
import fs from 'node:fs';
import path from 'node:path';
import {
	freshHistory,
	promptTranscript,
	summaryInput,
	summaryPrompt
} from '../../src/lib/server/wrx/core.js';
import { BENCH, arg, claudeOnce, loadChats, parseJson, pool, stamp, tokens, usd } from './lib.mjs';

const THREADS = Number(arg('threads', 4));
const CUTS = Number(arg('cuts', 2));
const MIN = Number(arg('min', 36));
const EVERY = Number(arg('every', 30));
const MODEL = String(arg('model', 'haiku'));
const DRY = !!arg('dry');
const QUIZ_INPUT_CHARS = 150000;
const QUESTIONS = 6;

const failures = [];
let spent = 0;
let calls = 0;
async function ask(prompt) {
	const r = await claudeOnce(prompt, { model: MODEL });
	spent += r.costUsd;
	calls++;
	return r.text;
}

const usable = (c) => c.messages.filter((m) => m.text && m.status !== 'running');
const picked = loadChats()
	.filter((c) => usable(c).length >= MIN)
	.sort((a, b) => b.messages.length - a.messages.length)
	.slice(0, THREADS);
if (!picked.length) throw new Error(`No thread has ${MIN}+ messages with text`);

// Cut points: evenly spaced through the thread, none before MIN.
function cutsFor(chat) {
	const n = chat.messages.length;
	const out = new Set();
	for (let i = 1; i <= CUTS; i++) out.add(Math.max(MIN, Math.round((n * i) / CUTS)));
	return [...out].filter((c) => c <= n).sort((a, b) => a - b);
}

// What a handoff should still carry: specific names mentioned in two or more messages before the cut.
function checklist(messages) {
	const seen = new Map();
	const patterns = [
		/(?:[\w.-]+\/)+[\w.-]+\.[a-z]{1,5}\b/g, // file paths
		/`([^`\n]{3,60})`/g, // code names
		/\b[0-9a-f]{7,10}\b/g // commit hashes
	];
	for (const m of messages) {
		const found = new Set();
		for (const re of patterns)
			for (const hit of m.text.matchAll(re)) {
				const item = (hit[1] ?? hit[0]).trim();
				if (/^[0-9a-f]{7,10}$/.test(item) && !/[a-f]/.test(item)) continue; // a plain number
				found.add(item);
			}
		for (const item of found) seen.set(item, (seen.get(item) || 0) + 1);
	}
	return [...seen].filter(([, n]) => n >= 2).map(([item]) => item);
}
const kept = (items, text) => items.filter((i) => text.includes(i)).length;

const nameOf = (chat) => (m) =>
	m.role === 'user'
		? '@you'
		: m.role === 'system'
			? 'Workbench'
			: `@${chat.members.find((x) => x.id === m.memberId)?.handle || 'former-agent'}`;

function fullTranscript(chat, messages) {
	const name = nameOf(chat);
	return messages
		.filter((m) => m.text)
		.map((m) => `[${name(m)}] ${m.text}`)
		.join('\n\n')
		.slice(-QUIZ_INPUT_CHARS);
}

function handoffWithSummary(chat) {
	const history = freshHistory(chat).filter((m) => m.text || m.role !== 'agent');
	return [
		chat.summary
			? `Summary of the thread so far (older messages are not shown; ask @you if a detail you need is missing):\n${chat.summary}`
			: '',
		`${chat.summary ? 'Latest thread messages' : 'Recent thread messages'}:\n${promptTranscript(chat, history)}`
	]
		.filter(Boolean)
		.join('\n\n');
}
// The handoff as it was before freshHistory filled to the transcript budget, for comparison.
function handoffBefore(chat) {
	const n = chat.messages.length;
	const start = chat.summary
		? Math.max(0, Math.min(chat.summaryUpTo || 0, n - 6), n - 30)
		: Math.max(0, n - 30);
	const history = chat.messages
		.slice(start)
		.filter((m) => m.status !== 'running' && (m.text || m.role !== 'agent'));
	const name = (m) =>
		m.role === 'user'
			? 'You (@you, the human)'
			: m.role === 'system'
				? 'Workbench'
				: ((x) => (x ? `${x.name} (@${x.handle})` : 'Former agent'))(
						chat.members.find((x) => x.id === m.memberId)
					);
	const transcript = history
		.map((m) => `[${name(m)}] ${m.text}`)
		.join('\n\n')
		.slice(-24000);
	return [
		chat.summary
			? `Summary of the thread so far (older messages are not shown; ask @you if a detail you need is missing):\n${chat.summary}`
			: '',
		`${chat.summary ? 'Latest thread messages' : 'Recent thread messages'}:\n${transcript}`
	]
		.filter(Boolean)
		.join('\n\n');
}
function handoffWithout(chat) {
	const bare = { ...chat, summary: null, summaryUpTo: 0 };
	const history = freshHistory(bare).filter((m) => m.text || m.role !== 'agent');
	return `Recent thread messages:\n${promptTranscript(bare, history)}`;
}

const quizPrompt = (thread) =>
	[
		'Below is a team chat where a human (@you) works with AI agents on a software project. An agent is about to take over the work in a fresh session. Write the questions that agent must be able to answer to continue correctly, with the answers from the chat.',
		`Write exactly ${QUESTIONS}: the current task and its next step; one decision and its reason; one constraint or preference the human stated; one outstanding item and who owns it; and two specific details (a file, command, number or name) the next step depends on. Use only facts stated in the chat; prefer recent ones that are still current.`,
		'Reply with JSON only: [{"q": "...", "a": "..."}]',
		`Chat:\n${thread}`
	].join('\n\n');
const answerPrompt = (handoff, questions) =>
	[
		'You are an agent taking over a software task. All you know about the work so far is the handoff below. Answer each question from it alone. If the handoff does not say, answer "unknown"; do not guess.',
		`Handoff:\n${handoff}`,
		`Questions:\n${questions.map((x, i) => `${i + 1}. ${x.q}`).join('\n')}`,
		'Reply with JSON only: ["answer 1", "answer 2", ...]'
	].join('\n\n');
const LABELS = ['X', 'Y', 'Z'];
const gradePrompt = (questions, sets) =>
	[
		`Grade ${sets.length} sets of answers (${LABELS.slice(0, sets.length).join(', ')}) against the reference answers. Score each answer 2 if it matches the reference in substance, 1 if partly right or vague, 0 if wrong, missing or "unknown". Judge substance, not wording.`,
		questions
			.map(
				(q, i) =>
					`Q${i + 1}: ${q.q}\nReference: ${q.a}\n${sets.map((s, j) => `${LABELS[j]}: ${s[i] ?? ''}`).join('\n')}`
			)
			.join('\n\n'),
		`Reply with JSON only: {${LABELS.slice(0, sets.length)
			.map((l) => `"${l}": [scores]`)
			.join(', ')}}`
	].join('\n\n');

async function fold(chat) {
	const { upTo, transcript } = summaryInput(chat);
	if (!transcript) return;
	const text = await ask(summaryPrompt(chat.summary, transcript));
	if (text.trim()) {
		chat.summary = text.trim().slice(0, 12000);
		chat.summaryUpTo = upTo;
	}
}

async function replay(source) {
	const chat = {
		title: source.title,
		members: source.members,
		messages: [],
		summary: null,
		summaryUpTo: 0
	};
	const results = [];
	let at = 0;
	for (const cut of cutsFor(source)) {
		// Summaries as Workbench refreshes them: on fresh starts, about every EVERY messages.
		if (!DRY)
			for (let next = at + EVERY; next < cut; next += EVERY) {
				chat.messages = source.messages.slice(0, next);
				await fold(chat);
			}
		chat.messages = source.messages.slice(0, cut);
		if (!DRY) await fold(chat);
		at = cut;
		const before = usable(chat);
		const items = checklist(before);
		const withSummary = handoffWithSummary(chat);
		const before_ = handoffBefore(chat);
		const without = handoffWithout(chat);
		const result = {
			thread: source.title,
			cut,
			messages: source.messages.length,
			full: { tokens: tokens(fullTranscript(chat, before)) },
			summary: { tokens: tokens(withSummary), kept: kept(items, withSummary) },
			before: { tokens: tokens(before_), kept: kept(items, before_) },
			recent: { tokens: tokens(without), kept: kept(items, without) },
			checklist: items.length,
			missing: items.filter((i) => !withSummary.includes(i)).slice(0, 15)
		};
		if (!DRY) {
			try {
				const questions = parseJson(await ask(quizPrompt(fullTranscript(chat, before)))).slice(
					0,
					QUESTIONS
				);
				const variants = ['summary', 'before', 'recent'];
				const texts = { summary: withSummary, before: before_, recent: without };
				const answers = await Promise.all(
					variants.map((v) => ask(answerPrompt(texts[v], questions)).then(parseJson))
				);
				// Blind: the grader sees the answer sets under shuffled labels.
				const order = variants.map((_, i) => i).sort(() => Math.random() - 0.5);
				const g = parseJson(
					await ask(
						gradePrompt(
							questions,
							order.map((i) => answers[i])
						)
					)
				);
				const scores = {};
				order.forEach((i, j) => (scores[variants[i]] = g[LABELS[j]] || []));
				const total = (s) => s.reduce((t, v) => t + Number(v || 0), 0);
				result.quiz = {
					max: questions.length * 2,
					...Object.fromEntries(variants.map((v) => [v, total(scores[v])])),
					questions: questions.map((q, i) => ({
						...q,
						...Object.fromEntries(
							variants.map((v, k) => [v, { answer: answers[k][i], score: scores[v][i] }])
						)
					}))
				};
			} catch (e) {
				result.quizError = e.message;
			}
			result.summaryText = chat.summary;
		}
		results.push(result);
		console.error(
			`  ${source.title} @${cut}: checklist ${result.summary.kept}/${result.checklist} vs before ${result.before.kept} vs recent ${result.recent.kept}${result.quiz ? `, quiz ${result.quiz.summary}/${result.quiz.max} vs ${result.quiz.before} vs ${result.quiz.recent}` : ''}`
		);
	}
	return results;
}

console.error(
	`Replaying ${picked.length} threads${DRY ? ' (dry: no model calls)' : ` with ${MODEL}`}…`
);
// A failed thread (a usage limit, say) is reported and skipped, so the cuts that finished still count.
const cases = (
	await pool(picked, 3, (chat) =>
		replay(chat).catch((e) => {
			console.error(`  ${chat.title}: stopped, ${e.message.split('\n')[0].slice(0, 200)}`);
			failures.push(chat.title);
			return [];
		})
	)
).flat();

const sum = (f) => cases.reduce((s, c) => s + (f(c) || 0), 0);
const quizzed = cases.filter((c) => c.quiz);
const lines = [];
const p = (s = '') => lines.push(s);
p(`# Handoff replay`);
p(
	`${new Date().toISOString()} · ${picked.length} threads, ${cases.length} cuts · model ${DRY ? 'none (dry)' : MODEL} · ${calls} calls, ${usd(spent)}`
);
p();
p(
	`"Summary" is what a fresh Workbench session gets now (summary + messages after it, filled with older ones to ~6k tokens). "Before" is the same summary with the old window (messages after it, minimum 6). "Recent" is the fallback without a summary (last 30 messages). "Full" is the whole thread up to the cut.`
);
p();
p(
	`| Thread | Cut | Full ≈tok | Summary ≈tok | Before ≈tok | Recent ≈tok | Checklist: summary | before | recent | Quiz: summary | before | recent |`
);
p(`|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
for (const c of cases)
	p(
		`| ${c.thread} | ${c.cut}/${c.messages} | ${c.full.tokens} | ${c.summary.tokens} | ${c.before.tokens} | ${c.recent.tokens} | ${c.summary.kept}/${c.checklist} | ${c.before.kept}/${c.checklist} | ${c.recent.kept}/${c.checklist} | ${c.quiz ? `${c.quiz.summary}/${c.quiz.max}` : c.quizError ? 'error' : '–'} | ${c.quiz ? `${c.quiz.before}/${c.quiz.max}` : '–'} | ${c.quiz ? `${c.quiz.recent}/${c.quiz.max}` : '–'} |`
	);
p();
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '–');
p(`## Totals`);
const VARIANTS = ['summary', 'before', 'recent'];
const each = (f) => VARIANTS.map((v) => `${v} ${f(v)}`).join(', ');
p(
	`- Checklist kept: ${each((v) =>
		pct(
			sum((c) => c[v].kept),
			sum((c) => c.checklist)
		)
	)}.`
);
if (quizzed.length)
	p(
		`- Quiz score: ${each((v) =>
			pct(
				sum((c) => c.quiz?.[v]),
				sum((c) => c.quiz?.max)
			)
		)} (${quizzed.length} cuts, ${sum((c) => c.quiz?.max) / 2} questions).`
	);
p(
	`- Handoff size vs full thread: ${each((v) =>
		pct(
			sum((c) => c[v].tokens),
			sum((c) => c.full.tokens)
		)
	)}.`
);
p();
p(`## Checklist items the summary handoff lost (first 15 per cut)`);
for (const c of cases)
	p(
		`- ${c.thread} @${c.cut}: ${c.missing.length ? c.missing.map((m) => `\`${m.replace(/`/g, '')}\``).join(', ') : 'none'}`
	);
p();
if (failures.length)
	p(
		`Incomplete: ${failures.join(', ')} stopped early (see the log). Totals cover the cuts that finished.\n`
	);
p(
	`Small sample, one grader model: read this as a direction, not a verdict. Per-question answers and each summary are in cases.json.`
);

const out = lines.join('\n');
console.log(out);
const dir = path.join(BENCH, `handoff-${stamp()}${DRY ? '-dry' : ''}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'report.md'), `${out}\n`);
fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(cases, null, 2));
console.error(`\nSaved ${path.relative(process.cwd(), dir)}/`);
