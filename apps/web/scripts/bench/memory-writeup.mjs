// Write-up of a memory benchmark run (made by .wrx/bench/run.mjs: 5 tasks, project memory on vs off).
//
//   node scripts/bench/memory-writeup.mjs [--dir <bench run dir>] [--grade] [--model sonnet]
//
// Without --grade it makes no model calls: per-run metrics, on vs off per task, and whether each answer
// or diff mentions the seeded facts that bear on its task. --grade adds a blind comparison: for each
// task a grader sees both runs' final reply and diff, with memory mentions redacted and the order
// shuffled, and scores each. The grader sees no code, so it judges the answers, not whether they run.
// Writes report.md, grades.json and redacted/ (the pairs the grader saw) into the run directory.
import fs from 'node:fs';
import path from 'node:path';
import { BENCH, arg, claudeOnce, k, parseJson, pool, usd } from './lib.mjs';

const dir =
	typeof arg('dir') === 'string'
		? path.resolve(arg('dir'))
		: path.join(
				BENCH,
				fs
					.readdirSync(BENCH)
					.filter((d) => /^\d{4}-\d\d-\d\dT/.test(d))
					.filter((d) =>
						fs.readdirSync(path.join(BENCH, d)).some((f) => /^\d+-t\d-(on|off)\.json$/.test(f))
					)
					.sort()
					.at(-1)
			);
const GRADE = !!arg('grade');
const MODEL = String(arg('model', 'sonnet'));

const runs = fs
	.readdirSync(dir)
	.filter((f) => /^\d+-t\d-(on|off)\.json$/.test(f))
	.sort()
	.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
if (!runs.length) throw new Error(`No run files in ${dir}`);

// The seeded facts that bear on each task, and a pattern for an answer that applied them.
const RELEVANT = {
	t1: [[5, /SCHEMA_VERSION/]],
	t2: [],
	t3: [
		[2, /\.workbench\.json/],
		[4, /(per[- ]worktree|each worktree|own (index )?(database|db))/i]
	],
	t4: [[5, /SCHEMA_VERSION/]],
	t5: [
		[
			4,
			/(per[- ]worktree|each worktree|own (index )?(database|db)|separate (index )?(database|db))/i
		]
	]
};

const finalReply = (r) => r.chat.messages.filter((m) => m.role === 'agent').at(-1)?.text || '';
const diffText = (r) => (typeof r.diff === 'object' && r.diff ? r.diff.diff || '' : '');
const redact = (s) =>
	s
		.replace(/project[- ]memory/gi, '[redacted]')
		.replace(/\b(recall|remember|forget)\b(\(\))?/gi, '[redacted]')
		.replace(/(?:fact )?#[1-9]\d*\b/g, '[redacted]');

const tasks = [...new Set(runs.map((r) => r.task))].sort();
const byTask = Object.fromEntries(
	tasks.map((t) => [
		t,
		{
			on: runs.find((r) => r.task === t && r.memory),
			off: runs.find((r) => r.task === t && !r.memory)
		}
	])
);

let spent = 0;
const grades = {};
if (GRADE) {
	fs.mkdirSync(path.join(dir, 'redacted'), { recursive: true });
	await pool(tasks, 3, async (t) => {
		const { on, off } = byTask[t];
		if (!on || !off) return;
		const flip = Math.random() < 0.5;
		const [a, b] = flip ? [off, on] : [on, off];
		const show = (r) =>
			`Final reply:\n${redact(finalReply(r))}\n\nDiff:\n${redact(diffText(r)).slice(0, 20000) || '(no file changes)'}`;
		const prompt = [
			'Two AI coding agents were given the same task in the same repository (a SvelteKit app; its "repo index" parses source files into a SQLite database, and agents query it). Compare their results. You cannot see the code, so judge correctness from how specific, consistent and well-evidenced each answer is, whether it respects the task (for example "do not edit files"), and whether it would work as described.',
			`Task:\n${on.prompt}`,
			`Result A:\n${show(a)}`,
			`Result B:\n${show(b)}`,
			'Score each from 1 to 10 for how well it completes the task, and name the better one (or "tie"). Reply with JSON only: {"A": score, "B": score, "better": "A" | "B" | "tie", "why": "one or two sentences"}'
		].join('\n\n');
		fs.writeFileSync(path.join(dir, 'redacted', `${t}.md`), prompt);
		const r = await claudeOnce(prompt, { model: MODEL });
		spent += r.costUsd;
		const g = parseJson(r.text);
		const unflip = (x) => (x === 'tie' ? 'tie' : (x === 'A') !== flip ? 'on' : 'off');
		grades[t] = {
			on: flip ? g.B : g.A,
			off: flip ? g.A : g.B,
			better: unflip(g.better),
			why: g.why,
			shownFirst: flip ? 'off' : 'on'
		};
	});
	fs.writeFileSync(path.join(dir, 'grades.json'), JSON.stringify(grades, null, 2));
}

const lines = [];
const p = (s = '') => lines.push(s);
const tok = (r) => r.metrics.tokens || {};
const sent = (r) => (tok(r).input || 0) + (tok(r).cacheRead || 0) + (tok(r).cacheWrite || 0);
p(`# Memory benchmark: ${path.basename(dir)}`);
p();
p(
	`${runs.length} runs: ${tasks.length} tasks, each once with project memory on and once off, in random order, each in a fresh worktree and thread. Same model and prompt in both arms; "on" also gets the seeded facts in its first prompt and the memory tools.`
);
p();
p(`## Per run`);
p(
	`| Run | Task | Memory | Status | Wall | Cost | Turns | Tool calls | Sent tokens | Output | Diff lines |`
);
p(`|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|`);
for (const r of runs)
	p(
		`| ${r.label} | ${r.task} (${r.mode}) | ${r.memory ? 'on' : 'off'} | ${r.timedOut ? 'timed out' : r.metrics.status} | ${Math.round(r.wallMs / 1000)}s | ${usd(r.metrics.costUsd)} | ${r.metrics.numTurns} | ${r.metrics.toolCalls} | ${k(sent(r))} | ${k(tok(r).output)} | ${diffText(r).split('\n').length - (diffText(r) ? 0 : 1)} |`
	);
p();
p(`## On vs off per task`);
p(
	`| Task | Cost on / off | Wall on / off | Tool calls on / off | Applied relevant facts on / off${GRADE ? ' | Blind grade on / off | Better' : ''} |`
);
p(`|---|---:|---:|---:|---:${GRADE ? '|---:|---' : ''}|`);
const totals = { on: { cost: 0, wall: 0, tools: 0 }, off: { cost: 0, wall: 0, tools: 0 } };
for (const t of tasks) {
	const { on, off } = byTask[t];
	if (!on || !off) continue;
	for (const [arm, r] of [
		['on', on],
		['off', off]
	]) {
		totals[arm].cost += r.metrics.costUsd || 0;
		totals[arm].wall += r.wallMs || 0;
		totals[arm].tools += r.metrics.toolCalls || 0;
	}
	const applied = (r) => {
		const text = finalReply(r) + diffText(r);
		const rel = RELEVANT[t] || [];
		return rel.length ? `${rel.filter(([, re]) => re.test(text)).length}/${rel.length}` : '–';
	};
	const g = grades[t];
	p(
		`| ${t} | ${usd(on.metrics.costUsd)} / ${usd(off.metrics.costUsd)} | ${Math.round(on.wallMs / 1000)}s / ${Math.round(off.wallMs / 1000)}s | ${on.metrics.toolCalls} / ${off.metrics.toolCalls} | ${applied(on)} / ${applied(off)}${GRADE ? ` | ${g ? `${g.on} / ${g.off} | ${g.better}` : '– | –'}` : ''} |`
	);
}
p();
p(
	`Totals: on ${usd(totals.on.cost)}, ${Math.round(totals.on.wall / 1000)}s, ${totals.on.tools} tool calls · off ${usd(totals.off.cost)}, ${Math.round(totals.off.wall / 1000)}s, ${totals.off.tools} tool calls.`
);
if (GRADE) {
	p();
	p(`## Grader notes (${MODEL}, blind, ${usd(spent)})`);
	for (const t of tasks)
		if (grades[t]) p(`- **${t}** (better: ${grades[t].better}): ${grades[t].why}`);
}
p();
p(`## Caveats`);
p(
	`- One run per task and arm: differences within a task can be run-to-run noise. Read the totals as a direction.`
);
p(
	`- "Applied relevant facts" is a text match for the seeded facts that bear on the task (t1, t4: bump SCHEMA_VERSION; t3: no .workbench.json, per-worktree index; t5: per-worktree index). An "off" run can find the same fact in the code.`
);
if (GRADE) p(`- The grader sees answers and diffs, not the code, and did not run tests.`);

const out = lines.join('\n');
fs.writeFileSync(path.join(dir, 'report.md'), `${out}\n`);
console.log(out);
console.error(`\nSaved ${path.relative(process.cwd(), path.join(dir, 'report.md'))}`);
