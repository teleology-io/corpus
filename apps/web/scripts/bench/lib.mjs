// Shared helpers for the offline harness benchmarks. They read Workbench state read-only and write
// their results under apps/web/.wrx/bench (git-ignored: transcripts are private).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const WRX = path.resolve(HERE, '../../.wrx');
export const BENCH = path.join(WRX, 'bench');

export function arg(name, fallback) {
	const i = process.argv.indexOf(`--${name}`);
	if (i === -1) return fallback;
	const next = process.argv[i + 1];
	return next === undefined || next.startsWith('--') ? true : next;
}

/** The newest Workbench state.db under .wrx, or the one given with --state. */
export function stateFile() {
	const given = arg('state');
	if (typeof given === 'string') return path.resolve(given);
	const found = fs
		.readdirSync(WRX, { withFileTypes: true })
		.filter((d) => d.isDirectory() && d.name !== 'bench')
		.map((d) => path.join(WRX, d.name, 'state.db'))
		.filter((f) => fs.existsSync(f))
		.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
	if (!found.length) throw new Error(`No state.db under ${WRX}; pass --state <path>`);
	return found[0];
}

/** Every chat with its messages, read-only (a running Workbench keeps writing; this is a snapshot). */
export function loadChats(file = stateFile()) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const chats = new Map();
		for (const r of db.prepare('SELECT id, json FROM chats ORDER BY position').all()) {
			const chat = JSON.parse(r.json);
			chat.messages = [];
			chats.set(r.id, chat);
		}
		for (const r of db
			.prepare('SELECT chat_id, json FROM messages ORDER BY chat_id, seq')
			.iterate())
			chats.get(r.chat_id)?.messages.push(JSON.parse(r.json));
		return [...chats.values()];
	} finally {
		db.close();
	}
}

export const tokens = (text) => Math.round(String(text || '').length / 4); // rough, for comparison only

export function quantile(xs, q) {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export const k = (n) =>
	n == null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : `${n}`;
export const usd = (n) => (n == null ? '–' : `$${n.toFixed(2)}`);
export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * One tool-free, one-shot Claude call, prompt on stdin. Runs in an empty temp directory so no project
 * files or instructions are in play. Resolves { text, costUsd }.
 */
export function claudeOnce(prompt, { model = 'haiku', timeoutMs = 4 * 60000 } = {}) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-bench-'));
	return new Promise((resolve, reject) => {
		const child = spawn(
			'claude',
			[
				'--print',
				'--model',
				model,
				'--permission-mode',
				'plan',
				'--tools',
				'',
				'--no-session-persistence',
				'--output-format',
				'json'
			],
			{ cwd, stdio: ['pipe', 'pipe', 'pipe'] }
		);
		let out = '';
		let err = '';
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout.on('data', (c) => (out += c));
		child.stderr.on('data', (c) => (err = (err + c).slice(-4000)));
		child.on('error', reject);
		child.on('close', (code) => {
			clearTimeout(timer);
			fs.rmSync(cwd, { recursive: true, force: true });
			try {
				const data = JSON.parse(out);
				if (data.is_error) throw new Error(data.result || 'error result');
				resolve({ text: String(data.result || ''), costUsd: data.total_cost_usd || 0 });
			} catch (e) {
				reject(new Error(`claude exited ${code}: ${e.message} ${err.slice(-500)}`));
			}
		});
		child.stdin.on('error', () => {});
		child.stdin.end(prompt);
	});
}

/** The first JSON object or array in a model reply (tolerates code fences and stray prose). */
export function parseJson(text) {
	const s = String(text);
	const start = s.search(/[[{]/);
	if (start === -1) throw new Error(`no JSON in reply: ${s.slice(0, 200)}`);
	const open = s[start];
	const close = open === '{' ? '}' : ']';
	const end = s.lastIndexOf(close);
	return JSON.parse(s.slice(start, end + 1));
}

/** Runs fn over items with at most `n` at a time, keeping order. */
export async function pool(items, n, fn) {
	const results = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				results[i] = await fn(items[i], i);
			}
		})
	);
	return results;
}
