// @ts-nocheck — files.js is plain JS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { deleteFile } from '../../src/lib/server/wrx/files.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-delete-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-delete-out-'));
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(outside, { recursive: true, force: true });
});

describe('deleteFile', () => {
	it('deletes a file in the workspace', () => {
		fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
		fs.writeFileSync(path.join(root, 'sub', 'a.png'), 'x');
		expect(deleteFile(root, 'sub/a.png')).toEqual({ path: 'sub/a.png' });
		expect(fs.existsSync(path.join(root, 'sub', 'a.png'))).toBe(false);
	});
	it('refuses folders, .git, missing files and paths outside the workspace', () => {
		fs.mkdirSync(path.join(root, 'dir'), { recursive: true });
		fs.mkdirSync(path.join(root, '.git'), { recursive: true });
		fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref');
		fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
		expect(() => deleteFile(root, 'dir')).toThrow(/Folders/);
		expect(() => deleteFile(root, '.git/HEAD')).toThrow(/\.git/);
		expect(() => deleteFile(root, 'nope.txt')).toThrow();
		expect(() => deleteFile(root, `../${path.basename(outside)}/keep.txt`)).toThrow(/outside/);
		expect(() => deleteFile(root, '')).toThrow();
		expect(fs.existsSync(path.join(root, '.git', 'HEAD'))).toBe(true);
		expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
	});
	it('removes a symlink itself, not the file it points to', () => {
		fs.writeFileSync(path.join(outside, 'target.txt'), 'keep');
		fs.symlinkSync(path.join(outside, 'target.txt'), path.join(root, 'link.txt'));
		deleteFile(root, 'link.txt');
		expect(fs.existsSync(path.join(root, 'link.txt'))).toBe(false);
		expect(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8')).toBe('keep');
	});
});
