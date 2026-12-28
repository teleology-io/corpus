import { error } from '@sveltejs/kit';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, requireCtx } from '#lib/server/ctx.js';
import { AUTO_UPDATE_OFF, LAUNCHER, LINUX_SCRIPT, LOCAL, ROOT } from '#lib/server/local-install.js';
import { workbenchAllowed } from '#lib/server/wrx/access.js';

/**
 * "Start Corpus when this computer starts": runs `make dev` at login so nobody has to open a
 * terminal, via the OS's own per-user login mechanism. macOS: a launchd LaunchAgent. Linux: an
 * XDG autostart entry (desktop sessions) calling a script. Windows: a .cmd in the Startup folder.
 * Before starting it fast-forwards a clean `master` to origin/master, unless auto-update is off.
 * The launcher file existing is the whole state. Turning it on or off never starts or stops the
 * server that's running now. Only for a local `make dev`.
 */
const HOME = homedir();

function guard(locals: App.Locals) {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Not allowed');
	return LOCAL && !!LAUNCHER;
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
	// Docker is needed only for CORPUS_DB=docker, or once so the first `make dev` can copy the old
	// Docker database into the bundled Postgres (scripts/postgres.mjs). After that it's skipped.
	const docker = process.env.CORPUS_DB === 'docker';
	const copied = path.join(ROOT, '.corpus/postgres/PG_VERSION');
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
					...(docker
						? ['set CORPUS_DB=docker']
						: [`if exist "${copied}" goto run`, 'where docker >nul 2>&1 || goto run']),
					'start "" "%ProgramFiles%\\Docker\\Docker\\Docker Desktop.exe"',
					'set /a n=0',
					':docker',
					'docker info >nul 2>&1 && goto run',
					'set /a n+=1',
					'if %n% lss 90 (timeout /t 2 /nobreak >nul & goto docker)',
					':run',
					`start "" /min powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 150;$i++){try{Invoke-WebRequest -UseBasicParsing '${url.origin}' | Out-Null; Start-Process '${app}'; break}catch{Start-Sleep 2}}"`,
					`cd /d "${ROOT}"`,
					'set CORPUS_AUTOSTART=1',
					// Same rules as the posix script: clean master, nothing unpushed, else skip.
					`if exist "${AUTO_UPDATE_OFF}" goto start`,
					"for /f %%s in ('git status --porcelain --untracked-files^=no') do goto start",
					'for /f %%b in (\'git rev-parse --abbrev-ref HEAD\') do if not "%%b"=="master" goto start',
					'git fetch -q origin master || goto start',
					'for /f %%n in (\'git rev-list --count origin/master..HEAD\') do if not "%%n"=="0" goto start',
					`git merge --ff-only -q origin/master >> "${log}" 2>&1`,
					':start',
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
		// Docker (when needed) must be up before `make dev` runs, and the browser opens once the app answers.
		const startDocker = [
			mac
				? 'open -ga Docker'
				: 'docker info >/dev/null 2>&1 || systemctl --user start docker-desktop 2>/dev/null',
			'for i in {1..90}; do docker info >/dev/null 2>&1 && break; sleep 2; done'
		].join('; ');
		const script = [
			`mkdir -p ${q(path.dirname(log))}; exec >>${q(log)} 2>&1`,
			`export PATH=${q(PATH)}`,
			docker
				? `export CORPUS_DB=docker; ${startDocker}`
				: `if [ ! -e ${q(copied)} ] && command -v docker >/dev/null; then ${startDocker}; fi`,
			`(for i in {1..150}; do curl -s -o /dev/null ${q(url.origin)} && { ${mac ? 'open' : 'xdg-open'} ${q(app)}; break; }; sleep 2; done) &`,
			`cd ${q(ROOT)} || exit 1`,
			// Tells the server the login item started it, so Update now can restart it.
			'export CORPUS_AUTOSTART=1',
			// Fast-forward only a clean master with nothing unpushed; a failed fetch just skips it.
			`if [ ! -e ${q(AUTO_UPDATE_OFF)} ] && [ -z "$(git status --porcelain --untracked-files=no)" ] && [ "$(git rev-parse --abbrev-ref HEAD)" = master ] && git fetch -q origin master && [ "$(git rev-list --count origin/master..HEAD)" = 0 ]; then git merge --ff-only -q origin/master; fi`,
			// Linux: its own process group, so Update now can stop the whole tree to restart it.
			mac ? 'exec make dev' : 'command -v setsid >/dev/null && exec setsid make dev\nexec make dev'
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
