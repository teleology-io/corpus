/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Checkpoints: what a repository's files looked like at a moment, as a Git tree id. Taken with a
// throwaway index, so the human's staged changes, branch and history are never touched. Ignored
// files are left out, like `git add -A`. Two checkpoints diff like commits: an agent turn's changes
// are the diff from the checkpoint at its start to the one at its end.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const git = async (cwd, args, env = process.env) =>
	(await run('git', args, { cwd, env, timeout: 30000, maxBuffer: 16 * 1024 * 1024 })).stdout;
// Files listed on one turn; the rest are only counted.
const MAX_FILES = 200;

/** `{ root, tree }` for the repository `dir` is in, or null when it isn't in one or Git fails. */
export async function checkpoint(dir) {
	try {
		const root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
		const index = path.resolve(
			root,
			(await git(root, ['rev-parse', '--git-path', 'index'])).trim()
		);
		const tmp = path.join(os.tmpdir(), `wrx-checkpoint-${crypto.randomUUID()}`);
		try {
			// Starting from the real index means Git only rehashes files that changed.
			fs.copyFileSync(index, tmp);
		} catch {
			// A repository with nothing staged yet has no index.
		}
		try {
			const env = { ...process.env, GIT_INDEX_FILE: tmp };
			await git(root, ['add', '-A', '--', '.'], env);
			return { root, tree: (await git(root, ['write-tree'], env)).trim() };
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	} catch {
		return null;
	}
}

/** The patch between two checkpoint trees, for one file or all of them. */
export const checkpointDiff = (root, from, to, file = null) =>
	git(root, ['diff', '--no-renames', from, to, '--', ...(file ? [file] : [])]);

/**
 * What a turn changed, for its message: the start checkpoint (a promise taken when it began) against
 * one taken now. Null when nothing changed or either checkpoint failed; throws when the diff fails.
 */
export async function turnChanges(start) {
	const from = await start;
	if (!from) return null;
	const to = await checkpoint(from.root);
	if (!to) return null;
	if (to.tree === from.tree) return null;
	const out = await git(from.root, ['diff', '--numstat', '--no-renames', '-z', from.tree, to.tree]);
	// `added\tremoved\tpath`, with - for both counts on a binary file.
	const files = out
		.split('\0')
		.filter(Boolean)
		.map((line) => {
			const [added, removed, ...file] = line.split('\t');
			return {
				path: file.join('\t'),
				added: added === '-' ? null : Number(added),
				removed: removed === '-' ? null : Number(removed)
			};
		});
	if (!files.length) return null;
	return {
		root: from.root,
		from: from.tree,
		to: to.tree,
		files: files.slice(0, MAX_FILES),
		more: Math.max(0, files.length - MAX_FILES)
	};
}
