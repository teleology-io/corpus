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
 * "Start Corpus when this computer starts": runs `make dev` at login so nobody has to open a
 * terminal, via the OS's own per-user login mechanism. macOS: a launchd LaunchAgent. Linux: an
 * XDG autostart entry (desktop sessions) calling a script. Windows: a .cmd in the Startup folder.
 * The launcher file existing is the whole state. Turning it on or off never starts or stops the
 * server that's running now. Only for a local `make dev`.
 */
const HOME = homedir();
const LAUNCHER = {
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
// Linux keeps the shell script beside its state, since a .desktop Exec line can't hold one.
const LINUX_SCRIPT = path.join(
	process.env.XDG_DATA_HOME || path.join(HOME, '.local/share'),
	'corpus/autostart.sh'
);
// `pnpm --filter web dev` runs Vite from apps/web, so the repo root is two levels up.
const ROOT = path.resolve(process.cwd(), '../..');

function guard(locals: App.Locals) {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Not allowed');
	return dev && !!LAUNCHER && existsSync(path.join(ROOT, 'Makefile'));
}

export const GET: RequestHandler = async ({ locals }) => {
	const supported = guard(locals);
	return Response.json({ supported, on: supported && existsSync(LAUNCHER!) });
};

export const PUT: RequestHandler = async ({ locals, request, url }) => {
	if (!guard(locals)) error(400, 'Start at login works only for a local `make dev`');
	const launcher = LAUNCHER!;
	const { on } = await body(request, z.object({ on: z.boolean() }));
	if (!on) {
		await rm(launcher, { force: true });
		if (process.platform === 'linux') await rm(LINUX_SCRIPT, { force: true });
		return Response.json({ supported: true, on: false });
	}
	const app = `${url.origin}/workbench`;
	// Login sessions start with a bare PATH, so keep the one node, pnpm and docker were found on.
	const PATH = process.env.PATH ?? '';
	// Files to write, launcher last.
	let files: [string, string][];
	if (process.platform === 'win32') {
		const log = path.join(
			process.env.LOCALAPPDATA || path.join(HOME, 'AppData/Local'),
			'Corpus.log'
		);
		files = [
			[
				launcher,
				[
					'@echo off',
					`set "PATH=${PATH}"`,
					'start "" "%ProgramFiles%\\Docker\\Docker\\Docker Desktop.exe"',
					'set /a n=0',
					':docker',
					'docker info >nul 2>&1 && goto run',
					'set /a n+=1',
					'if %n% lss 90 (timeout /t 2 /nobreak >nul & goto docker)',
					':run',
					`start "" /min powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 150;$i++){try{Invoke-WebRequest -UseBasicParsing '${url.origin}' | Out-Null; Start-Process '${app}'; break}catch{Start-Sleep 2}}"`,
					`cd /d "${ROOT}"`,
					`make dev >> "${log}" 2>&1`,
					''
				].join('\r\n')
			]
		];
	} else {
		const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
		const mac = process.platform === 'darwin';
		const log = mac
			? path.join(HOME, 'Library/Logs/Corpus.log')
			: path.join(
					process.env.XDG_STATE_HOME || path.join(HOME, '.local/state'),
					'corpus/autostart.log'
				);
		// Docker must be up before `make dev`'s checks run, and the browser opens once the app answers.
		const script = [
			`mkdir -p ${q(path.dirname(log))}; exec >>${q(log)} 2>&1`,
			`export PATH=${q(PATH)}`,
			mac
				? 'open -ga Docker'
				: 'docker info >/dev/null 2>&1 || systemctl --user start docker-desktop 2>/dev/null',
			'for i in {1..90}; do docker info >/dev/null 2>&1 && break; sleep 2; done',
			`(for i in {1..150}; do curl -s -o /dev/null ${q(url.origin)} && { ${mac ? 'open' : 'xdg-open'} ${q(app)}; break; }; sleep 2; done) &`,
			`cd ${q(ROOT)} && exec make dev`
		].join('\n');
		if (mac) {
			const x = (s: string) =>
				s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
			files = [
				[
					launcher,
					`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.corpus.autostart</string>
	<key>ProgramArguments</key>
	<array><string>/bin/bash</string><string>-c</string><string>${x(script)}</string></array>
	<key>RunAtLoad</key><true/>
</dict>
</plist>
`
				]
			];
		} else {
			// Desktop Exec quoting: inside "…", escape " ` $ \ with a backslash, and % doubles.
			const d = (s: string) => `"${s.replace(/["`$\\]/g, '\\$&').replaceAll('%', '%%')}"`;
			files = [
				[LINUX_SCRIPT, `#!/bin/bash\n${script}\n`],
				[
					launcher,
					`[Desktop Entry]\nType=Application\nName=Corpus\nComment=Start Corpus at login\nExec=/bin/bash ${d(LINUX_SCRIPT)}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`
				]
			];
		}
	}
	for (const [file, content] of files) {
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, content);
	}
	return Response.json({ supported: true, on: true });
};
