import { error } from '@sveltejs/kit';
import { execFile, spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, requireCtx } from '#lib/server/ctx.js';
import {
	AUTO_UPDATE_OFF,
	LINUX_SCRIPT,
	LOCAL,
	ROOT,
	updateStatus
} from '#lib/server/local-install.js';
import { workbenchAllowed } from '#lib/server/wrx/access.js';

/** Self-update for a local `make dev` install: status, the auto-update switch, and Update now. */
function guard(locals: App.Locals) {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Not allowed');
	if (!LOCAL) error(404, 'Updates are only for a local `make dev` install');
}

const run = promisify(execFile);

export const GET: RequestHandler = async ({ locals }) => {
	guard(locals);
	return Response.json({ ...(await updateStatus()), autostarted: !!process.env.CORPUS_AUTOSTART });
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	guard(locals);
	const { auto } = await body(request, z.object({ auto: z.boolean() }));
	if (auto) await rm(AUTO_UPDATE_OFF, { force: true });
	else {
		await mkdir(path.dirname(AUTO_UPDATE_OFF), { recursive: true });
		await writeFile(AUTO_UPDATE_OFF, '');
	}
	return Response.json({ auto });
};

/**
 * Fast-forward to origin/master, then restart when the login item started this server (macOS
 * through launchd, Linux by stopping the script's process group and starting the script again).
 * From a terminal, or on Windows, it can't restart itself, so the reply says to.
 */
export const POST: RequestHandler = async ({ locals }) => {
	guard(locals);
	const status = await updateStatus();
	if (status.error) error(502, status.error);
	if (status.blocked) error(409, `Can’t update: ${status.blocked}`);
	if (!status.behind) return Response.json({ updated: false, restarting: false });
	await run('git', ['merge', '--ff-only', '-q', 'origin/master'], { cwd: ROOT, timeout: 60_000 });
	let command = '';
	if (process.env.CORPUS_AUTOSTART && process.platform === 'darwin')
		command = `sleep 1; launchctl kickstart -k gui/${process.getuid!()}/dev.corpus.autostart`;
	else if (process.env.CORPUS_AUTOSTART && process.platform === 'linux') {
		const pgid = (await run('ps', ['-o', 'pgid=', '-p', String(process.pid)])).stdout.trim();
		// Only a group the login script made with setsid; never a desktop session's group.
		const { stdout: leader } = await run('ps', ['-o', 'args=', '-p', pgid]).catch(() => ({
			stdout: ''
		}));
		if (/^\d+$/.test(pgid) && /\bmake\b/.test(leader))
			command = `sleep 1; kill -TERM -- -${pgid}; for i in {1..30}; do kill -0 -- -${pgid} 2>/dev/null || break; sleep 1; done; exec setsid /bin/bash '${LINUX_SCRIPT.replaceAll("'", `'\\''`)}'`;
	}
	// Detached into its own session so stopping this server's tree doesn't stop the restart.
	if (command) spawn('/bin/bash', ['-c', command], { detached: true, stdio: 'ignore' }).unref();
	return Response.json({ updated: true, restarting: !!command });
};
