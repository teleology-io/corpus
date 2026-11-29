import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, Store } from '../../src/lib/server/wrx/core.js';
import {
	estimateTokens,
	factLine,
	ProjectMemory,
	secretIn
} from '../../src/lib/server/wrx/project-memory.js';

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
			maxTokens: estimateTokens(factLine(mem.get('wa', pinned.id))) + 1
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
	it("doesn't let one worktree's replacement hide a project-wide fact from another", () => {
		const shared = mem.remember('wa', fact({ text: 'Deploys go through the staging branch.' }));
		mem.setScope('wa', shared.id, true);
		const local = mem.remember(
			'wa',
			fact({ text: 'Deploys on this branch go straight to prod.', replaces: shared.id })
		);
		expect(mem.recall('wa', 'deploys').map((f) => f.id)).toEqual([local.id]);
		expect(mem.recall('wb', 'deploys').map((f) => f.id)).toEqual([shared.id]);
		expect(mem.list('wb')[0]).not.toHaveProperty('replacedBy');
		expect(mem.brief('wb', 'deploys').map((f) => f.id)).toEqual([shared.id]);
	});
	it('orders pinned facts by relevance and keeps agents off project-wide deletes', () => {
		const a = mem.remember('wa', fact({ text: 'Calendar colours default to blue.' }));
		const b = mem.remember('wa', fact({ text: 'The repo index lives in SQLite.' }));
		mem.setPinned('wa', a.id, true);
		mem.setPinned('wa', b.id, true);
		expect(mem.brief('wa', 'repo index').map((f) => f.id)).toEqual([b.id, a.id]);
		mem.setScope('wa', a.id, true);
		expect(() => mem.delete('wa', a.id, { ownOnly: true })).toThrow(/only the human/);
		expect(mem.delete('wa', b.id, { ownOnly: true })).toEqual({ deleted: b.id });
		expect(mem.delete('wa', a.id)).toEqual({ deleted: a.id });
	});
	it('links only stated instructions to the human message', () => {
		const told = mem.remember('wa', fact({ confidence: 'instruction', sourceMessage: 'm1' }));
		const found = mem.remember('wa', fact({ sourceMessage: 'm1' }));
		expect(told.source.promptedBy).toBe('m1');
		expect(found.source).not.toHaveProperty('promptedBy');
		expect(() =>
			mem.remember('wa', fact({ files: [{ path: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }] }))
		).toThrow(/secret/);
		expect(estimateTokens('日本語')).toBe(3);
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
			const member = {
				id: 'm',
				name: 'claude',
				handle: 'claude',
				provider: 'claude',
				mode: 'assess'
			};
			const chat = {
				title: 'streams',
				leadId: 'm',
				members: [member],
				messages: [{ id: '1', role: 'user', text: 'why does state stream?' }]
			};
			const prompt = (on: boolean) =>
				engine.prompt({ ...chat, memory: on }, member, { by: 'you' }, w, null);
			expect(prompt(true)).toContain(`#${f.id} gotcha`);
			expect((member as { memoryInjected?: number[] }).memoryInjected).toEqual([f.id]);
			expect(prompt(false)).not.toContain('Project memory');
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
