/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Repo memory: a rebuildable SQLite index of one workspace's working tree (one file per workspace,
// so each worktree/branch has its own and no project can read another's). It holds paths, symbols,
// best-effort import edges and one-line descriptions, searchable with FTS5. Nothing here is the source
// of truth: deleting the file only costs a rebuild. Descriptions come from each file's own doc comment,
// or from agents (repo_describe) after they read a file.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

// Bump when parsing changes too: unchanged files are only re-parsed on a rebuild.
const SCHEMA_VERSION = 3;
// Larger files are listed but not parsed: generated bundles and lockfiles aren't worth it.
const MAX_PARSE_BYTES = 512 * 1024;
const MAX_FILES = 50000;
// A query refreshes the index first unless it was refreshed this recently.
const FRESH_MS = 15000;
const SUMMARY_CHARS = 300;

const LANGS = {
	js: 'js',
	mjs: 'js',
	cjs: 'js',
	jsx: 'js',
	ts: 'ts',
	mts: 'ts',
	cts: 'ts',
	tsx: 'ts',
	svelte: 'svelte',
	vue: 'vue',
	py: 'py',
	go: 'go',
	rs: 'rs',
	rb: 'rb',
	java: 'java',
	kt: 'kt',
	swift: 'swift',
	c: 'c',
	h: 'c',
	cc: 'cpp',
	cpp: 'cpp',
	hpp: 'cpp',
	cs: 'cs',
	php: 'php',
	sh: 'sh',
	sql: 'sql',
	md: 'md',
	css: 'css',
	scss: 'css',
	html: 'html',
	json: 'json',
	yaml: 'yaml',
	yml: 'yaml',
	toml: 'toml'
};
const SKIPPED_NAMES = new Set([
	'package-lock.json',
	'pnpm-lock.yaml',
	'yarn.lock',
	'Cargo.lock',
	'go.sum',
	'poetry.lock'
]);
export const langOf = (file) => {
	if (SKIPPED_NAMES.has(path.basename(file))) return null;
	return LANGS[path.extname(file).slice(1).toLowerCase()] ?? null;
};

// ---------------------------------------------------------------------------------------------
// Parsing: regexes, not ASTs. Good enough for navigation; callers treat the output as best-effort.

const uniq = (xs) => [...new Set(xs)];
const all = (re, text, group = 1) => [...text.matchAll(re)].map((m) => m[group]).filter(Boolean);

const KEYWORDS = new Set([
	'if',
	'for',
	'while',
	'switch',
	'catch',
	'with',
	'function',
	'return',
	'constructor'
]);
function jsSymbols(text) {
	return uniq([
		...all(
			/^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm,
			text
		),
		...all(/^[ \t]*(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/gm, text),
		...all(/^[ \t]*class\s+([A-Za-z_$][\w$]*)/gm, text),
		// Top-level bindings (`const memoryOf = …`), not destructuring.
		...all(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[=:]/gm, text),
		// Class and object-literal methods: `  async refresh(opts) {`, `  get size(): number {`.
		...all(
			/^[ \t]+(?:(?:public|private|protected|static|async|get|set|override|readonly)\s+)*\*?#?([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\([^)\n]*\)\s*(?::[^{\n]+)?\{\s*$/gm,
			text
		).filter((n) => !KEYWORDS.has(n)),
		...all(/^\s*export\s*\{([^}]*)\}/gm, text).flatMap((list) =>
			list
				.split(',')
				.map((s) =>
					s
						.trim()
						.split(/\s+as\s+/)
						.pop()
						.trim()
				)
				.filter((s) => /^[A-Za-z_$][\w$]*$/.test(s))
		)
	]);
}
const jsImports = (text) =>
	uniq([
		...all(/^\s*(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/gm, text),
		...all(/^\s*import\s*['"]([^'"]+)['"]/gm, text),
		...all(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, text),
		...all(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, text)
	]);

const PARSERS = {
	js: { symbols: jsSymbols, imports: jsImports },
	ts: { symbols: jsSymbols, imports: jsImports },
	svelte: { symbols: jsSymbols, imports: jsImports },
	vue: { symbols: jsSymbols, imports: jsImports },
	py: {
		symbols: (t) => uniq(all(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm, t)),
		imports: (t) =>
			uniq([
				...all(/^\s*from\s+([.\w]+)\s+import\b/gm, t),
				...all(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm, t).flatMap((s) =>
					s.split(',').map((x) => x.trim())
				)
			])
	},
	go: {
		symbols: (t) =>
			uniq([
				...all(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm, t),
				...all(/^type\s+([A-Za-z_]\w*)/gm, t)
			]),
		imports: (t) =>
			uniq([
				...all(/^import\s+(?:\w+\s+)?"([^"]+)"/gm, t),
				...all(/^import\s*\(([\s\S]*?)\)/gm, t).flatMap((b) => all(/"([^"]+)"/g, b))
			])
	},
	rs: {
		symbols: (t) =>
			uniq(
				all(
					/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod|const|static)\s+([A-Za-z_]\w*)/gm,
					t
				)
			),
		imports: (t) => uniq(all(/^\s*(?:pub\s+)?use\s+([\w:]+)/gm, t))
	},
	rb: {
		symbols: (t) => uniq(all(/^\s*(?:def|class|module)\s+(?:self\.)?([A-Za-z_][\w?!]*)/gm, t)),
		imports: (t) => uniq(all(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm, t))
	},
	md: { symbols: (t) => uniq(all(/^#{1,3}\s+(.+?)\s*$/gm, t)).slice(0, 30), imports: () => [] }
};

export function parseFile(lang, text) {
	const p = PARSERS[lang];
	const doc = docOf(lang, text);
	if (!p) return { symbols: [], imports: [], doc };
	return { symbols: p.symbols(text).slice(0, 200), imports: p.imports(text).slice(0, 200), doc };
}

// A file's own description, from the parser: its leading comment (or module docstring, `//!` crate
// doc, first Markdown paragraph), else the first JSDoc block. Tool directives are dropped.
const DOC_CHARS = 280;
const DIRECTIVE =
	/^(?:eslint|@ts-|prettier-|global\s|jshint|istanbul|c8\s|biome-|#!|-\*-|noqa|type:\s*ignore|pylint|SPDX-|Copyright\b|@license|@format|@flow)/i;
function cleanDoc(lines) {
	const kept = lines
		.map((l) => l.trim())
		.filter((l) => !DIRECTIVE.test(l))
		.map((l) => l.replace(/^@(?:file|fileoverview|module|description)\s*/i, ''))
		.filter((l) => !/^@\w+/.test(l)); // JSDoc tags: @param, @returns…
	const text = kept.join(' ').replace(/\s+/g, ' ').trim();
	if (text.length < 12) return null;
	return text.length > DOC_CHARS ? `${text.slice(0, DOC_CHARS - 1).replace(/\s\S*$/, '')}…` : text;
}
function leadingComments(body, line) {
	const out = [];
	for (const l of body.split('\n')) {
		const t = l.trim();
		if (!t && !out.length) continue;
		const m = line.exec(t);
		if (!m) break;
		out.push(m[1] ?? '');
	}
	return out;
}
const blockLines = (inner) => inner.split('\n').map((l) => l.replace(/^\s*\*\s?/, ''));
export function docOf(lang, text) {
	let body = text.replace(/^\uFEFF/, '').replace(/^#![^\n]*\n/, '');
	if (lang === 'md') {
		const para = body
			.replace(/^---\n[\s\S]*?\n---\n/, '')
			.split(/\n\s*\n/)
			.map((p) => p.trim())
			.find((p) => p && !/^(?:#|!\[|<|\||```|[-*] \[)/.test(p));
		return para ? cleanDoc(para.split('\n')) : null;
	}
	if (lang === 'py') {
		const m = /^\s*[rRuU]?("""|''')([\s\S]*?)\1/.exec(body);
		if (m) return cleanDoc(m[2].split('\n'));
		return cleanDoc(leadingComments(body, /^#\s?(.*)$/));
	}
	if (['rb', 'sh', 'yaml', 'toml'].includes(lang))
		return cleanDoc(leadingComments(body, /^#\s?(.*)$/));
	if (['svelte', 'vue', 'html'].includes(lang)) {
		const html = /^\s*<!--([\s\S]*?)-->/.exec(body);
		if (html) return cleanDoc(html[1].split('\n'));
		const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(body);
		if (!script) return null;
		body = script[1];
	}
	if (lang === 'rs') {
		const crate = cleanDoc(leadingComments(body, /^\/\/!\s?(.*)$/));
		if (crate) return crate;
	}
	// C family: a run of `//` lines and/or block comments at the top.
	const lines = [];
	let rest = body;
	for (;;) {
		rest = rest.replace(/^\s+/, '');
		const block = /^\/\*+([\s\S]*?)\*\//.exec(rest);
		const line = !block && /^\/\/[/!]?[ \t]?([^\n]*)(?:\n|$)/.exec(rest);
		if (block) lines.push(...blockLines(block[1]));
		else if (line) lines.push(line[1]);
		else break;
		rest = rest.slice((block || line)[0].length);
	}
	const lead = cleanDoc(lines);
	if (lead) return lead;
	const jsdoc = /\/\*\*([\s\S]*?)\*\//.exec(body);
	return jsdoc ? cleanDoc(blockLines(jsdoc[1])) : null;
}

// Relative and `$lib/` JS-family imports resolve to an indexed path; anything else (packages, other
// languages) keeps only its specifier.
const JS_EXTS = ['.ts', '.js', '.svelte', '.tsx', '.jsx', '.mjs', '.cjs', '.mts', '.vue'];
// `aliases` are [pattern, targets] pairs, root-relative, `*` once at most: SvelteKit's `$lib`, the
// nearest package.json `imports` map (`#lib/*`) and tsconfig `paths`.
export function resolveImport(from, spec, has, aliases = []) {
	const file = (base) => {
		if (!base || base.startsWith('..')) return null;
		const stem = base.replace(/\.(m|c)?js$/, '');
		return (
			[base, ...JS_EXTS.map((e) => stem + e), ...JS_EXTS.map((e) => `${base}/index${e}`)].find(
				(c) => has(c)
			) ?? null
		);
	};
	if (spec.startsWith('./') || spec.startsWith('../'))
		return file(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
	for (const [pattern, targets] of aliases) {
		const star = pattern.indexOf('*');
		let rest = null;
		if (star < 0) rest = spec === pattern ? '' : null;
		else {
			const [pre, post] = [pattern.slice(0, star), pattern.slice(star + 1)];
			if (spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length)
				rest = spec.slice(pre.length, spec.length - post.length);
		}
		if (rest === null) continue;
		for (const t of targets) {
			const hit = file(path.posix.normalize(t.replace('*', rest)));
			if (hit) return hit;
		}
	}
	return null;
}
// The first string target of a package.json `imports` entry (which may be a conditions object).
const firstTarget = (v) =>
	typeof v === 'string'
		? v
		: v && typeof v === 'object'
			? Object.values(v).map(firstTarget).find(Boolean)
			: null;
const readJson = (abs) => {
	try {
		// tsconfig is JSONC: drop comments and trailing commas (good enough for real configs).
		const text = fs
			.readFileSync(abs, 'utf8')
			.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? '')
			.replace(/,(\s*[}\]])/g, '$1');
		return JSON.parse(text);
	} catch {
		return null;
	}
};
// Packages that live in this checkout (a monorepo's workspaces), importable by name from anywhere:
// each `exports` entry becomes an alias, or `name` / `name/*` map onto its folder without one.
function workspacePackages(root, listed) {
	const out = [];
	for (const rel of listed) {
		if (path.posix.basename(rel) !== 'package.json') continue;
		const j = readJson(path.join(root, rel));
		if (!j?.name || typeof j.name !== 'string') continue;
		const dir = path.posix.dirname(rel);
		const under = (t) => path.posix.normalize(dir === '.' ? t : `${dir}/${t}`);
		const exp = typeof j.exports === 'string' ? { '.': j.exports } : j.exports;
		const entries = exp && typeof exp === 'object' ? Object.entries(exp) : [];
		if (entries.length && entries.every(([k]) => k.startsWith('.')))
			for (const [k, v] of entries) {
				const t = firstTarget(v);
				if (t) out.push([k === '.' ? j.name : `${j.name}/${k.slice(2)}`, [under(t)]]);
			}
		else {
			const main = firstTarget(exp) ?? j.module ?? j.main;
			out.push([j.name, [under(main || 'index')]], [`${j.name}/*`, [under('*')]]);
		}
	}
	return out;
}
// Aliases for files in `dir`: from the nearest package.json and tsconfig.json at or above it.
function aliasesFor(root, dir, has) {
	const out = [];
	const parts = dir === '.' ? [] : dir.split('/');
	let pkg = false;
	let ts = false;
	for (let i = parts.length; i >= 0 && !(pkg && ts); i--) {
		const at = parts.slice(0, i).join('/');
		const rel = (f) => (at ? `${at}/${f}` : f);
		const under = (t) => path.posix.normalize(at ? `${at}/${t}` : t);
		if (!pkg && has(rel('package.json'))) {
			pkg = true;
			const j = readJson(path.join(root, rel('package.json')));
			for (const [k, v] of Object.entries(j?.imports ?? {})) {
				const t = firstTarget(v);
				if (t) out.push([k, [under(t)]]);
			}
		}
		if (!ts && has(rel('tsconfig.json'))) {
			ts = true;
			const o = readJson(path.join(root, rel('tsconfig.json')))?.compilerOptions;
			const base = o?.baseUrl ? under(o.baseUrl) : at || '.';
			for (const [k, v] of Object.entries(o?.paths ?? {}))
				if (Array.isArray(v)) out.push([k, v.map((t) => path.posix.join(base, t))]);
		}
		if (has(rel('svelte.config.js')) || has(rel('svelte.config.ts'))) {
			const lib = under('src/lib');
			out.push(['$lib', [lib]], ['$lib/*', [`${lib}/*`]]);
		}
	}
	return out;
}
// ---------------------------------------------------------------------------------------------
// Listing: Git's view of the working tree (tracked + untracked, ignores respected), or a bounded walk
// for plain folders. Symlinks are never followed.

function gitList(root) {
	return new Promise((resolve) => {
		const child = spawn('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
			cwd: root,
			stdio: ['ignore', 'pipe', 'ignore']
		});
		const chunks = [];
		child.stdout.on('data', (c) => chunks.push(c));
		child.on('error', () => resolve(null));
		child.on('close', (code) =>
			resolve(
				code === 0 ? Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean) : null
			)
		);
	});
}
const WALK_SKIPPED = new Set(['node_modules', '__pycache__', 'dist', 'build', 'target', 'vendor']);
function walk(root) {
	const out = [];
	const queue = [''];
	for (let i = 0; i < queue.length && out.length < MAX_FILES; i++) {
		let entries;
		try {
			entries = fs.readdirSync(path.join(root, queue[i]), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			if (e.name.startsWith('.') || WALK_SKIPPED.has(e.name)) continue;
			const rel = queue[i] ? `${queue[i]}/${e.name}` : e.name;
			if (e.isDirectory()) queue.push(rel);
			else if (e.isFile()) out.push(rel);
		}
	}
	return out;
}
export async function listFiles(root) {
	return ((await gitList(root)) ?? walk(root)).filter((f) => langOf(f)).slice(0, MAX_FILES);
}

// ---------------------------------------------------------------------------------------------

// Files whose change can move where imports resolve.
const ALIAS_CONFIG = new Set([
	'package.json',
	'tsconfig.json',
	'svelte.config.js',
	'svelte.config.ts'
]);
const sha1 = (buf) => createHash('sha1').update(buf).digest('hex');
const json = (s) => {
	try {
		return JSON.parse(s || '[]');
	} catch {
		return [];
	}
};
// FTS's third column: the file's own doc comment and any written summary.
const describe = (doc, summary) => [doc, summary].filter(Boolean).join(' ');
// Symbols are indexed whole and split at camelCase/snake_case, so `token` finds `mcpTokens`.
const symbolText = (symbols) =>
	uniq(
		symbols.flatMap((s) => [
			s,
			...s
				.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
				.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
				.split(/[\s_$-]+/)
				.filter((w) => w.length > 1 && w !== s)
		])
	).join(' ');
const ftsQuery = (q, op = ' ') =>
	String(q || '')
		.split(/[^\p{L}\p{N}_$]+/u)
		.filter(Boolean)
		.slice(0, 12)
		.map((t) => `"${t.replace(/"/g, '')}"*`)
		.join(op);

// The indexing worker: null until the first refresh, false when indexing runs on this thread.
let indexer = null;
const indexJobs = new Map(); // job id -> { resolve, reject, fallback }
let indexJobId = 0;

export class RepoMemory {
	/** @param {string} file the SQLite file  @param {string} root the workspace checkout */
	constructor(file, root) {
		this.dbFile = file;
		this.root = root;
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		this.db = new DatabaseSync(file);
		this.db.exec(
			// busy_timeout: the worker and this thread write the same file; a write waits for the other's.
			'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;'
		);
		this.migrate();
		this.refreshing = null;
		this.refreshedAt = 0;
	}
	migrate() {
		const version = this.db.prepare('PRAGMA user_version').get().user_version;
		if (version === SCHEMA_VERSION) return;
		// A derived index: an old or unknown schema is dropped and rebuilt, never migrated.
		this.db.exec(`
			DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS edges; DROP TABLE IF EXISTS files;
			DROP TABLE IF EXISTS meta;
			CREATE TABLE files (
				id INTEGER PRIMARY KEY,
				path TEXT NOT NULL UNIQUE,
				lang TEXT NOT NULL,
				size INTEGER NOT NULL,
				mtime INTEGER NOT NULL,
				hash TEXT,
				lines INTEGER NOT NULL DEFAULT 0,
				symbols TEXT NOT NULL DEFAULT '[]',
				imports TEXT NOT NULL DEFAULT '[]',
				doc TEXT,
				summary TEXT,
				summary_hash TEXT,
				summary_by TEXT,
				indexed_at INTEGER NOT NULL
			);
			CREATE TABLE edges (
				src INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
				spec TEXT NOT NULL,
				dst TEXT,
				PRIMARY KEY (src, spec)
			);
			CREATE INDEX edges_dst ON edges(dst);
			CREATE VIRTUAL TABLE fts USING fts5(path, symbols, summary, tokenize = 'unicode61 tokenchars ''_$''');
			CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
			PRAGMA user_version = ${SCHEMA_VERSION};
		`);
	}
	close() {
		try {
			this.db.close();
		} catch {
			// already closed
		}
	}
	tx(fn) {
		this.db.exec('BEGIN');
		try {
			const out = fn();
			this.db.exec('COMMIT');
			return out;
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}

	/** Brings the index in line with the working tree. Concurrent callers share one run. */
	refresh({ force = false } = {}) {
		if (this.refreshing) return this.refreshing;
		if (!force && Date.now() - this.refreshedAt < FRESH_MS)
			return Promise.resolve({ changed: 0, removed: 0, total: this.count(), cached: true });
		const inThread = () => listFiles(this.root).then((listed) => this.apply(listed));
		// One worker indexes every workspace (see memory-worker.js). Where its file isn't on disk (a
		// bundled build) or it fails, indexing runs here instead, as it always did.
		if (indexer === null) {
			const url = new URL('./memory-worker.js', import.meta.url);
			indexer = url.protocol === 'file:' && fs.existsSync(url) ? new Worker(url) : false;
			if (indexer) {
				indexer.unref();
				const settle = ({ id, result, error }) => {
					const job = indexJobs.get(id);
					indexJobs.delete(id);
					if (!indexJobs.size) indexer?.unref();
					if (error) job?.reject(new Error(error));
					else job?.resolve(result);
				};
				const fail = (e) => {
					if (e)
						console.warn(`Workbench: repo index worker stopped, indexing in-process: ${e.message}`);
					indexer = false;
					for (const job of indexJobs.values()) job.fallback();
					indexJobs.clear();
				};
				indexer.on('message', settle);
				indexer.on('error', fail);
				indexer.on('exit', () => fail());
			}
		}
		const run = indexer
			? new Promise((resolve, reject) => {
					const id = ++indexJobId;
					indexJobs.set(id, { resolve, reject, fallback: () => inThread().then(resolve, reject) });
					indexer.ref(); // a refresh in flight keeps the process up, like the in-thread one did
					indexer.postMessage({ id, file: this.dbFile, root: this.root });
				}).then((result) => {
					this.refreshedAt = Date.now();
					return result;
				})
			: inThread();
		this.refreshing = run.finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}
	count() {
		return this.db.prepare('SELECT count(*) AS n FROM files').get().n;
	}
	apply(listed) {
		const started = Date.now();
		// Git lists tracked files that were deleted from the working tree, and links: only regular
		// files on disk count. Symlinks are never followed, so nothing outside the checkout is read.
		const stats = new Map();
		for (const rel of listed) {
			try {
				const st = fs.lstatSync(path.join(this.root, rel));
				if (st.isFile()) stats.set(rel, st);
			} catch {
				// gone
			}
		}
		const present = new Set(stats.keys());
		const has = (p) => present.has(p);
		const known = new Map(
			this.db
				.prepare('SELECT id, path, size, mtime, hash, summary, summary_hash, summary_by FROM files')
				.all()
				.map((r) => [r.path, r])
		);
		const removed = [...known.values()].filter((r) => !present.has(r.path));
		// A renamed or moved file keeps its summary: match it by content.
		const orphaned = new Map(removed.filter((r) => r.summary).map((r) => [r.summary_hash, r]));
		let changed = 0;
		const q = {
			del: this.db.prepare('DELETE FROM files WHERE id = ?'),
			delFts: this.db.prepare('DELETE FROM fts WHERE rowid = ?'),
			touch: this.db.prepare('UPDATE files SET size = ?, mtime = ? WHERE id = ?'),
			upsert: this.db.prepare(`
				INSERT INTO files (path, lang, size, mtime, hash, lines, symbols, imports, doc, summary, summary_hash, summary_by, indexed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(path) DO UPDATE SET lang = excluded.lang, size = excluded.size, mtime = excluded.mtime,
					hash = excluded.hash, lines = excluded.lines, symbols = excluded.symbols, imports = excluded.imports, doc = excluded.doc,
					summary = coalesce(excluded.summary, files.summary),
					summary_hash = coalesce(excluded.summary_hash, files.summary_hash),
					summary_by = coalesce(excluded.summary_by, files.summary_by),
					indexed_at = excluded.indexed_at
				RETURNING id, summary, summary_hash`),
			delEdges: this.db.prepare('DELETE FROM edges WHERE src = ?'),
			edge: this.db.prepare('INSERT OR IGNORE INTO edges (src, spec, dst) VALUES (?, ?, ?)'),
			fts: this.db.prepare('INSERT INTO fts (rowid, path, symbols, summary) VALUES (?, ?, ?, ?)')
		};
		const packages = workspacePackages(this.root, present);
		const aliasCache = new Map();
		const aliases = (file) => {
			const dir = path.posix.dirname(file);
			if (!aliasCache.has(dir))
				aliasCache.set(dir, [...aliasesFor(this.root, dir, has), ...packages]);
			return aliasCache.get(dir);
		};
		let added = 0;
		let configChanged = false;
		let relinked = 0;
		this.tx(() => {
			for (const r of removed) {
				q.delFts.run(r.id);
				q.del.run(r.id);
			}
			for (const [rel, st] of stats) {
				const abs = path.join(this.root, rel);
				const mtime = Math.floor(st.mtimeMs);
				const prev = known.get(rel);
				if (prev && prev.size === st.size && prev.mtime === mtime) continue;
				const lang = langOf(rel);
				let hash = null;
				let text = '';
				if (st.size <= MAX_PARSE_BYTES) {
					let buf;
					try {
						buf = fs.readFileSync(abs);
					} catch {
						continue;
					}
					if (buf.includes(0)) continue; // binary despite its extension
					hash = sha1(buf);
					text = buf.toString('utf8');
				}
				if (prev && hash && prev.hash === hash) {
					q.touch.run(st.size, mtime, prev.id); // touched, not changed
					continue;
				}
				changed++;
				if (!prev) added++;
				if (ALIAS_CONFIG.has(path.posix.basename(rel))) configChanged = true;
				const { symbols, imports, doc } = parseFile(lang, text);
				const lines = text ? text.split('\n').length : 0;
				// Summaries survive edits (marked stale by the hash mismatch) and renames.
				const carried = !prev && hash ? orphaned.get(hash) : null;
				const row = q.upsert.get(
					rel,
					lang,
					st.size,
					mtime,
					hash,
					lines,
					JSON.stringify(symbols),
					JSON.stringify(imports),
					doc,
					carried?.summary ?? null,
					carried?.summary_hash ?? null,
					carried?.summary_by ?? null,
					Date.now()
				);
				q.delEdges.run(row.id);
				for (const spec of imports)
					q.edge.run(row.id, spec, resolveImport(rel, spec, has, aliases(rel)));
				q.delFts.run(row.id);
				q.fts.run(row.id, rel, symbolText(symbols), describe(doc, row.summary));
			}
			if (removed.some((r) => ALIAS_CONFIG.has(path.posix.basename(r.path)))) configChanged = true;
			// An unchanged file's imports can still point somewhere new: at a file that now exists, away
			// from one that was deleted, or (after a package.json/tsconfig change) at another file.
			if (configChanged || added || removed.length)
				relinked = this.relink(configChanged ? 'all' : 'broken', has, aliases);
			this.db
				.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
				.run('refreshed_at', String(Date.now()));
		});
		this.refreshedAt = Date.now();
		return {
			changed,
			removed: removed.length,
			relinked,
			total: this.count(),
			ms: Date.now() - started
		};
	}
	// Re-resolves import edges: `all`, or only those unresolved or pointing at a missing file. Runs
	// inside apply's transaction. Returns how many edges changed.
	relink(which, has, aliases) {
		const rows = this.db
			.prepare(
				`SELECT e.src, e.spec, e.dst, f.path FROM edges e JOIN files f ON f.id = e.src
				 ${which === 'all' ? '' : 'WHERE e.dst IS NULL OR e.dst NOT IN (SELECT path FROM files)'}`
			)
			.all();
		const update = this.db.prepare('UPDATE edges SET dst = ? WHERE src = ? AND spec = ?');
		let n = 0;
		for (const r of rows) {
			const dst = resolveImport(r.path, r.spec, has, aliases(r.path));
			if (dst === r.dst) continue;
			update.run(dst, r.src, r.spec);
			n++;
		}
		return n;
	}

	// ---- reads (callers refresh first) -------------------------------------------------------

	row(r) {
		return {
			path: r.path,
			lang: r.lang,
			lines: r.lines,
			symbols: json(r.symbols),
			doc: r.doc ?? null,
			summary: r.summary ?? null,
			summaryStale: !!r.summary && r.summary_hash !== r.hash,
			summaryBy: r.summary_by ?? null
		};
	}
	/** Files ranked by FTS5 (BM25) over path, symbols and summary. */
	search(query, limit = 20) {
		const n = Math.min(Math.max(1, limit), 200);
		const run = (match) =>
			match
				? this.db
						.prepare(
							`SELECT f.*, bm25(fts, 4.0, 2.0, 1.0) AS rank FROM fts JOIN files f ON f.id = fts.rowid
							 WHERE fts MATCH ? ORDER BY rank LIMIT ?`
						)
						.all(match, n)
				: [];
		// Every term first; when nothing has them all, any term, still ranked by BM25.
		let rows = run(ftsQuery(query));
		if (!rows.length) rows = run(ftsQuery(query, ' OR '));
		return rows.map((r) => this.row(r));
	}
	/** Every file under a directory prefix (all files when empty), path order. */
	map(prefix = '', limit = 300) {
		const p = String(prefix || '')
			.replace(/^\.?\/+/, '')
			.replace(/\/+$/, '');
		return this.db
			.prepare(
				`SELECT * FROM files WHERE (? = '' OR path = ? OR path LIKE ? ESCAPE '\\') ORDER BY path LIMIT ?`
			)
			.all(p, p, `${p.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`, Math.min(Math.max(1, limit), 2000))
			.map((r) => this.row(r));
	}
	file(rel) {
		const r = this.db.prepare('SELECT * FROM files WHERE path = ?').get(rel);
		if (!r) return null;
		return { ...this.row(r), imports: json(r.imports), ...this.deps(rel, 1) };
	}
	/**
	 * What a file imports (resolved paths and external specifiers) and which files import it, walked
	 * `depth` levels. Edges are best-effort: aliases other than `$lib` aren't resolved.
	 */
	deps(rel, depth = 1) {
		const d = Math.min(Math.max(1, depth), 5);
		const imports = this.db
			.prepare(
				`WITH RECURSIVE walk(path, level) AS (
					SELECT ?, 0
					UNION SELECT e.dst, w.level + 1 FROM walk w JOIN files f ON f.path = w.path
						JOIN edges e ON e.src = f.id WHERE e.dst IS NOT NULL AND w.level < ?
				) SELECT path, min(level) AS level FROM walk WHERE level > 0 GROUP BY path ORDER BY level, path LIMIT 500`
			)
			.all(rel, d);
		const importedBy = this.db
			.prepare(
				`WITH RECURSIVE walk(path, level) AS (
					SELECT ?, 0
					UNION SELECT f.path, w.level + 1 FROM walk w JOIN edges e ON e.dst = w.path
						JOIN files f ON f.id = e.src WHERE w.level < ?
				) SELECT path, min(level) AS level FROM walk WHERE level > 0 GROUP BY path ORDER BY level, path LIMIT 500`
			)
			.all(rel, d);
		const external = this.db
			.prepare(
				'SELECT e.spec FROM edges e JOIN files f ON f.id = e.src WHERE f.path = ? AND e.dst IS NULL ORDER BY e.spec'
			)
			.all(rel)
			.map((r) => r.spec);
		return { dependsOn: imports, usedBy: importedBy, external };
	}
	/** A file's content hash, null when too large to hash, undefined when not indexed. */
	hashOf(rel) {
		const r = this.db.prepare('SELECT hash FROM files WHERE path = ?').get(rel);
		return r ? r.hash : undefined;
	}
	/** Records a one-line summary for a file's current content. `by` names the writer. */
	setSummary(rel, summary, by) {
		const text = String(summary || '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, SUMMARY_CHARS);
		if (!text) throw new Error('Summary is empty');
		const r = this.db.prepare('SELECT id, hash FROM files WHERE path = ?').get(rel);
		if (!r) throw new Error(`${rel} is not in the index`);
		this.tx(() => {
			this.db
				.prepare('UPDATE files SET summary = ?, summary_hash = ?, summary_by = ? WHERE id = ?')
				.run(text, r.hash, String(by || 'agent').slice(0, 100), r.id);
			const f = this.db.prepare('SELECT path, symbols, doc FROM files WHERE id = ?').get(r.id);
			this.db.prepare('DELETE FROM fts WHERE rowid = ?').run(r.id);
			this.db
				.prepare('INSERT INTO fts (rowid, path, symbols, summary) VALUES (?, ?, ?, ?)')
				.run(r.id, f.path, symbolText(json(f.symbols)), describe(f.doc, text));
		});
		return { path: rel, summary: text };
	}
	stats() {
		const s = this.db
			.prepare(
				`SELECT count(*) AS files, count(summary) AS summarized,
				 sum(CASE WHEN summary IS NOT NULL AND summary_hash IS NOT hash THEN 1 ELSE 0 END) AS stale
				 FROM files`
			)
			.get();
		const at = this.db.prepare("SELECT value FROM meta WHERE key = 'refreshed_at'").get()?.value;
		return { ...s, refreshedAt: at ? new Date(Number(at)).toISOString() : null };
	}
}
