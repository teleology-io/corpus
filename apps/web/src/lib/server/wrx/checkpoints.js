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
// `gitDir` is set for a folder that isn't under Git, which is checkpointed into a private repository.
const git = async (cwd, args, gitDir = null, env = {}) =>
	(
		await run('git', args, {
			cwd,
			env: { ...process.env, ...(gitDir && { GIT_DIR: gitDir, GIT_WORK_TREE: cwd }), ...env },
			timeout: 30000,
			maxBuffer: 16 * 1024 * 1024
		})
	).stdout;
// Files listed on one turn; the rest are only counted.
const MAX_FILES = 200;
// Left out of a folder without Git, which has no .gitignore saying so.
const UNTRACKED = [
	'node_modules/',
	'.venv/',
	'venv/',
	'__pycache__/',
	'.cache/',
	'dist/',
	'build/',
	'target/',
	'.next/',
	'.svelte-kit/',
	'.DS_Store'
];

/**
 * `{ root, gitDir, tree }` for the folder `dir`, or null when Git fails. Inside a repository `root`
 * is its top and `gitDir` null. A folder outside one is checkpointed into a private repository of
 * Workbench's own (`gitDir`, under ~/.workbench/checkpoints), so its diffs show all the same; that
 * is skipped for the home folder and /, which would be far too big.
 */
export async function checkpoint(dir) {
	try {
		let root = null;
		let gitDir = null;
		try {
			root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
		} catch {
			root = path.resolve(dir);
			if (root === os.homedir() || root === path.parse(root).root) return null;
			gitDir = path.join(
				process.env.WRX_CHECKPOINTS || path.join(os.homedir(), '.workbench', 'checkpoints'),
				crypto.createHash('sha1').update(root).digest('hex').slice(0, 16)
			);
			if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
				await git(os.tmpdir(), ['init', '--bare', '-q', gitDir]);
				fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), UNTRACKED.join('\n') + '\n');
			}
		}
		const index = gitDir
			? path.join(gitDir, 'index')
			: path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim());
		const tmp = path.join(os.tmpdir(), `wrx-checkpoint-${crypto.randomUUID()}`);
		try {
			// Starting from the last index means Git only rehashes files that changed.
			fs.copyFileSync(index, tmp);
		} catch {
			// A repository with nothing staged yet has no index.
		}
		try {
			const env = { GIT_INDEX_FILE: tmp };
			await git(root, ['add', '-A', '--', '.'], gitDir, env);
			const tree = (await git(root, ['write-tree'], gitDir, env)).trim();
			// Nobody else uses a private repository's index, so the next checkpoint starts from this one.
			if (gitDir) fs.renameSync(tmp, index);
			return { root, gitDir, tree };
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	} catch {
		return null;
	}
}

/** The patch between the two checkpoints of a turn's changes, for one file or all of them. */
export const checkpointDiff = (c, file = null) =>
	git(c.root, ['diff', '--no-renames', c.from, c.to, '--', ...(file ? [file] : [])], c.gitDir);

/**
 * What a turn changed, for its message: the start checkpoint (a promise taken when it began) against
 * one taken now. Null when nothing changed or either checkpoint failed; throws when the diff fails.
 */
export async function turnChanges(start) {
	const from = await start;
	if (!from) return null;
	const to = await checkpoint(from.root);
	// The folder may have been put under Git during the turn; the two trees can't be compared then.
	if (!to || to.gitDir !== from.gitDir || to.tree === from.tree) return null;
	const out = await git(
		from.root,
		['diff', '--numstat', '--no-renames', '-z', from.tree, to.tree],
		from.gitDir
	);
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
		gitDir: from.gitDir,
		from: from.tree,
		to: to.tree,
		files: files.slice(0, MAX_FILES),
		more: Math.max(0, files.length - MAX_FILES)
	};
}
