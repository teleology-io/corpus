// @ts-nocheck — files.js is plain JS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readFilePreview, saveFile } from '../../src/lib/server/wrx/files.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-save-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('saveFile', () => {
	it('writes when the file is unchanged since it was read', () => {
		fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
		const { hash } = readFilePreview(root, 'a.txt');
		const next = saveFile(root, 'a.txt', 'two\n', hash);
		expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('two\n');
		expect(next.text).toBe('two\n');
		expect(next.hash).not.toBe(hash);
	});
	it('refuses when the file changed since it was read', () => {
		fs.writeFileSync(path.join(root, 'b.txt'), 'one\n');
		const { hash } = readFilePreview(root, 'b.txt');
		fs.writeFileSync(path.join(root, 'b.txt'), 'agent edit\n');
		expect(() => saveFile(root, 'b.txt', 'mine\n', hash)).toThrow(/changed since you opened it/);
		expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('agent edit\n');
	});
	it('refuses paths outside the root and missing hashes', () => {
		fs.writeFileSync(path.join(root, 'c.txt'), 'x');
		expect(() => saveFile(root, '../escape.txt', 'x', 'h')).toThrow();
		expect(() => saveFile(root, 'c.txt', 'y', undefined)).toThrow(/changed since/);
	});
});
