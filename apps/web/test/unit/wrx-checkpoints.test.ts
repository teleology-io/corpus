import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkpoint, checkpointDiff, turnChanges } from '../../src/lib/server/wrx/checkpoints.js';

describe('checkpoints', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-checkpoints-'));
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
	git('init', '-q');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
	fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
	git('add', '-A');
	git('commit', '-qm', 'start');

	it("records a turn's edits, new files included, without touching the index", async () => {
		fs.writeFileSync(path.join(dir, 'staged.txt'), 'mine\n');
		git('add', 'staged.txt');
		const before = checkpoint(dir);
		await before;
		fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n2\nthree\n');
		fs.writeFileSync(path.join(dir, 'new.txt'), 'hello\n');
		fs.writeFileSync(path.join(dir, 'ignored.txt'), 'secret\n');
		const c = (await turnChanges(before))!;
		expect(c.files).toEqual([
			{ path: 'a.txt', added: 2, removed: 1 },
			{ path: 'new.txt', added: 1, removed: 0 }
		]);
		expect(await checkpointDiff(c, 'new.txt')).toMatch(/\+hello/);
		// The human's staging is as they left it.
		expect(git('diff', '--cached', '--name-only').trim()).toBe('staged.txt');
	});

	it('is null when nothing changed', async () => {
		expect(await turnChanges(checkpoint(dir))).toBeNull();
	});

	it('tracks a folder without Git in a private repository', async () => {
		const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-plain-'));
		const shadows = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-shadows-'));
		process.env.WRX_CHECKPOINTS = shadows;
		try {
			fs.writeFileSync(path.join(plain, 'a.txt'), 'one\n');
			fs.mkdirSync(path.join(plain, 'node_modules'));
			const before = checkpoint(plain);
			expect((await before)!.gitDir).toContain(shadows);
			fs.writeFileSync(path.join(plain, 'a.txt'), 'one\ntwo\n');
			fs.writeFileSync(path.join(plain, 'node_modules', 'dep.js'), 'x\n');
			const c = (await turnChanges(before))!;
			expect(c.files).toEqual([{ path: 'a.txt', added: 1, removed: 0 }]);
			expect(await checkpointDiff(c, 'a.txt')).toMatch(/\+two/);
			// The folder itself gets no .git.
			expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
			expect(await checkpoint(os.homedir())).toBeNull();
		} finally {
			delete process.env.WRX_CHECKPOINTS;
			fs.rmSync(plain, { recursive: true, force: true });
			fs.rmSync(shadows, { recursive: true, force: true });
		}
	});
});
