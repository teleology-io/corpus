// Tier 0 benchmark: what real Workbench runs spent, from saved state alone. No model calls.
//
//   node scripts/bench/usage-report.mjs [--state <state.db>] [--json]
//
// Reports per thread and overall: each turn's own cost, token mix and cache-read share, session context
// size per turn (contextTokens, newer turns only, or a per-call average from usage for older ones),
// where sessions dropped back (rotation or compaction), and how often each rotation limit would fire.
import fs from 'node:fs';
import path from 'node:path';
import { turnCosts, ROTATE_CONTEXT_TOKENS } from '../../src/lib/server/wrx/core.js';
import { BENCH, arg, k, loadChats, quantile, stamp, stateFile, usd } from './lib.mjs';

const LIMITS = [80000, 100000, ROTATE_CONTEXT_TOKENS, 150000, 180000];
const file = stateFile();
const chats = loadChats(file);

const turns = []; // one row per agent turn that reported a result
const threads = [];
for (const chat of chats) {
	const costs = turnCosts(chat);
	const members = new Map(chat.members.map((m) => [m.id, m]));
	const rows = [];
	for (const m of chat.messages) {
		if (m.role !== 'agent') continue;
		const member = members.get(m.memberId);
		const u = m.usage;
		const sent = u ? u.input + u.cacheRead + u.cacheWrite : null;
		const row = {
			chat: chat.title,
			member: member?.handle || 'former',
			provider: member?.provider || '?',
			at: m.at,
			cost: costs.get(m.id) ?? null,
			calls: m.numTurns ?? null,
			input: u?.input ?? null,
			cacheRead: u?.cacheRead ?? null,
			cacheWrite: u?.cacheWrite ?? null,
			output: u?.output ?? null,
			sent,
			// The session's context at the turn's last model call; older turns only have usage, whose
			// per-call average understates the end of the turn.
			context: m.contextTokens ?? null,
			contextAvg: sent != null && m.numTurns ? Math.round(sent / m.numTurns) : null,
			durationMs: m.durationMs ?? null
		};
		rows.push(row);
		turns.push(row);
	}
	const shown = chat.members.reduce((s, m) => s + (m.costUsd || 0), 0);
	const real = rows.reduce((s, r) => s + (r.cost || 0), 0);
	threads.push({
		title: chat.title,
		messages: chat.messages.length,
		agentTurns: rows.length,
		withUsage: rows.filter((r) => r.sent != null).length,
		costShown: shown,
		cost: real,
		summaryUpTo: chat.summaryUpTo ?? null,
		rows
	});
}

// A drop of a third or more between a member's consecutive measured turns: a rotation or compaction.
function drops(rows) {
	const out = [];
	const last = new Map();
	for (const r of rows) {
		const size = r.context ?? r.contextAvg;
		if (size == null) continue;
		const prev = last.get(r.member);
		if (prev && size < prev.size * 0.67)
			out.push({ member: r.member, from: prev.size, to: size, at: r.at });
		last.set(r.member, { size });
	}
	return out;
}

const measured = turns.filter((r) => r.sent != null);
const sum = (rs, key) => rs.reduce((s, r) => s + (r[key] || 0), 0);
const sent = sum(measured, 'sent');
const sizes = measured.map((r) => r.context ?? r.contextAvg);
const report = {
	state: file,
	generatedAt: new Date().toISOString(),
	agentTurns: turns.length,
	measuredTurns: measured.length,
	withContextTokens: turns.filter((r) => r.context != null).length,
	cost: sum(turns, 'cost'),
	costShown: threads.reduce((s, t) => s + t.costShown, 0),
	tokens: {
		input: sum(measured, 'input'),
		cacheRead: sum(measured, 'cacheRead'),
		cacheWrite: sum(measured, 'cacheWrite'),
		output: sum(measured, 'output'),
		cacheReadShare: sent ? sum(measured, 'cacheRead') / sent : null
	},
	perTurn: {
		costP50: quantile(
			turns.filter((r) => r.cost != null).map((r) => r.cost),
			0.5
		),
		costP90: quantile(
			turns.filter((r) => r.cost != null).map((r) => r.cost),
			0.9
		),
		callsP50: quantile(
			measured.map((r) => r.calls || 0),
			0.5
		),
		sentP50: quantile(
			measured.map((r) => r.sent),
			0.5
		),
		outputP50: quantile(
			measured.map((r) => r.output),
			0.5
		)
	},
	context: {
		p50: quantile(sizes, 0.5),
		p90: quantile(sizes, 0.9),
		max: sizes.length ? Math.max(...sizes) : null,
		overLimit: Object.fromEntries(LIMITS.map((l) => [l, sizes.filter((s) => s >= l).length]))
	},
	drops: threads.flatMap((t) => drops(t.rows).map((d) => ({ thread: t.title, ...d }))),
	threads: threads.map(({ rows, ...t }) => t)
};

if (arg('json')) {
	console.log(JSON.stringify(report, null, 2));
	process.exit(0);
}

const lines = [];
const p = (s = '') => lines.push(s);
p(`# Workbench usage report`);
p(`State: \`${path.relative(process.cwd(), file)}\` · ${report.generatedAt}`);
p();
p(`## Overall`);
p(
	`- Agent turns: ${report.agentTurns}. With token usage: ${report.measuredTurns}. With contextTokens: ${report.withContextTokens}.`
);
p(
	`- Cost (API list price, each turn's own): **${usd(report.cost)}**. Thread headers showed ${usd(report.costShown)} (running totals summed before the fix).`
);
p(
	`- Tokens sent (measured turns): ${k(sent)}: input ${k(report.tokens.input)}, cache read ${k(report.tokens.cacheRead)}, cache write ${k(report.tokens.cacheWrite)}. Output ${k(report.tokens.output)}.`
);
p(
	`- Cache-read share of tokens sent: ${report.tokens.cacheReadShare == null ? '–' : `${(report.tokens.cacheReadShare * 100).toFixed(1)}%`}.`
);
p(
	`- Per turn (median): ${usd(report.perTurn.costP50)} (p90 ${usd(report.perTurn.costP90)}), ${report.perTurn.callsP50 ?? '–'} model calls, ${k(report.perTurn.sentP50)} tokens sent, ${k(report.perTurn.outputP50)} output.`
);
p();
p(`## Session context size`);
p(
	`Per turn: contextTokens where recorded, otherwise tokens sent ÷ model calls (a per-call average, lower than the turn's end).`
);
p(
	`- Median ${k(report.context.p50)}, p90 ${k(report.context.p90)}, max ${k(report.context.max)} (${sizes.length} turns).`
);
p(
	`- Turns at or over each limit: ${LIMITS.map((l) => `${k(l)}: ${report.context.overLimit[l]}`).join(' · ')}. (Current rotation limit: ${k(ROTATE_CONTEXT_TOKENS)}.)`
);
p(
	`- Drops of a third or more (rotation or compaction): ${report.drops.length ? report.drops.map((d) => `${d.thread} @${d.member} ${k(d.from)}→${k(d.to)}`).join('; ') : 'none'}.`
);
p();
p(`## Threads`);
p(`| Thread | Msgs | Agent turns | With usage | Cost | Header showed | Summary up to |`);
p(`|---|---:|---:|---:|---:|---:|---:|`);
for (const t of [...report.threads].sort((a, b) => b.messages - a.messages))
	p(
		`| ${t.title} | ${t.messages} | ${t.agentTurns} | ${t.withUsage} | ${usd(t.cost)} | ${usd(t.costShown)} | ${t.summaryUpTo ?? '–'} |`
	);
p();
p(
	`Codex turns report no token usage, so only Claude turns are measured. Costs are API list prices; on a subscription they show relative spend, not a bill.`
);

const out = lines.join('\n');
console.log(out);
fs.mkdirSync(BENCH, { recursive: true });
const saved = path.join(BENCH, `usage-${stamp()}.md`);
fs.writeFileSync(saved, `${out}\n`);
fs.writeFileSync(saved.replace(/\.md$/, '.json'), JSON.stringify(report, null, 2));
console.error(`\nSaved ${path.relative(process.cwd(), saved)} (+ .json)`);
