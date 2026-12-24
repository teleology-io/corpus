import { dev } from '$app/env';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * A local `make dev` install: the checkout it runs from, its start-at-login launcher and its
 * self-update. Hosted builds have none of this.
 */
const HOME = homedir();
// `pnpm --filter web dev` runs Vite from apps/web, so the repo root is two levels up.
export const ROOT = path.resolve(process.cwd(), '../..');
export const LOCAL = dev && existsSync(path.join(ROOT, 'Makefile'));

/** The OS's own per-user login item (launchd agent, XDG autostart entry, Startup folder). */
export const LAUNCHER = {
	darwin: path.join(HOME, 'Library/LaunchAgents/dev.corpus.autostart.plist'),
	linux: path.join(
		process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'),
		'autostart/corpus.desktop'
	),
	win32: path.join(
		process.env.APPDATA || path.join(HOME, 'AppData/Roaming'),
		'Microsoft/Windows/Start Menu/Programs/Startup/Corpus.cmd'
	)
}[process.platform as string];
const DATA = path.join(
	process.platform === 'win32'
		? process.env.LOCALAPPDATA || path.join(HOME, 'AppData/Local')
		: process.env.XDG_DATA_HOME || path.join(HOME, '.local/share'),
	'corpus'
);
// Linux keeps the login script here, since a .desktop Exec line can't hold one.
export const LINUX_SCRIPT = path.join(DATA, 'autostart.sh');
/** Present = don't update at login. Absent (the default) = update automatically. */
export const AUTO_UPDATE_OFF = path.join(DATA, 'auto-update-off');

const run = promisify(execFile);
const git = async (...args: string[]) =>
	(await run('git', args, { cwd: ROOT, timeout: 60_000 })).stdout.trim();

export interface UpdateStatus {
	head: string;
	remote: string;
	behind: number;
	commits: string[];
	/** Why an update can't be applied here, if it can't. */
	blocked: string | null;
	auto: boolean;
	error?: string;
}

/**
 * Fetch origin/master and compare. Only a clean `master` with nothing unpushed can update, so a
 * developer's own work is never touched (the same rules as the login script).
 */
export async function updateStatus(): Promise<UpdateStatus> {
	const auto = !existsSync(AUTO_UPDATE_OFF);
	const head = await git('rev-parse', '--short', 'HEAD');
	try {
		await git('fetch', '-q', 'origin', 'master');
	} catch (e) {
		const msg = String((e as { stderr?: string }).stderr || (e as Error).message).trim();
		return {
			head,
			remote: '',
			behind: 0,
			commits: [],
			blocked: null,
			auto,
			error: `Couldn’t reach origin: ${msg}`
		};
	}
	const [remote, behind, ahead, branch, dirty, log] = await Promise.all([
		git('rev-parse', '--short', 'origin/master'),
		git('rev-list', '--count', 'HEAD..origin/master'),
		git('rev-list', '--count', 'origin/master..HEAD'),
		git('rev-parse', '--abbrev-ref', 'HEAD'),
		git('status', '--porcelain', '--untracked-files=no'),
		git('log', '--format=%h %s', '-20', 'HEAD..origin/master')
	]);
	const blocked =
		branch !== 'master'
			? `on branch ${branch}, not master`
			: dirty
				? 'the checkout has uncommitted changes'
				: Number(ahead)
					? `${ahead} local commit${ahead === '1' ? '' : 's'} not on origin`
					: null;
	return {
		head,
		remote,
		behind: Number(behind),
		commits: log ? log.split('\n') : [],
		blocked,
		auto
	};
}
