import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, Store } from '../../src/lib/server/wrx/core.js';
import { docOf, parseFile, RepoMemory, resolveImport } from '../../src/lib/server/wrx/memory.js';

let dir: string;
let repo: string;
let mem: RepoMemory;
const write = (rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
	fs.writeFileSync(path.join(repo, rel), text);
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-memory-')));
	repo = path.join(dir, 'repo');
	fs.mkdirSync(repo);
	git('init', '-q');
	write('.gitignore', 'secret/\n');
	write(
		'src/auth.ts',
		"import { db } from './db.js';\nimport { z } from 'zod';\nexport function verifyWebhook() {}\nexport const SESSION_TTL = 1;\n"
	);
	write('src/db.ts', 'export class Database {}\nexport { Database as Db };\n');
	write('src/routes/login.ts', "import { verifyWebhook } from '../auth';\n");
	write('secret/keys.ts', 'export const KEY = 1;\n');
	git('add', '.');
	git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
	write('src/untracked.py', 'class Draft:\n    pass\n\ndef publish():\n    pass\n');
	mem = new RepoMemory(path.join(dir, 'state', 'm.db'), repo);
});
afterEach(() => {
	mem.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('repo memory parsing', () => {
	it('pulls JS/TS exports and imports', () => {
		const { symbols, imports } = parseFile(
			'ts',
			"import a from './a';\nexport * from './b.js';\nexport async function go() {}\nexport type T = 1;\nexport { x as y };\nconst m = await import('./lazy');"
		);
		expect(symbols).toEqual(expect.arrayContaining(['go', 'T', 'y']));
		expect(imports).toEqual(['./a', './b.js', './lazy']);
	});
	it('resolves relative .js specifiers to .ts and $lib to src/lib', () => {
		const files = new Set(['app/src/lib/x.ts', 'app/src/routes/p.ts', 'app/src/routes/q/index.ts']);
		const has = (p: string) => files.has(p);
		const lib: [string, string[]][] = [
			['$lib', ['app/src/lib']],
			['$lib/*', ['app/src/lib/*']]
		];
		expect(resolveImport('app/src/routes/p.ts', '../lib/x.js', has)).toBe('app/src/lib/x.ts');
		expect(resolveImport('app/src/routes/p.ts', './q', has)).toBe('app/src/routes/q/index.ts');
		expect(resolveImport('app/src/routes/p.ts', '$lib/x', has, lib)).toBe('app/src/lib/x.ts');
		expect(resolveImport('app/src/routes/p.ts', 'zod', has, lib)).toBeNull();
		expect(
			resolveImport('app/src/routes/p.ts', '#lib/x.js', has, [['#lib/*', ['app/src/lib/*']]])
		).toBe('app/src/lib/x.ts');
	});
});

describe('repo memory symbols', () => {
	it('includes class methods and top-level bindings, not control flow or calls', () => {
		const { symbols } = parseFile(
			'js',
			[
				'const memoryOf = (ctx) => ctx;',
				'export class Engine {',
				'\tconstructor(store) {',
				'\t\tif (store) {',
				'\t\t\tfor (const x of y) {',
				'\t\t\t}',
				'\t\t}',
				'\t}',
				'\tasync mcpAgent(token) {',
				'\t}',
				'\tstatic get size(): number {',
				'\t}',
				'\t#secret() {',
				'\t}',
				'}',
				"describe('x', () => {",
				"\tit('y', async () => {",
				'\t\tfunction helper() {}',
				'\t});',
				'});'
			].join('\n')
		);
		expect(symbols).toEqual(
			expect.arrayContaining(['Engine', 'memoryOf', 'mcpAgent', 'size', 'secret', 'helper'])
		);
		for (const s of ['constructor', 'if', 'for', 'describe', 'it'])
			expect(symbols).not.toContain(s);
	});
});

describe('repo memory descriptions from the parser', () => {
	it('takes the leading comment, skipping tool directives', () => {
		expect(
			docOf(
				'js',
				'/* eslint-disable x */\n// @ts-nocheck\n// Repo memory: a rebuildable index\n// of one workspace.\nimport x from "y";'
			)
		).toBe('Repo memory: a rebuildable index of one workspace.');
		expect(
			docOf('ts', '/**\n * @file Verifies Stripe webhooks.\n * @param x\n */\nexport {}')
		).toBe('Verifies Stripe webhooks.');
	});
	it('falls back to the first JSDoc, and reads other languages', () => {
		expect(
			docOf(
				'ts',
				'import a from "a";\n/** Signs session cookies for the API. */\nexport function s() {}'
			)
		).toBe('Signs session cookies for the API.');
		expect(docOf('py', '"""Loads user settings from disk."""\nimport os')).toBe(
			'Loads user settings from disk.'
		);
		expect(docOf('rs', '//! Parses the wire protocol.\nuse std::io;')).toBe(
			'Parses the wire protocol.'
		);
		expect(
			docOf('svelte', '<script lang="ts">\n\t// The sidebar list of projects.\n</script>')
		).toBe('The sidebar list of projects.');
		expect(docOf('md', '# Title\n\n![img](x)\n\nHow the runner connects out.\n')).toBe(
			'How the runner connects out.'
		);
		expect(docOf('ts', 'export const a = 1;')).toBeNull();
		expect(docOf('ts', '// ok\nx')).toBeNull(); // too short to say anything
	});
});

describe('repo memory index', () => {
	it('indexes tracked and untracked files, skipping ignored ones and symlinks', async () => {
		fs.symlinkSync(path.join(repo, 'src/db.ts'), path.join(repo, 'src/link.ts'));
		const r = await mem.refresh({ force: true });
		const paths = mem.map().map((f) => f.path);
		expect(paths).toContain('src/untracked.py');
		expect(paths).not.toContain('secret/keys.ts');
		expect(paths).not.toContain('src/link.ts');
		expect(r.total).toBe(paths.length);
		expect(mem.file('src/untracked.py')?.symbols).toEqual(['Draft', 'publish']);
		write('src/doc.ts', '// Rotates signing keys nightly.\nexport const k = 1;\n');
		write(
			'package.json',
			'{"imports": {"#src/*": "./src/*", "#db": {"types": "./src/db.ts", "default": "./src/db.ts"}}}'
		);
		write(
			'tsconfig.json',
			'{\n // JSONC\n "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"], }, },\n}'
		);
		write(
			'src/aliased.ts',
			"import { x } from '#src/auth.js';\nimport { db } from '#db';\nimport { y } from '@app/routes/login';\n"
		);
		write(
			'packages/util/package.json',
			'{"name": "@acme/util", "exports": {".": "./src/index.ts", "./fmt": "./src/fmt.ts"}}'
		);
		write('packages/util/src/index.ts', 'export const u = 1;\n');
		write('packages/util/src/fmt.ts', 'export const f = 1;\n');
		write(
			'src/usesPkg.ts',
			"import { u } from '@acme/util';\nimport { f } from '@acme/util/fmt';\nimport z from 'zod';\n"
		);
		await mem.refresh({ force: true });
		expect(mem.file('src/doc.ts')?.doc).toBe('Rotates signing keys nightly.');
		expect(mem.search('rotates nightly')[0].path).toBe('src/doc.ts');
		expect(mem.deps('src/usesPkg.ts')).toMatchObject({
			dependsOn: [
				{ path: 'packages/util/src/fmt.ts', level: 1 },
				{ path: 'packages/util/src/index.ts', level: 1 }
			],
			external: ['zod']
		});
		expect(mem.deps('src/aliased.ts').dependsOn.map((d) => d.path)).toEqual([
			'src/auth.ts',
			'src/db.ts',
			'src/routes/login.ts'
		]);
	});
	it('searches symbols and paths, and walks dependencies both ways', async () => {
		await mem.refresh({ force: true });
		expect(mem.search('verifyWebhook')[0].path).toBe('src/auth.ts');
		expect(mem.search('Datab')[0].path).toBe('src/db.ts'); // prefix match
		expect(mem.search('webhook verify')[0].path).toBe('src/auth.ts'); // camelCase split
		expect(mem.search('nothing publish')[0].path).toBe('src/untracked.py'); // falls back to any term
		const auth = mem.deps('src/auth.ts');
		expect(auth.dependsOn.map((d) => d.path)).toEqual(['src/db.ts']);
		expect(auth.usedBy.map((d) => d.path)).toEqual(['src/routes/login.ts']);
		expect(auth.external).toEqual(['zod']);
		expect(mem.deps('src/db.ts', 2).usedBy).toEqual([
			{ path: 'src/auth.ts', level: 1 },
			{ path: 'src/routes/login.ts', level: 2 }
		]);
		expect(mem.map('src/routes').map((f) => f.path)).toEqual(['src/routes/login.ts']);
	});
	it('refreshes incrementally: edits stale a summary, deletes drop, renames keep it', async () => {
		await mem.refresh({ force: true });
		mem.setSummary('src/db.ts', 'Database   handle\n wrapper', 'claude');
		expect(mem.file('src/db.ts')).toMatchObject({
			summary: 'Database handle wrapper',
			summaryStale: false
		});
		expect(mem.search('wrapper')[0].path).toBe('src/db.ts');

		expect((await mem.refresh({ force: true })).changed).toBe(0);

		fs.renameSync(path.join(repo, 'src/db.ts'), path.join(repo, 'src/database.ts'));
		write('src/auth.ts', "import { db } from './database';\nexport function rotateKeys() {}\n");
		fs.rmSync(path.join(repo, 'src/routes/login.ts'));
		const r = await mem.refresh({ force: true });
		expect(r).toMatchObject({ changed: 2, removed: 2 });
		expect(mem.file('src/db.ts')).toBeNull();
		expect(mem.file('src/database.ts')).toMatchObject({
			summary: 'Database handle wrapper',
			summaryStale: false
		});
		expect(mem.search('verifyWebhook')).toEqual([]);
		expect(mem.deps('src/database.ts').usedBy.map((d) => d.path)).toEqual(['src/auth.ts']);

		write('src/database.ts', 'export class Database { open() {} }\n');
		await mem.refresh({ force: true });
		expect(mem.file('src/database.ts')?.summaryStale).toBe(true);
		expect(mem.stats()).toMatchObject({ summarized: 1, stale: 1 });
	});
	it('relinks unchanged importers when targets appear, vanish or aliases move', async () => {
		write('src/a.ts', "import { b } from './b';\nimport { c } from '#c';\n");
		write('package.json', '{"imports": {"#c": "./src/c1.ts"}}');
		write('src/c1.ts', 'export const c = 1;\n');
		write('src/c2.ts', 'export const c = 2;\n');
		await mem.refresh({ force: true });
		const links = () => mem.deps('src/a.ts').dependsOn.map((d) => d.path);
		expect(links()).toEqual(['src/c1.ts']); // ./b doesn't exist yet

		write('src/b.ts', 'export const b = 1;\n');
		expect((await mem.refresh({ force: true })).relinked).toBe(1);
		expect(links()).toEqual(['src/b.ts', 'src/c1.ts']);

		fs.rmSync(path.join(repo, 'src/b.ts'));
		await mem.refresh({ force: true });
		expect(links()).toEqual(['src/c1.ts']);
		expect(mem.deps('src/a.ts').external).toContain('./b');

		// A config change moves a link that still resolved.
		write('package.json', '{"imports": {"#c": "./src/c2.ts"}}');
		await mem.refresh({ force: true });
		expect(links()).toEqual(['src/c2.ts']);
		expect(mem.deps('src/c1.ts').usedBy).toEqual([]);
	});
	it('rebuilds from scratch after the file is deleted', async () => {
		await mem.refresh({ force: true });
		mem.close();
		fs.rmSync(path.join(dir, 'state'), { recursive: true });
		mem = new RepoMemory(path.join(dir, 'state', 'm.db'), repo);
		expect((await mem.refresh()).total).toBeGreaterThan(0);
	});
});

describe('repo memory per workspace', () => {
	it('keeps one file per workspace and removes it with the workspace', async () => {
		const engine = new Engine(new Store(path.join(dir, 'wb')), () => {});
		try {
			const project = await engine.project({ path: repo });
			const w = engine.store.state.workspaces.find(
				(x: { projectId: string }) => x.projectId === project.id
			);
			const m = await engine.memory(w.id);
			expect(m.search('verifyWebhook')).toHaveLength(1);
			expect(await engine.memory(w.id)).toBe(m);
			const file = engine.memoryFile(w.id);
			expect(fs.existsSync(file)).toBe(true);
			engine.forgetWorkspaces(new Set([w.id]));
			expect(fs.existsSync(file)).toBe(false);
			expect(engine.memories.size).toBe(0);
		} finally {
			if (engine.changeTimer) clearTimeout(engine.changeTimer);
		}
	});
});
