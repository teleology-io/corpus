/* eslint-disable @typescript-eslint/ban-ts-comment, no-empty -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Automations: a scheduled check in a workspace (a shell command, or an AI question that can run commands), a
// condition on its result, and the actions to take when it holds (Then) or doesn't (Else). The
// scheduler lives in index.js; this runs one automation and keeps its run log on disk.
import fs from 'node:fs';
import path from 'node:path';
import { id, now } from './core.js';

// Each step's time limit, unless the automation sets its own (timeoutMinutes, up to MAX_TIMEOUT_MINUTES).
export const DEFAULT_TIMEOUT_MINUTES = { command: 2, ai: 5 };
export const MAX_TIMEOUT_MINUTES = 60;
const OUTPUT_CHARS = 32000;
// How much of the check's output goes into a prompt, notification or message through {output}.
const OUTPUT_IN_TEXT = 8000;
const KEPT_RUNS = 20;
// An automation can run another, which can run another: no deeper than this.
const MAX_DEPTH = 3;
// Failed runs in a row, from any trigger, that turn an automation off.
const PAUSE_AFTER = 3;
// What stopAutomation needs to stop each running automation, by id. On globalThis so a dev reload of
// this module can still stop runs the old copy started.
const stops = (globalThis.__wrxAutomationStops ??= new Map());

export const CONDITIONS = [
	'exit0',
	'failed',
	'contains',
	'matches',
	'empty',
	'notEmpty',
	'yes',
	'no'
];
export const ACTIONS = ['command', 'thread', 'message', 'automation', 'notify'];

// Each cron field as the set of values it allows: `*`, `5`, `1-5`, `*/15`, `0-30/10`, comma lists.
const CRON_FIELDS = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 7]
];
function cronParse(expr) {
	const parts = String(expr || '')
		.trim()
		.split(/\s+/);
	if (parts.length !== 5)
		throw new Error('A schedule needs 5 cron fields: minute hour day month weekday');
	return parts.map((part, i) => {
		const [min, max] = CRON_FIELDS[i];
		const allowed = new Set();
		for (const item of part.split(',')) {
			const m = item.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
			if (!m) throw new Error(`Can't read "${item}" in the schedule`);
			const from = m[1] === '*' ? min : Number(m[2]);
			const to = m[1] === '*' ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : from;
			const step = m[4] ? Number(m[4]) : 1;
			if (from < min || to > max || from > to || step < 1)
				throw new Error(`"${item}" is out of range in the schedule`);
			for (let v = from; v <= to; v += step) allowed.add(i === 4 && v === 7 ? 0 : v);
		}
		return { allowed, any: part === '*' };
	});
}
/** The first minute after `from` that the 5-field cron expression allows, in this machine's time. */
export function cronNext(expr, from = new Date()) {
	const [minute, hour, day, month, weekday] = cronParse(expr);
	const t = new Date(from);
	t.setSeconds(0, 0);
	t.setMinutes(t.getMinutes() + 1);
	const limit = from.getTime() + 366 * 24 * 3600000;
	while (t.getTime() <= limit) {
		if (!month.allowed.has(t.getMonth() + 1)) {
			t.setMonth(t.getMonth() + 1, 1);
			t.setHours(0, 0);
			continue;
		}
		// Like cron: with both day fields set, either one matching is enough.
		const dayOk =
			day.any || weekday.any
				? day.allowed.has(t.getDate()) && weekday.allowed.has(t.getDay())
				: day.allowed.has(t.getDate()) || weekday.allowed.has(t.getDay());
		if (!dayOk) {
			t.setDate(t.getDate() + 1);
			t.setHours(0, 0);
			continue;
		}
		if (!hour.allowed.has(t.getHours())) {
			t.setHours(t.getHours() + 1, 0);
			continue;
		}
		if (minute.allowed.has(t.getMinutes())) return t;
		t.setMinutes(t.getMinutes() + 1);
	}
	throw new Error('That schedule never runs');
}

export const automationLog = (directory, automationId) =>
	path.join(directory, 'automations', `${automationId}.json`);

export function readRuns(directory, automationId) {
	try {
		return JSON.parse(fs.readFileSync(automationLog(directory, automationId), 'utf8'));
	} catch {
		return [];
	}
}

/**
 * Runs a process to the end: stdout and stderr together (the last OUTPUT_CHARS), its exit code,
 * or an error when it couldn't start or ran past `timeout`.
 */
function exec(engine, bin, args, { cwd, env, timeout, input, stop }) {
	return new Promise((resolve) => {
		let output = '';
		let child;
		let settled = false;
		const done = (code, error = null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			stop.kill = null;
			resolve({ output: output.slice(-OUTPUT_CHARS), code, error });
		};
		const timer = setTimeout(() => {
			try {
				process.kill(-child.pid, 'SIGKILL');
			} catch {}
			done(null, `Timed out after ${Math.round(timeout / 1000)}s`);
		}, timeout);
		try {
			child = engine.spawn(bin, args, {
				cwd,
				env,
				detached: process.platform !== 'win32',
				stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
			});
		} catch (error) {
			return done(null, error.message);
		}
		stop.kill = () => {
			try {
				process.kill(-child.pid, 'SIGKILL');
			} catch {}
			done(null, 'Stopped');
		};
		const append = (chunk) => (output = (output + chunk).slice(-OUTPUT_CHARS * 2));
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', append);
		child.stderr.on('data', append);
		child.on('error', (error) => done(null, error.message));
		child.on('close', (code) => done(code));
		if (input !== undefined) {
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		}
	});
}

/**
 * Runs one automation now: its check, then the actions of whichever branch the condition picks.
 * Returns once every action has been started (threads keep going on their own). Never throws.
 * `trigger` says what started it: 'schedule', 'manual', or the automation that ran it.
 */
/**
 * Stops a running automation: kills the step it's on, skips the rest of its actions, and stops any
 * automation it chained to. Threads it already started keep going. False when it isn't running here.
 */
export function stopAutomation(automationId) {
	const stop = stops.get(automationId);
	if (!stop) return false;
	stop.stopped = true;
	stop.kill?.();
	for (let child = stop.child; child; child = child.child) {
		child.stopped = true;
		child.kill?.();
	}
	return true;
}

export async function runAutomation(h, a, trigger, depth = 0) {
	const { store, engine, directory } = h;
	if (a.running) return;
	const run = {
		id: id(),
		at: now(),
		trigger,
		status: 'running',
		branch: null,
		steps: [],
		threads: []
	};
	// Re-read on every save, so runs the human deletes while this one is going stay deleted.
	const save = () => {
		const runs = [run, ...readRuns(directory, a.id).filter((r) => r.id !== run.id)].slice(
			0,
			KEPT_RUNS
		);
		fs.mkdirSync(path.dirname(automationLog(directory, a.id)), { recursive: true, mode: 0o700 });
		fs.writeFileSync(automationLog(directory, a.id), JSON.stringify(runs), { mode: 0o600 });
	};
	const failures = [];
	const stop = { stopped: false, kill: null, child: null };
	stops.set(a.id, stop);
	a.running = true;
	save();
	engine.changed();
	try {
		const w = store.state.workspaces.find((x) => x.id === a.workspaceId);
		if (!w) throw new Error('Its workspace was removed');
		const environment = w.environmentId
			? store.state.environments.find((e) => e.id === w.environmentId)
			: null;
		const env = engine.workspaceEnv(w, environment);
		// A login shell, so PATH and credentials match the human's terminal.
		const shell = [process.env.SHELL || '/bin/sh', '-lc'];
		const timeout = (a.timeoutMinutes || DEFAULT_TIMEOUT_MINUTES[a.check.kind]) * 60000;
		let output = '';
		if (a.check.command) {
			const r = await exec(engine, shell[0], [shell[1], a.check.command], {
				cwd: w.path,
				env,
				timeout,
				stop
			});
			run.steps.push({ label: 'Check', command: a.check.command, ...r });
			if (stop.stopped) throw new Error('Stopped');
			if (r.error) throw new Error(`The check ${r.error.toLowerCase()}`);
			output = r.output;
		}
		let answer = null;
		if (a.check.kind === 'ai') {
			// The last finished answer, so this run can say what's new, still going, or fixed since.
			const last = readRuns(directory, a.id).find((r) => r.id !== run.id && r.status === 'ok');
			const previous = last?.steps.find((s) => s.label === 'Ask AI');
			const prompt = [
				`You are a check run by the Workbench automation "${a.name}" in ${w.path}.`,
				"Answer the question below. Run shell commands (you're in the human's login shell, with their CLIs and credentials) and read files to find out; don't edit files or change anything.",
				`Question: ${a.check.prompt}`,
				a.check.command
					? `Output of \`${a.check.command}\` (exit code ${run.steps[0].code}):\n\`\`\`\n${output.slice(-OUTPUT_IN_TEXT)}\n\`\`\``
					: '',
				previous?.output
					? `For context, the previous run (${last.at}) reported this. Where it helps, say what's new, still happening or resolved since then:\n\`\`\`\n${previous.output.slice(-OUTPUT_IN_TEXT)}\n\`\`\``
					: '',
				'Reply with a short reason, then end with a line that is exactly ANSWER: YES or ANSWER: NO.'
			]
				.filter(Boolean)
				.join('\n\n');
			const r = await exec(
				engine,
				'claude',
				// Plan mode can't run commands, which most checks need (e.g. gcx). Edits stay off.
				[
					'--print',
					'--permission-mode',
					'bypassPermissions',
					'--disallowedTools',
					'Edit,Write,NotebookEdit',
					'--output-format',
					'text'
				],
				{ cwd: w.path, env, timeout, input: prompt, stop }
			);
			run.steps.push({ label: 'Ask AI', ...r });
			if (stop.stopped) throw new Error('Stopped');
			if (r.error || r.code !== 0)
				throw new Error(`The AI check failed: ${r.error || `exited with code ${r.code}`}`);
			answer = r.output.match(/ANSWER:\s*(YES|NO)\W*$/i)?.[1]?.toLowerCase();
			if (!answer) throw new Error('The AI check ended without ANSWER: YES or ANSWER: NO');
			output = r.output.replace(/\s*ANSWER:\s*(YES|NO)\W*$/i, '').trim();
		}
		const code = run.steps[0]?.code;
		const { kind, value } = a.condition;
		const met = {
			exit0: code === 0,
			failed: code !== 0,
			contains: output.includes(value),
			matches: kind === 'matches' && new RegExp(value, 'm').test(output),
			empty: !output.trim(),
			notEmpty: !!output.trim(),
			yes: answer === 'yes',
			no: answer === 'no'
		}[kind];
		run.branch = met ? 'then' : 'else';
		const fill = (text) => String(text || '').replaceAll('{output}', output.slice(-OUTPUT_IN_TEXT));
		for (const action of met ? a.then : a.else) {
			if (stop.stopped) break;
			try {
				if (action.kind === 'command') {
					const r = await exec(engine, shell[0], [shell[1], action.command], {
						cwd: w.path,
						env: { ...env, CHECK_OUTPUT: output.slice(-OUTPUT_IN_TEXT) },
						timeout,
						stop
					});
					run.steps.push({ label: 'Command', command: action.command, ...r });
					if (r.error || r.code !== 0)
						failures.push(
							`Command ${r.error ? r.error.toLowerCase() : `exited with code ${r.code}`}`
						);
				} else if (action.kind === 'thread' && action.reuse) {
					// One thread for every run of this automation, so each run builds on the last.
					let chat = store.state.chats.find((c) => c.id === a.threadChatId);
					if (!chat) {
						chat = engine.chat({
							workspaceId: w.id,
							title: a.name,
							members: [{ provider: 'claude', mode: action.mode, name: 'Lead' }]
						});
						chat.automationId = a.id;
						chat.autoHandoff = true;
						a.threadChatId = chat.id;
					}
					engine.turn(
						chat.id,
						`New run of the automation “${a.name}” (${run.at}). Compare with earlier runs in this thread where it helps:\n\n${fill(action.prompt)}`
					);
					run.threads.push({ chatId: chat.id, workspaceId: w.id, title: chat.title });
					run.steps.push({ label: 'Messaged its thread', output: chat.title, code: 0 });
				} else if (action.kind === 'thread') {
					const chat = engine.chat({
						workspaceId: w.id,
						title: `${a.name} · ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`,
						members: [{ provider: 'claude', mode: action.mode, name: 'Lead' }]
					});
					chat.automationId = a.id;
					// Nobody is watching, so agents keep handing off instead of pausing for the human.
					chat.autoHandoff = true;
					engine.turn(chat.id, `Started by the automation “${a.name}”:\n\n${fill(action.prompt)}`);
					run.threads.push({ chatId: chat.id, workspaceId: w.id, title: chat.title });
					run.steps.push({ label: 'Started thread', output: chat.title, code: 0 });
				} else if (action.kind === 'message') {
					const chat = store.state.chats.find((c) => c.id === action.chatId);
					if (!chat) throw new Error('The thread to message was deleted');
					engine.turn(chat.id, `From the automation “${a.name}”:\n\n${fill(action.text)}`);
					run.threads.push({ chatId: chat.id, workspaceId: chat.workspaceId, title: chat.title });
					run.steps.push({ label: 'Messaged thread', output: chat.title, code: 0 });
				} else if (action.kind === 'automation') {
					const next = store.state.automations.find((x) => x.id === action.automationId);
					if (!next) throw new Error('The automation to run was deleted');
					if (depth >= MAX_DEPTH) throw new Error(`Automations can only chain ${MAX_DEPTH} deep`);
					if (next.running) throw new Error(`"${next.name}" was already running`);
					run.steps.push({ label: `Ran “${next.name}”`, output: '', code: 0 });
					// runAutomation registers its stop before its first await, so Stop here reaches it.
					const chained = runAutomation(h, next, a.name, depth + 1);
					stop.child = stops.get(next.id);
					await chained;
					stop.child = null;
				} else if (action.kind === 'notify') {
					const body = fill(action.text).trim() || output.trim() || 'The condition held.';
					store.state.automationInbox = [
						...(store.state.automationInbox || []),
						{
							id: id(),
							automationId: a.id,
							workspaceId: a.workspaceId,
							title: a.name,
							body: body.slice(0, 600),
							tone: 'info',
							at: now()
						}
					].slice(-20);
					run.steps.push({ label: 'Notified you', output: body, code: 0 });
				}
			} catch (error) {
				failures.push(error.message);
			}
		}
	} catch (error) {
		failures.push(error.message);
	}
	stops.delete(a.id);
	// Stopped by the human: not a failure, so no error toast, and later actions were skipped.
	run.status = stop.stopped ? 'stopped' : failures.length ? 'failed' : 'ok';
	run.error = stop.stopped ? null : failures.join('; ') || null;
	run.endedAt = now();
	a.running = false;
	a.last = { at: run.at, status: run.status, branch: run.branch };
	// Turn it off after PAUSE_AFTER failures in a row, so a broken login doesn't fail every run unseen.
	const paused =
		run.status === 'failed' &&
		a.enabled &&
		readRuns(directory, a.id)
			.filter((r) => r.id !== run.id)
			.slice(0, PAUSE_AFTER - 1)
			.filter((r) => r.status === 'failed').length ===
			PAUSE_AFTER - 1;
	if (paused) a.enabled = false;
	if (run.status === 'failed')
		store.state.automationInbox = [
			...(store.state.automationInbox || []),
			{
				id: id(),
				automationId: a.id,
				workspaceId: a.workspaceId,
				title: paused
					? `${a.name} failed ${PAUSE_AFTER} times and was turned off`
					: `${a.name} failed`,
				body: run.error.slice(0, 600),
				tone: 'error',
				at: now()
			}
		].slice(-20);
	try {
		save();
	} catch (error) {
		console.warn('[wrx] could not save an automation run:', error.message);
	}
	engine.changed();
}
