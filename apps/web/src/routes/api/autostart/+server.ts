import { error } from '@sveltejs/kit';
import { dev } from '$app/env';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, requireCtx } from '#lib/server/ctx.js';
import { workbenchAllowed } from '#lib/server/wrx/access.js';

/**
 * "Start Corpus when this Mac starts": a launchd LaunchAgent that runs `make dev` at login, so
 * nobody has to open a terminal. Only for a local `make dev` on macOS; the plist file existing is
 * the whole state. Turning it on or off never starts or stops the server that's running now.
 */
const PLIST = path.join(homedir(), 'Library/LaunchAgents/dev.corpus.autostart.plist');
// `pnpm --filter web dev` runs Vite from apps/web, so the repo root is two levels up.
const ROOT = path.resolve(process.cwd(), '../..');

function guard(locals: App.Locals) {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Not allowed');
	return dev && process.platform === 'darwin' && existsSync(path.join(ROOT, 'Makefile'));
}

export const GET: RequestHandler = async ({ locals }) => {
	const supported = guard(locals);
	return Response.json({ supported, on: supported && existsSync(PLIST) });
};

export const PUT: RequestHandler = async ({ locals, request, url }) => {
	if (!guard(locals)) error(400, 'Start at login works only for a local `make dev` on macOS');
	const { on } = await body(request, z.object({ on: z.boolean() }));
	if (!on) {
		await rm(PLIST, { force: true });
		return Response.json({ supported: true, on: false });
	}
	const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
	const app = `${url.origin}/workbench`;
	// Docker must be up before `make dev`'s checks run, and the browser opens once the app answers.
	const script = [
		'open -ga Docker',
		'for i in {1..90}; do docker info >/dev/null 2>&1 && break; sleep 2; done',
		`(for i in {1..150}; do curl -s -o /dev/null ${q(url.origin)} && { open ${q(app)}; break; }; sleep 2; done) &`,
		`cd ${q(ROOT)} && exec make dev`
	].join('\n');
	const x = (s: string) =>
		s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	const log = path.join(homedir(), 'Library/Logs/Corpus.log');
	await mkdir(path.dirname(PLIST), { recursive: true });
	// launchd starts jobs with a bare PATH, so keep the one node, pnpm and docker were found on.
	await writeFile(
		PLIST,
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.corpus.autostart</string>
	<key>ProgramArguments</key>
	<array><string>/bin/zsh</string><string>-c</string><string>${x(script)}</string></array>
	<key>EnvironmentVariables</key>
	<dict><key>PATH</key><string>${x(process.env.PATH ?? '/usr/bin:/bin')}</string></dict>
	<key>RunAtLoad</key><true/>
	<key>StandardOutPath</key><string>${x(log)}</string>
	<key>StandardErrorPath</key><string>${x(log)}</string>
</dict>
</plist>
`
	);
	return Response.json({ supported: true, on: true });
};
