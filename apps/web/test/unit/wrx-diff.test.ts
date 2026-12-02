import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, Store } from '../../src/lib/server/wrx/core.js';

let dir: string;
let repo: string;
let engine: Engine;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-diff-')));
	repo = path.join(dir, 'repo');
	fs.mkdirSync(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 't@example.com');
	git(repo, 'config', 'user.name', 'T');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'init');
	engine = new Engine(new Store(path.join(dir, 'state')), () => {});
});
afterEach(() => {
	if (engine.changeTimer) clearTimeout(engine.changeTimer);
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('working changes', () => {
	it('includes new files as added, except for the commit message writer', async () => {
		await engine.project({ path: repo });
		const [w] = engine.store.state.workspaces;
		fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
		fs.writeFileSync(path.join(repo, 'new.txt'), 'fresh\n');
		const { diff } = await engine.diff(w.id);
		expect(diff).toContain('+two');
		expect(diff).toContain('+++ b/new.txt');
		expect(diff).toContain('+fresh');
		const ctx = await engine.diff(w.id, null, { untracked: false });
		expect(ctx.diff).not.toContain('new.txt');
	});

	it("shows another worktree's changes and refuses folders outside the workspace", async () => {
		await engine.project({ path: repo });
		const [w] = engine.store.state.workspaces;
		const wt = path.join(dir, 'wt');
		git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt);
		fs.writeFileSync(path.join(wt, 'a.txt'), 'worktree edit\n');
		expect((await engine.diff(w.id, wt)).diff).toContain('+worktree edit');
		expect((await engine.diff(w.id)).diff).toBe('');
		await expect(engine.diff(w.id, dir)).rejects.toThrow(/Not a checkout/);
	});

	it('follows worktrees of repositories inside a plain folder workspace', async () => {
		// `dir` holds `repo` but isn't a repository, like ~/Desktop/repo holding several projects.
		await engine.project({ path: dir });
		const w = engine.store.state.workspaces.find((x) => x.path === dir);
		const wt = path.join(dir, 'repo-feature');
		git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt);
		fs.writeFileSync(path.join(wt, 'a.txt'), 'worktree edit\n');
		const { roots } = await engine.fileRoots(w.id);
		expect(roots.map((r) => r.path)).toEqual(expect.arrayContaining([dir, repo, wt]));
		expect((await engine.diff(w.id, wt)).diff).toContain('+worktree edit');
	});
});
