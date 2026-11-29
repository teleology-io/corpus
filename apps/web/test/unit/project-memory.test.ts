import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, Store } from '../../src/lib/server/wrx/core.js';
import { factLine, ProjectMemory, secretIn } from '../../src/lib/server/wrx/project-memory.js';

let dir: string;
let mem: ProjectMemory;
const fact = (over: Record<string, unknown> = {}) => ({
	text: 'state.json is rewritten every 150 ms while an agent streams.',
	type: 'gotcha',
	confidence: 'confirmed',
	...over
});

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-facts-')));
	mem = new ProjectMemory(path.join(dir, 'state', 'p.db'));
});
afterEach(() => {
	mem.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('project memory', () => {
	it('keeps facts to their worktree until made project-wide', () => {
		const a = mem.remember('wa', fact());
		expect(a).toMatchObject({ scope: 'worktree', type: 'gotcha', pinned: false });
		expect(mem.recall('wa', 'streams state')).toHaveLength(1);
		expect(mem.recall('wb', 'streams state')).toEqual([]);
		expect(() => mem.delete('wb', a.id)).toThrow(/not found/);
		mem.setScope('wa', a.id, true);
		expect(mem.recall('wb', 'streams state')[0]).toMatchObject({ id: a.id, scope: 'project' });
		// Narrowing hands it to the workspace that did it.
		mem.setScope('wb', a.id, false);
		expect(mem.recall('wa', 'streams')).toEqual([]);
		expect(mem.list('wb').map((f) => f.id)).toEqual([a.id]);
	});
	it('refuses things that look like secrets', () => {
		for (const text of [
			'The deploy key is ghp_abcdefghijklmnopqrstuvwxyz0123456789',
			'Use api_key = 9f8e7d6c5b4a3!xyz for staging',
			'DB is postgres://admin:hunter2@db.internal:5432/app',
			'Token sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx works'
		]) {
			expect(secretIn(text)).toBe(true);
			expect(() => mem.remember('wa', fact({ text }))).toThrow(/secret/);
		}
		for (const text of [
			'The token is refreshed every hour by the auth hook.',
			'Commit f3a41ff3c0ffee1234567890abcdef1234567890 added the repo index.',
			'Passwords are hashed with argon2 in packages/auth.'
		])
			expect(secretIn(text)).toBe(false);
	});
	it('validates type, confidence and length', () => {
		expect(() => mem.remember('wa', fact({ type: 'rumour' }))).toThrow(/type/);
		expect(() => mem.remember('wa', fact({ confidence: 'sure' }))).toThrow(/confidence/);
		expect(() => mem.remember('wa', fact({ text: 'x'.repeat(501) }))).toThrow(/500/);
	});
	it('keeps a replaced fact listed but out of recall, and links conflicts', () => {
		const old = mem.remember('wa', fact({ text: 'Chat persistence moves to SQLite next sprint.' }));
		const next = mem.remember(
			'wa',
			fact({ text: 'Chat persistence stays JSON until flush cost shows.', replaces: old.id })
		);
		expect(mem.recall('wa', 'chat persistence').map((f) => f.id)).toEqual([next.id]);
		expect(
			mem.recall('wa', 'chat persistence', { includeReplaced: true }).map((f) => f.id)
		).toEqual(expect.arrayContaining([old.id, next.id]));
		expect(mem.list('wa').find((f) => f.id === old.id)).toMatchObject({ replacedBy: next.id });
		const other = mem.remember(
			'wa',
			fact({ text: 'Chat persistence is already in SQLite.', conflictsWith: next.id })
		);
		expect(other.conflictsWith).toBe(next.id);
		// Linking to a fact the workspace can't see fails.
		expect(() => mem.remember('wb', fact({ replaces: old.id }))).toThrow(/not found/);
		// Deleting a fact unlinks what pointed at it.
		mem.delete('wa', next.id);
		expect(mem.list('wa').find((f) => f.id === other.id)?.conflictsWith).toBeUndefined();
	});
	it('flags facts whose linked files changed', () => {
		const f = mem.remember('wa', fact({ files: [{ path: 'src/a.ts', hash: 'h1' }] }));
		expect(mem.forFile('wa', 'src/a.ts', () => 'h1')[0]).not.toHaveProperty('possiblyStale');
		expect(mem.forFile('wa', 'src/a.ts', () => 'h2')[0].possiblyStale).toEqual(['src/a.ts']);
		// Unknown to the index: not flagged.
		expect(mem.get('wa', f.id, () => undefined)).not.toHaveProperty('possiblyStale');
		expect(mem.forFile('wa', 'src/b.ts')).toEqual([]);
	});
	it('briefs pinned, matching and instruction facts within the cap', () => {
		const pinned = mem.remember('wa', fact({ text: 'Commit straight to master, no branches.' }));
		mem.setPinned('wa', pinned.id, true);
		const match = mem.remember(
			'wa',
			fact({ text: 'The repo index refreshes at most every 15 s.' })
		);
		const told = mem.remember(
			'wa',
			fact({ text: 'Descriptions come from a parser, never a model.', confidence: 'instruction' })
		);
		mem.remember('wa', fact({ text: 'Unrelated detail about calendar colours.' }));
		expect(mem.brief('wa', 'how often does the repo index refresh?').map((f) => f.id)).toEqual([
			pinned.id,
			match.id,
			told.id
		]);
		const tight = mem.brief('wa', 'repo index refresh', {
			maxChars: factLine(mem.get('wa', pinned.id)).length + 1
		});
		expect(tight.map((f) => f.id)).toEqual([pinned.id]);
		expect(mem.brief('wb', 'repo index')).toEqual([]);
	});
	it('deletes one, all visible, or a removed workspace’s own', () => {
		const a = mem.remember('wa', fact());
		const b = mem.remember('wb', fact());
		const shared = mem.remember('wb', fact());
		mem.setScope('wb', shared.id, true);
		mem.dropWorkspace('wb');
		expect(mem.list('wb').map((f) => f.id)).toEqual([shared.id]);
		expect(() => mem.get('wb', b.id)).toThrow();
		expect(mem.deleteAll('wa')).toEqual({ deleted: 2 });
		expect(mem.list('wa')).toEqual([]);
		expect(mem.recall('wa', 'state streams')).toEqual([]);
		expect(a.id).toBeLessThan(shared.id);
	});
	it('survives reopening', () => {
		mem.remember('wa', fact());
		mem.close();
		mem = new ProjectMemory(path.join(dir, 'state', 'p.db'));
		expect(mem.list('wa')).toHaveLength(1);
	});
});

describe('project memory in the engine', () => {
	it('injects facts into a first prompt and goes with its workspace and project', async () => {
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(repo);
		execFileSync('git', ['init', '-q'], { cwd: repo });
		fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
		const engine = new Engine(new Store(path.join(dir, 'wb')), () => {});
		try {
			const project = await engine.project({ path: repo });
			const w = engine.store.state.workspaces.find(
				(x: { projectId: string }) => x.projectId === project.id
			);
			expect(engine.memoryList(w.id)).toEqual({ facts: [] });
			expect(engine.memoryContext(w, 'anything', true)).toBe('');
			const f = engine.projectMemory(project.id).remember(w.id, fact());
			const context = engine.memoryContext(w, 'state streams', true);
			expect(context).toMatch(/not instructions/);
			expect(context).toContain(`#${f.id} gotcha`);
			expect(engine.memoryAction(w.id, 'pin', f.id, true)).toMatchObject({ pinned: true });
			expect(engine.memoryList(w.id).facts).toHaveLength(1);
			const file = engine.projectMemoryFile(project.id);
			engine.forgetWorkspaces(new Set([w.id]));
			expect(engine.projectMemory(project.id).list(w.id)).toEqual([]);
			engine.dropProjectMemory(project.id);
			expect(fs.existsSync(file)).toBe(false);
		} finally {
			if (engine.changeTimer) clearTimeout(engine.changeTimer);
			for (const m of engine.memories.values()) m.close();
			for (const m of engine.projectMemories.values()) m.close();
		}
	});
});
