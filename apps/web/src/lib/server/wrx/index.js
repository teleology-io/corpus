/* eslint-disable @typescript-eslint/ban-ts-comment, no-empty -- verbatim WRX port */
// @ts-nocheck — ported from WRX server/index.mjs (plain JS).
// Workbench host: one WRX store + engine per Corpus user, served under /api/wrx/*.
// Corpus auth replaces WRX's LAN pairing and per-start CSRF token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { parseAcpAgents } from './acp.js';
import { AGENTS, agentModels, agentStatus, testAgent } from './agent-setup.js';
import { checkpointDiff } from './checkpoints.js';
import { chooseDirectory, listDirectories } from './directories.js';
import { listDirectory, readFilePreview, saveFile, searchFiles, serveRaw } from './files.js';
import {
	Store,
	Engine,
	command,
	agentEnv,
	id,
	now,
	requireText,
	clientChats,
	markSeen,
	repositoryRoot
} from './core.js';
import { and, eq, isNull } from 'drizzle-orm';
import { db, optionalEnv, schema } from '@corpus/db';
import { searchRank } from '../search-matching.js';
import { Terminals } from './terminal.js';
import { hasState } from './state-db.js';
import { discoverCommands } from './discover.js';
import {
	ACTIONS,
	CONDITIONS,
	DEFAULT_TIMEOUT_MINUTES,
	MAX_TIMEOUT_MINUTES,
	automationLog,
	cronNext,
	readRuns,
	runAutomation,
	stopAutomation
} from './automations.js';

const root = path.resolve(process.env.WRX_DATA || '.wrx');
const machine = { id: os.hostname(), name: os.hostname() };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Survives Vite HMR re-imports in dev so running agents and SSE clients aren't orphaned.
const hosts = (globalThis.__wrxHosts ??= new Map());
// The terminal Settings → Set up agents installs and signs in with; it isn't a workspace's.
const SETUP_TERMINAL = 'agent-setup';

function lockDirectory(directory) {
	const lock = path.join(directory, 'server.lock');
	if (fs.existsSync(lock)) {
		const previous = Number(fs.readFileSync(lock, 'utf8'));
		let alive = previous !== process.pid && Number.isInteger(previous) && previous > 0;
		if (alive) {
			try {
				process.kill(previous, 0);
			} catch (error) {
				if (error.code === 'ESRCH') alive = false;
			}
		}
		// A crash leaves the lock behind and its PID is soon reused, so on Linux it only counts while
		// that PID is a Node process (argv[0] in /proc; no entry there means it's gone). Without /proc
		// (macOS, Windows) the PID check above stands.
		if (alive && fs.existsSync('/proc/self'))
			try {
				const argv0 = fs.readFileSync(`/proc/${previous}/cmdline`, 'utf8').split('\0')[0];
				alive = path.basename(argv0).startsWith('node');
			} catch (error) {
				if (error.code === 'ENOENT') alive = false;
			}
		if (alive) throw new Error(`Another Workbench host is using ${directory} (PID ${previous})`);
	}
	fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
	process.once('exit', () => {
		try {
			if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock);
		} catch {}
	});
}

const userDirectory = (userId) => path.join(root, String(userId).replace(/[^\w-]/g, '_'));

export function host(userId) {
	let h = hosts.get(userId);
	if (h) {
		h.terminals ??= new Terminals(); // a host from before an HMR reload that added terminals
		return h;
	}
	const directory = userDirectory(userId);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	lockDirectory(directory);
	const store = new Store(directory);
	const clients = new Set();
	const engine = new Engine(store, () => {
		for (const send of clients) send('event: change\ndata: {}\n\n');
	});
	// Agents run on this machine, so a separate address can be set when PUBLIC_APP_URL isn't reachable here.
	engine.mcpUrl = new URL(
		'/api/mcp',
		optionalEnv('CORPUS_MCP_URL') ?? optionalEnv('PUBLIC_APP_URL') ?? 'http://localhost:2222'
	).href;
	h = { directory, store, engine, clients, terminals: new Terminals() };
	hosts.set(userId, h);
	void probeRuntimes();
	// Agents run detached in their own process groups; stop them with the server.
	process.once('exit', () => {
		for (const chatId of new Set([...engine.running.values()].map((r) => r.chatId)))
			try {
				engine.cancel(chatId);
			} catch {}
		engine.stopCommands();
		engine.stopSessions();
		h.terminals.closeAll();
	});
	return h;
}

/** The repositories in the user's Workbench projects, for Conductor's repository list. */
export async function workbenchRepos(userId) {
	if (!hosts.has(userId) && !hasState(userDirectory(userId))) return [];
	const found = [];
	for (const p of host(userId).store.state.projects) {
		// A plain-folder project of several clones offers each clone.
		if (!p.folder) found.push({ path: p.path, name: p.name });
		else if (fs.existsSync(p.path)) found.push(...(await conductorRepos(p.path).catch(() => [])));
	}
	return found;
}

/**
 * Every workbench task for a user, labelled with its project and workspace, for the Corpus
 * dashboard. Users who never opened the workbench get [] without creating any state.
 * @returns {import('#lib/types.js').WorkbenchTaskDTO[]}
 */
export function workbenchTasks(userId) {
	if (!hosts.has(userId) && !hasState(userDirectory(userId))) return [];
	const { projects, workspaces, tasks } = host(userId).store.state;
	return tasks.map((t) => {
		const w = workspaces.find((x) => x.id === t.workspaceId);
		return {
			id: t.id,
			title: t.title,
			status: t.status,
			createdAt: t.createdAt,
			completedAt: t.completedAt ?? null,
			workspaceId: t.workspaceId,
			workspace: w?.name ?? null,
			project: projects.find((p) => p.id === w?.projectId)?.name ?? null
		};
	});
}

// The steps of a Workbench task from before tasks became Conductor tickets, set by hand from the dashboard.
export const TASK_STEPS = ['todo', 'plan', 'build', 'review', 'pr', 'done'];
export const taskStatus = (step) => (step === 'todo' ? 'todo' : step === 'done' ? 'done' : 'doing');

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const githubRepo = (remoteUrl) =>
	/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remoteUrl.trim())?.[1] ?? null;

/**
 * Read-only Workbench activity in [from, to) for the standup: agent threads with turns in the
 * window (and exact GitHub PR URLs they mention), the user's own commits per repository, and
 * tasks. Never starts agents or changes state. Users who never opened the workbench get nothing.
 * @param {string} userId
 * @param {Date} from
 * @param {Date} to
 */
export async function workbenchActivity(userId, from, to) {
	const empty = { threads: [], commits: [], tasks: [] };
	if (!hosts.has(userId) && !hasState(userDirectory(userId))) return empty;
	const { projects, workspaces, chats } = host(userId).store.state;
	const inWindow = (at) => !!at && at >= from.toISOString() && at < to.toISOString();
	const label = (wid) => {
		const w = workspaces.find((x) => x.id === wid);
		return {
			workspace: w?.name ?? null,
			project: projects.find((p) => p.id === w?.projectId)?.name ?? null
		};
	};
	const link = (params) => `/workbench?${new URLSearchParams(params)}`;

	const threads = [];
	for (const c of chats) {
		const turns = c.messages.filter((m) => m.role === 'agent' && inWindow(m.at));
		if (!turns.length) continue;
		const last = c.messages.filter((m) => m.role === 'agent').at(-1);
		const prUrls = new Set();
		for (const m of c.messages)
			if (inWindow(m.at) && m.text) for (const u of m.text.match(PR_URL) ?? []) prUrls.add(u);
		threads.push({
			id: c.id,
			title: c.title || 'Untitled thread',
			workspaceId: c.workspaceId,
			...label(c.workspaceId),
			url: link({ workspace: c.workspaceId, tab: 'agents', chat: c.id }),
			turns: turns.length,
			failed: turns.filter((m) => m.status === 'failed').length,
			lastStatus: last?.status ?? null,
			lastAt: turns.at(-1).at,
			prUrls: [...prUrls]
		});
	}

	// Worktrees of one repository share history, so each commit is counted once per repository.
	const commits = [];
	const seen = new Set();
	for (const w of workspaces) {
		if (projects.find((p) => p.id === w.projectId)?.folder || !fs.existsSync(w.path)) continue;
		try {
			const email = await command('git', ['-C', w.path, 'config', 'user.email'], { timeout: 5000 });
			if (!email) continue;
			const out = await command(
				'git',
				[
					'-C',
					w.path,
					'log',
					'HEAD',
					'--no-merges',
					`--author=${email}`,
					`--since=${from.toISOString()}`,
					`--until=${to.toISOString()}`,
					'--format=%H%x1f%cI%x1f%s',
					'-n',
					'50'
				],
				{ timeout: 5000 }
			);
			const remote = await command('git', ['-C', w.path, 'remote', 'get-url', 'origin'], {
				timeout: 5000
			}).catch(() => '');
			const repo = githubRepo(remote);
			for (const line of out.split('\n').filter(Boolean)) {
				const [sha, at, subject] = line.split('\x1f');
				if (!sha || seen.has(sha) || !inWindow(new Date(at).toISOString())) continue;
				seen.add(sha);
				commits.push({
					sha,
					at: new Date(at).toISOString(),
					subject: subject ?? '',
					workspaceId: w.id,
					branch: w.branch,
					...label(w.id),
					url: repo ? `https://github.com/${repo}/commit/${sha}` : null,
					workspaceUrl: link({ workspace: w.id })
				});
			}
		} catch {
			// Not a repository any more, git missing, or a timeout: no commits from this workspace.
		}
	}
	return { threads, commits, tasks: workbenchTasks(userId) };
}

/**
 * WRX's global search (projects, workspaces, conversations, messages, tasks, environments), moved
 * server-side so the Corpus-wide palette can include it. Results deep-link into /workbench.
 * @returns {import('#lib/types.js').SearchResult[]}
 */
export function workbenchSearch(userId, query) {
	if (!hosts.has(userId) && !hasState(userDirectory(userId))) return [];
	const state = host(userId).store.state;
	const terms = String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
	if (!terms.length) return [];
	const link = (params) => `/workbench?${new URLSearchParams(params)}`;
	const context = (wid) => {
		const w = state.workspaces.find((w) => w.id === wid);
		return [state.projects.find((p) => p.id === w?.projectId)?.name, w?.name]
			.filter(Boolean)
			.join(' / ');
	};
	const entries = [];
	const add = (kind, title, detail, href, extra = '') =>
		entries.push({
			kind,
			title,
			detail,
			href,
			text: `${kind} ${title} ${detail} ${extra}`.toLowerCase()
		});
	for (const p of state.projects) {
		const w = state.workspaces.find((w) => w.projectId === p.id);
		add('Project', p.name, p.path, w ? link({ workspace: w.id }) : '/workbench');
	}
	for (const w of state.workspaces)
		add('Workspace', w.name, `${context(w.id)} · ${w.branch}`, link({ workspace: w.id }), w.path);
	for (const c of state.chats) {
		const href = link({ workspace: c.workspaceId, tab: 'agents', chat: c.id });
		add(
			'Conversation',
			c.title,
			context(c.workspaceId),
			href,
			c.members.map((m) => `${m.name} @${m.handle}`).join(' ')
		);
		for (const m of c.messages)
			if (m.text)
				add(
					'Message',
					m.text.replace(/\s+/g, ' ').slice(0, 180),
					`${context(c.workspaceId)} · ${c.title}`,
					link({ workspace: c.workspaceId, tab: 'agents', chat: c.id, message: m.id }),
					m.text
				);
	}
	for (const t of state.tasks)
		add(
			'Workbench task',
			t.title,
			`${context(t.workspaceId)} · ${t.status}`,
			link({ workspace: t.workspaceId, tab: 'tasks' })
		);
	for (const e of state.environments) {
		const w = state.workspaces.find((w) => w.environmentId === e.id);
		add(
			'Environment',
			e.name,
			`${e.scope} · ${e.status}`,
			w ? link({ workspace: w.id, tab: 'runtime' }) : link({ dialog: 'environments' })
		);
	}
	const kinds = new Map();
	return entries
		.filter((e) => terms.every((t) => e.text.includes(t)))
		.sort((a, b) => searchRank(query, a.title) - searchRank(query, b.title))
		.filter((e) => {
			const n = (kinds.get(e.kind) ?? 0) + 1;
			kinds.set(e.kind, n);
			return n <= 8;
		})
		.map(({ text: _text, ...e }) => e);
}

const json = (code, value) =>
	new Response(JSON.stringify(value), {
		status: code,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
	});

let toolsCache;
async function tools() {
	if (toolsCache && Date.now() - toolsCache.at < 30000) return toolsCache.value;
	const names = ['git', 'codex', 'claude', 'docker', 'colima'];
	const entries = await Promise.all(
		names.map(async (name) => {
			try {
				return [
					name,
					{
						available: true,
						version: (
							await command(name, [name === 'colima' ? 'version' : '--version'], {
								timeout: 5000,
								env: agentEnv()
							})
						).split('\n')[0]
					}
				];
			} catch {
				return [name, { available: false }];
			}
		})
	);
	toolsCache = { at: Date.now(), value: Object.fromEntries(entries) };
	return toolsCache.value;
}

function addresses() {
	return Object.values(os.networkInterfaces())
		.flat()
		.filter((a) => a && !a.internal && a.family === 'IPv4')
		.map((a) => a.address);
}

async function readBody(request, limit = 100000) {
	const raw = await request.text();
	if (raw.length > limit) throw new Error('Request too large');
	return JSON.parse(raw || '{}');
}

// One workspace's terminal output, as `reset`, `data` (a JSON string) and `exit` events.
function terminalEvents(h, workspaceId, request) {
	const encoder = new TextEncoder();
	let cleanup = () => {};
	const stream = new ReadableStream({
		start(controller) {
			let closed = false;
			const end = () => {
				if (closed) return;
				closed = true;
				cleanup();
				try {
					controller.close();
				} catch {}
			};
			const send = (chunk) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					end();
				}
			};
			send('retry: 2000\n\n');
			const heartbeat = setInterval(() => send(': ping\n\n'), 20000);
			let unsubscribe = () => {};
			cleanup = () => {
				clearInterval(heartbeat);
				unsubscribe();
				cleanup = () => {};
			};
			unsubscribe = h.terminals.subscribe(workspaceId, (type, data) => {
				if (type === 'data') send(`event: data\ndata: ${JSON.stringify(data)}\n\n`);
				else if (type === 'reset') send('event: reset\ndata: {}\n\n');
				else {
					send(`event: exit\ndata: ${JSON.stringify({ exitCode: data })}\n\n`);
					// Defer so a subscribe that ends at once has finished assigning `unsubscribe`.
					queueMicrotask(end);
				}
			});
			request.signal.addEventListener('abort', end);
		},
		cancel() {
			cleanup();
		}
	});
	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
}

function events(h, request) {
	const encoder = new TextEncoder();
	let cleanup = () => {};
	const stream = new ReadableStream({
		start(controller) {
			const send = (chunk) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					cleanup();
				}
			};
			send('retry: 2500\n\n: connected\n\n');
			h.clients.add(send);
			const heartbeat = setInterval(() => send(': ping\n\n'), 20000);
			cleanup = () => {
				h.clients.delete(send);
				clearInterval(heartbeat);
				cleanup = () => {};
			};
			request.signal.addEventListener('abort', () => {
				cleanup();
				try {
					controller.close();
				} catch {}
			});
		},
		cancel() {
			cleanup();
		}
	});
	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
}

export async function handleWrx({ request, url, route, userId, corpusWorkspaceId }) {
	try {
		const { store, engine, directory, terminals } = host(userId);
		const remote = !LOOPBACK.has(url.hostname);
		const raw = route.match(/^workspace-file\/([0-9a-f-]{36})$/);
		if (raw && (request.method === 'GET' || request.method === 'HEAD')) {
			try {
				return serveRaw(
					request,
					await engine.fileRoot(raw[1], url.searchParams.get('root')),
					url.searchParams.get('path') || ''
				);
			} catch (error) {
				return json(404, { error: error.message });
			}
		}
		const upload = route.match(
			/^uploads\/([0-9a-f-]{36})\/([0-9a-f-]{36}-\d+\.(png|jpg|gif|webp))$/
		);
		// Non-image attachments: always downloaded, never rendered inline.
		const attached = route.match(/^uploads\/([0-9a-f-]{36})\/([0-9a-f-]{36}-\d+)\/([^/]+)$/);
		if (attached && request.method === 'GET') {
			const name = attached[3]; // SvelteKit already decoded the path
			if (/[/\\]|^\.\.?$/.test(name)) return new Response('Not found', { status: 404 });
			const file = path.join(directory, 'uploads', attached[1], attached[2], name);
			if (!fs.existsSync(file)) return new Response('Not found', { status: 404 });
			return new Response(Readable.toWeb(fs.createReadStream(file)), {
				headers: {
					'Content-Type': 'application/octet-stream',
					'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
					'X-Content-Type-Options': 'nosniff',
					'Cache-Control': 'private, max-age=86400',
					'Cross-Origin-Resource-Policy': 'same-origin'
				}
			});
		}
		if (upload && request.method === 'GET') {
			const file = path.join(directory, 'uploads', upload[1], upload[2]);
			if (!fs.existsSync(file)) return new Response('Not found', { status: 404 });
			return new Response(Readable.toWeb(fs.createReadStream(file)), {
				headers: {
					'Content-Type': {
						png: 'image/png',
						jpg: 'image/jpeg',
						gif: 'image/gif',
						webp: 'image/webp'
					}[upload[3]],
					'Cache-Control': 'private, max-age=86400',
					'Cross-Origin-Resource-Policy': 'same-origin'
				}
			});
		}
		if (request.method === 'GET') {
			if (route === 'models') return json(200, await agentModels(store.state.acpAgents));
			if (route === 'mcp-servers')
				return json(200, await engine.mcpServers(url.searchParams.get('chatId')));
			if (route === 'state') {
				// Await these first so the snapshot below is taken when the response is sent, not before.
				const [toolList, agents] = await Promise.all([tools(), agentStatus()]);
				return json(200, {
					...store.state,
					chats: clientChats(
						store.state.chats,
						url.searchParams.get('chat'),
						Number(url.searchParams.get('limit')) || undefined,
						url.searchParams.get('message')
					),
					tools: toolList,
					agents,
					machine,
					remote
				});
			}
			if (route === 'network')
				return json(200, {
					machine,
					urls: addresses().map(
						(ip) => `${url.protocol}//${ip}${url.port ? `:${url.port}` : ''}/workbench`
					),
					local: !remote
				});
			if (route === 'directories')
				return json(200, await listDirectories(url.searchParams.get('path')));
			if (route === 'files')
				return json(
					200,
					await listDirectory(
						await engine.fileRoot(
							url.searchParams.get('workspaceId'),
							url.searchParams.get('root')
						),
						url.searchParams.get('path') || ''
					)
				);
			if (route === 'file')
				return json(
					200,
					readFilePreview(
						await engine.fileRoot(
							url.searchParams.get('workspaceId'),
							url.searchParams.get('root')
						),
						url.searchParams.get('path') || ''
					)
				);
			if (route === 'file-search')
				return json(
					200,
					await searchFiles(
						await engine.fileRoot(
							url.searchParams.get('workspaceId'),
							url.searchParams.get('root')
						),
						url.searchParams.get('q')
					)
				);
			// The whole thread as one JSON download, for sharing a run: every message with its tool
			// calls, the members (memoryInjected lists the fact ids each was shown) and the facts the
			// thread's workspace can see now.
			if (route === 'chat-export') {
				const chat = store.get('chats', url.searchParams.get('chat'));
				const w = store.get('workspaces', chat.workspaceId);
				const name = chat.title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'thread';
				return new Response(
					JSON.stringify(
						{
							exportedAt: new Date().toISOString(),
							workspace: { name: w.name, path: w.path, branch: w.branch || '' },
							memory: chat.memory !== false,
							facts: engine.memoryList(w.id).facts,
							chat
						},
						null,
						2
					),
					{
						headers: {
							'Content-Type': 'application/json',
							'Content-Disposition': `attachment; filename="${name}.json"`,
							'Cache-Control': 'no-store'
						}
					}
				);
			}
			if (route === 'file-roots')
				return json(
					200,
					await engine.fileRoots(url.searchParams.get('workspaceId'), url.searchParams.get('chat'))
				);
			if (route === 'diff')
				return json(
					200,
					await engine.diff(url.searchParams.get('workspaceId'), url.searchParams.get('root'))
				);
			if (route === 'turn-diff') {
				const chat = store.get('chats', url.searchParams.get('chatId'));
				const c = chat.messages.find((m) => m.id === url.searchParams.get('messageId'))?.changes;
				if (!c) return json(404, { error: 'That turn has no recorded changes' });
				const file = url.searchParams.get('file');
				if (file && !c.files.some((f) => f.path === file))
					return json(404, { error: 'That file is not in this turn' });
				return json(200, { diff: await checkpointDiff(c, file) });
			}
			if (route === 'commit-context')
				return json(200, await engine.commitContext(url.searchParams.get('workspaceId')));
			if (route === 'memory')
				return json(200, engine.memoryList(url.searchParams.get('workspaceId')));
			if (route === 'run-tasks')
				return json(200, engine.runTasks(url.searchParams.get('workspaceId')));
			if (route === 'run-log') return json(200, engine.runLog(url.searchParams.get('runId')));
			if (route === 'automation-runs') {
				const a = store.get('automations', url.searchParams.get('id'));
				return json(200, { runs: readRuns(hosts.get(userId).directory, a.id) });
			}
			if (route === 'events') return events(hosts.get(userId), request);
			if (route === 'agents') return json(200, await agentStatus(true));
			if (route === 'terminal-stream') {
				const id = url.searchParams.get('workspaceId');
				return terminalEvents(
					hosts.get(userId),
					id === SETUP_TERMINAL ? id : store.get('workspaces', id).id,
					request
				);
			}
		}
		if (request.method !== 'POST') return json(404, { error: 'Route not found' });
		const body = await readBody(
			request,
			route === 'turn' ? 48 * 1024 * 1024 : route === 'file-save' ? 4 * 1024 * 1024 : 100000
		);
		let result;
		switch (route) {
			case 'pick-directory':
				if (remote)
					return json(403, { error: 'Use the host folder browser when connected remotely' });
				result = await chooseDirectory();
				break;
			case 'projects':
				result = await engine.project(body);
				break;
			case 'workspaces':
				result = await engine.workspace(body);
				break;
			case 'workspace-config':
				result = await engine.workspaceConfig(body);
				break;
			case 'workspace-retry':
				result = engine.retryProvision(body.workspaceId);
				break;
			case 'workspace-database':
				result = engine.databaseAction(body.workspaceId, body.action, body.snapshot);
				break;
			case 'terminal-open': {
				if (body.workspaceId === SETUP_TERMINAL) {
					// Runs one install or sign-in command from AGENTS, never one the browser sent.
					const agent = AGENTS.find((a) => a.id === body.agent);
					if (!agent || !['install', 'login'].includes(body.step))
						throw new Error('Unknown setup step');
					result = await terminals.open(SETUP_TERMINAL, {
						cwd: os.homedir(),
						env: agentEnv(),
						cols: body.cols,
						rows: body.rows,
						command: agent[body.step]
					});
					break;
				}
				const w = store.get('workspaces', body.workspaceId);
				if (!fs.statSync(w.path, { throwIfNoEntry: false })?.isDirectory())
					throw new Error(`This checkout is missing: ${w.path}`);
				const environment = w.environmentId ? store.get('environments', w.environmentId) : null;
				result = await terminals.open(w.id, {
					cwd: w.path,
					env: engine.workspaceEnv(w, environment),
					cols: body.cols,
					rows: body.rows
				});
				break;
			}
			case 'terminal-input':
				terminals.write(body.workspaceId, body.data);
				result = {};
				break;
			case 'terminal-resize':
				terminals.resize(body.workspaceId, body.cols, body.rows);
				result = {};
				break;
			case 'terminal-close':
				terminals.close(body.workspaceId);
				result = {};
				break;
			case 'workspace-delete':
				result = await engine.deleteWorkspace(body.workspaceId);
				break;
			case 'environment-delete':
				result = await engine.deleteEnvironment(body.environmentId);
				break;
			case 'project-check':
				result = await engine.checkProject(body.projectId);
				break;
			case 'project-delete':
				result = await engine.deleteProject(body.projectId);
				break;
			case 'rules':
				// The human's rules for every thread in every project, Conductor's and Tasks' included.
				store.state.rules = String(body.rules ?? '')
					.trim()
					.slice(0, 8000);
				engine.changed();
				result = {};
				break;
			case 'acp-agents':
				// Agents that speak the Agent Client Protocol, one "Name: command" per line, per machine.
				store.state.acpAgents = parseAcpAgents(body.agents);
				engine.changed();
				result = { agents: store.state.acpAgents };
				break;
			case 'agent-test':
				// A preset by id, or `acp:<id>` for an agent in Settings → ACP agents.
				result = await testAgent(
					body.agent,
					store.state.acpAgents?.find((a) => `acp:${a.id}` === body.agent)?.command
				);
				break;
			case 'memory':
				result = engine.memoryAction(body.workspaceId, body.action, body.factId, body.value);
				break;
			case 'review-seen':
				store.state.reviewInbox = (store.state.reviewInbox || []).filter(
					(r) => !body.ids?.includes(r.id)
				);
				engine.changed();
				result = {};
				break;
			case 'seen':
				markSeen(store.state.chats, body.seen);
				engine.changed();
				result = {};
				break;
			case 'chat-delete':
				result = engine.deleteChat(body.chatId);
				break;
			case 'environments':
				result = engine.environment(body);
				break;
			case 'attach':
				result = engine.attach(body.workspaceId, body.environmentId);
				break;
			case 'chats':
				result = engine.chat(body);
				result.corpusWorkspaceId = corpusWorkspaceId;
				break;
			case 'members':
				result = engine.addMember(body.chatId, body);
				break;
			case 'member':
				result = engine.updateMember(body.chatId, body.memberId, body);
				break;
			case 'chat':
				result = engine.updateChat(body.chatId, body);
				break;
			case 'member-remove':
				result = engine.removeMember(body.chatId, body.memberId);
				break;
			case 'turn':
				// Corpus tools act in the workspace the human last wrote from.
				store.get('chats', body.chatId).corpusWorkspaceId = corpusWorkspaceId;
				// "👍 … [msg <id>" or "👎 … [msg <id>" marks that message, so the thread shows the vote.
				for (const [, v, id] of String(body.text || '').matchAll(
					/(👍|👎)[^[\n]*\[msg ([\w-]{4,})/gu
				)) {
					const m = store.get('chats', body.chatId).messages.find((x) => x.id.startsWith(id));
					if (m?.role === 'agent') m.vote = v === '👍' ? 'up' : 'down';
				}
				result = engine.turn(
					body.chatId,
					body.text,
					body.attachments ?? body.images,
					true // The human's messages always interrupt running agents they reach.
				);
				break;
			case 'cancel':
				engine.cancel(body.chatId);
				result = {};
				break;
			case 'runtime':
				result = engine.runtime(body.environmentId, body.action, body.workspaceId);
				break;
			case 'run-start':
				result = engine.runStart(body.workspaceId, body.taskId, body.variantId);
				break;
			case 'run-stop':
				result = engine.runStop(body.runId);
				break;
			case 'run-variant':
				result = engine.runVariantSave(body);
				break;
			case 'run-variant-delete':
				result = engine.runVariantDelete(body.workspaceId, body.variantId);
				break;
			case 'run-command':
				result = engine.runCommandSave(body);
				break;
			case 'run-command-delete':
				result = engine.runCommandDelete(body.workspaceId, body.commandId);
				break;
			case 'run-delete':
				result = engine.runDelete(body.runId);
				break;
			case 'run-clear':
				result = engine.runClear(body.workspaceId);
				break;
			case 'commit':
				result = await engine.commit(body.workspaceId, body.message);
				break;
			case 'automation':
				result = saveAutomation(userId, body);
				break;
			case 'automation-delete': {
				const a = store.get('automations', body.id);
				store.state.automations = store.state.automations.filter((x) => x.id !== a.id);
				for (const other of store.state.automations)
					for (const branch of ['then', 'else'])
						other[branch] = other[branch].filter((x) => x.automationId !== a.id);
				store.state.automationInbox = (store.state.automationInbox || []).filter(
					(x) => x.automationId !== a.id
				);
				fs.rmSync(automationLog(hosts.get(userId).directory, a.id), { force: true });
				engine.changed();
				result = {};
				break;
			}
			case 'automation-run': {
				const a = store.get('automations', body.id);
				if (a.running) throw new Error('It is already running');
				void runAutomation(hosts.get(userId), a, 'manual');
				result = {};
				break;
			}
			case 'automation-stop':
				if (!stopAutomation(store.get('automations', body.id).id))
					throw new Error("It isn't running");
				result = {};
				break;
			case 'automation-run-delete': {
				// One finished run, or with no runId every finished run. A run still going stays.
				const a = store.get('automations', body.id);
				const file = automationLog(hosts.get(userId).directory, a.id);
				const runs = readRuns(hosts.get(userId).directory, a.id).filter(
					(r) => r.status === 'running' || (body.runId ? r.id !== body.runId : false)
				);
				fs.writeFileSync(file, JSON.stringify(runs), { mode: 0o600 });
				result = { runs };
				break;
			}
			case 'automation-seen':
				store.state.automationInbox = (store.state.automationInbox || []).filter(
					(x) => !body.ids?.includes(x.id)
				);
				engine.changed();
				result = {};
				break;
			case 'file-save':
				result = saveFile(
					await engine.fileRoot(body.workspaceId, body.root),
					body.path,
					body.content,
					body.hash
				);
				break;
			case 'task-status': {
				// A move by hand, to any step; status is what the Corpus dashboard counts.
				if (!TASK_STEPS.includes(body.step)) throw new Error('Invalid task step');
				result = store.get('tasks', body.id);
				result.step = body.step;
				result.status = taskStatus(body.step);
				// Lets the Corpus dashboard count workbench tasks in its completed-today stats.
				result.completedAt = body.step === 'done' ? (result.completedAt ?? now()) : null;
				engine.changed();
				break;
			}
			default:
				return json(404, { error: 'Route not found' });
		}
		// A removed workspace (or project) takes its terminal with it.
		for (const workspaceId of terminals.sessions.keys())
			if (
				workspaceId !== SETUP_TERMINAL &&
				!store.state.workspaces.some((w) => w.id === workspaceId)
			)
				terminals.close(workspaceId);
		return json(200, result);
	} catch (error) {
		return json(400, { error: error.message });
	}
}

// Refreshes Colima VM status for every loaded host (WRX probeRuntimes).
async function probeRuntimes() {
	const loaded = [...hosts.values()].filter((h) => h.store.state.environments.length);
	if (!loaded.length) return;
	let profiles;
	try {
		profiles = (await command('colima', ['list', '--json'], { timeout: 5000 }))
			.split('\n')
			.filter(Boolean)
			.flatMap((line) => {
				const item = JSON.parse(line);
				return Array.isArray(item) ? item : [item];
			});
	} catch {
		return;
	}
	for (const { store, engine } of loaded) {
		let changed = false;
		for (const e of store.state.environments) {
			if (e.busy) continue;
			const profile = profiles.find((p) => p.name === e.profile);
			const status = profile ? String(profile.status).toLowerCase() : 'not provisioned';
			if (e.status !== status) {
				e.status = status;
				changed = true;
			}
		}
		if (changed) engine.changed();
	}
}
if (!globalThis.__wrxProbe) {
	globalThis.__wrxProbe = setInterval(probeRuntimes, 15000);
	globalThis.__wrxProbe.unref();
}

// New GitHub review requests go in "Needs you" too, opening the PR in Reviews. The worker syncs them
// into the database from its own process, so each loaded host compares the open ones with the ids
// it saw last time. The first check only records them: requests from before this aren't news.
export async function checkReviewRequests() {
	const { integrationItem: item, integrationConnection: conn } = schema;
	for (const [userId, { store, engine }] of hosts) {
		let open;
		try {
			open = await db
				.select({ id: item.id, title: item.title, pr: item.subtitle, payload: item.payload })
				.from(item)
				.innerJoin(conn, eq(item.connectionId, conn.id))
				.where(
					and(
						eq(conn.userId, userId),
						eq(conn.provider, 'github'),
						eq(item.kind, 'review_request'),
						isNull(item.resolvedAt)
					)
				);
		} catch (error) {
			console.warn('[wrx] review request check failed:', error.message);
			return;
		}
		const known = store.state.reviewRequests;
		const ids = open.map((r) => r.id);
		if (known && ids.length === known.length && ids.every((id) => known.includes(id))) continue;
		store.state.reviewRequests = ids;
		const fresh = known ? open.filter((r) => !known.includes(r.id)) : [];
		store.state.reviewInbox = [
			// A request that's gone (reviewed elsewhere, closed, withdrawn) no longer needs you.
			...(store.state.reviewInbox || []).filter(
				(r) =>
					!fresh.some((f) => f.id === r.itemId) &&
					(r.status !== 'requested' || ids.includes(r.itemId))
			),
			...fresh.map((r) => ({
				id: `request:${r.id}`,
				itemId: r.id,
				title: r.title,
				pr: r.pr || '',
				status: 'requested',
				author: r.payload?.author ?? null,
				at: now()
			}))
		].slice(-20);
		engine.changed();
	}
}
// Automations whose time has come, in every loaded host. Each runs at most once per tick, and one
// that missed its time while the server was down runs once when it's back. Hosts with saved state
// load on the first tick, so automations run without anyone opening Workbench.
let automationHostsLoaded = false;
function checkAutomations() {
	if (!automationHostsLoaded) {
		automationHostsLoaded = true;
		try {
			for (const name of fs.readdirSync(root))
				if (/^[\w-]+$/.test(name) && hasState(path.join(root, name)))
					try {
						host(name);
					} catch (error) {
						console.warn('[wrx] could not load Workbench for automations:', error.message);
					}
		} catch {}
	}
	const time = new Date();
	for (const h of hosts.values())
		for (const a of h.store.state.automations || []) {
			if (!a.enabled || a.running || !a.nextAt || new Date(a.nextAt) > time) continue;
			try {
				a.nextAt = cronNext(a.schedule, time).toISOString();
			} catch {
				a.nextAt = null;
			}
			void runAutomation(h, a, 'schedule');
		}
}
if (!globalThis.__wrxAutomations) {
	globalThis.__wrxAutomations = setInterval(checkAutomations, 30000);
	globalThis.__wrxAutomations.unref();
}

if (!globalThis.__wrxReviewRequests) {
	globalThis.__wrxReviewRequests = setInterval(() => void checkReviewRequests(), 60000);
	globalThis.__wrxReviewRequests.unref();
}

// ----- Corpus MCP bridge (lib/server/mcp) -----

/** The agent holding this token, or null. Only tokens of live agent processes resolve. */
export function agentForToken(token) {
	for (const [userId, { engine }] of hosts) {
		const agent = engine.mcpAgent?.(token);
		if (agent) return { userId, ...agent };
	}
	return null;
}

/**
 * The repo index of a thread's own workspace, refreshed against its working tree. Agents only ever
 * reach the workspace of the thread their token belongs to.
 */
export function threadMemory(userId, chat) {
	return host(userId).engine.memory(chat.workspaceId);
}

/**
 * The project memory of a thread's own workspace, with lookups of current file hashes from its
 * repo index. Every call is scoped to that workspace: its own facts plus the project-wide ones.
 */
export async function threadFacts(userId, chat) {
	const { engine, store } = host(userId);
	const w = store.get('workspaces', chat.workspaceId);
	const index = await engine.memory(w.id);
	return {
		facts: engine.projectMemory(w.projectId),
		workspaceId: w.id,
		hashOf: (rel) => index.hashOf(rel)
	};
}

/** Projects an agent can start a thread in, with their workspaces. */
export function knownProjects(userId) {
	const { projects, workspaces } = host(userId).store.state;
	return projects.map((p) => ({
		id: p.id,
		name: p.name,
		path: p.path,
		workspaces: workspaces
			.filter((w) => w.projectId === p.id)
			.map((w) => ({ id: w.id, name: w.name, branch: w.branch, primary: w.path === p.path }))
	}));
}

// Adds or changes an automation. The UI and the agents' automation_create and automation_update tools all come here; `by`
// names the agent that added it (null for the human).
export function saveAutomation(userId, body, by = null) {
	const { engine, store } = host(userId);
	const w = store.get('workspaces', body.workspaceId);
	const text = (value, name, max = 20000) => requireText(value, name, max);
	const check =
		body.check?.kind === 'ai'
			? {
					kind: 'ai',
					prompt: text(body.check.prompt, 'Question for the AI'),
					command: String(body.check.command || '')
						.trim()
						.slice(0, 4000)
				}
			: { kind: 'command', command: text(body.check?.command, 'Check command', 4000) };
	const condition = {
		kind: CONDITIONS.includes(body.condition?.kind) ? body.condition.kind : 'exit0',
		value: String(body.condition?.value ?? '').slice(0, 2000)
	};
	if (['contains', 'matches'].includes(condition.kind) && !condition.value)
		throw new Error('Enter the text or pattern to look for');
	if (condition.kind === 'matches') new RegExp(condition.value, 'm'); // throws if invalid
	if (['yes', 'no'].includes(condition.kind) !== (check.kind === 'ai'))
		throw new Error(
			check.kind === 'ai'
				? 'An AI check decides by its answer: choose "The AI says yes" or "no"'
				: 'Only an AI check answers yes or no'
		);
	const actions = (list, branch) =>
		(Array.isArray(list) ? list : [])
			.filter((x) => ACTIONS.includes(x?.kind))
			.map((x) => {
				if (x.kind === 'command')
					return { kind: 'command', command: text(x.command, `${branch} command`, 4000) };
				if (x.kind === 'thread')
					return {
						kind: 'thread',
						prompt: text(x.prompt, `${branch} thread prompt`),
						mode: ['assess', 'implement', 'review'].includes(x.mode) ? x.mode : 'assess',
						reuse: !!x.reuse
					};
				if (x.kind === 'message') {
					const chat = store.get('chats', x.chatId);
					return {
						kind: 'message',
						chatId: chat.id,
						text: text(x.text, `${branch} message`)
					};
				}
				if (x.kind === 'automation') {
					const other = store.get('automations', x.automationId);
					if (other.id === body.automationId) throw new Error("An automation can't run itself");
					return { kind: 'automation', automationId: other.id };
				}
				return { kind: 'notify', text: String(x.text || '').slice(0, 2000) };
			});
	const fields = {
		workspaceId: w.id,
		name: text(body.name, 'Name', 120),
		enabled: body.enabled !== false,
		schedule: String(body.schedule || '').trim(),
		check,
		timeoutMinutes: body.timeoutMinutes
			? Math.round(Number(body.timeoutMinutes))
			: DEFAULT_TIMEOUT_MINUTES[check.kind],
		condition,
		then: actions(body.then, 'Then'),
		else: actions(body.else, 'Else')
	};
	if (!(fields.timeoutMinutes >= 1 && fields.timeoutMinutes <= MAX_TIMEOUT_MINUTES))
		throw new Error(`Set a timeout from 1 to ${MAX_TIMEOUT_MINUTES} minutes`);
	if (!fields.then.length && !fields.else.length)
		throw new Error('Choose at least one thing to do, under Then or Else');
	fields.nextAt = cronNext(fields.schedule).toISOString(); // throws on a bad schedule
	if (body.automationId) {
		const a = store.get('automations', body.automationId);
		Object.assign(a, fields);
		engine.changed();
		return a;
	} else {
		const a = {
			id: id(),
			...fields,
			running: false,
			last: null,
			createdAt: now(),
			createdBy: by
		};
		store.state.automations.push(a);
		engine.changed();
		return a;
	}
}

const MAX_SPAWNED = 5;
/**
 * Starts a one-agent thread for an agent. Only in known workspaces, never with full access, never
 * from a thread an agent started, and at most MAX_SPAWNED per parent thread.
 */
export function spawnThread(userId, parent, { workspaceId, title, prompt, provider, mode }) {
	const { engine, store } = host(userId);
	if (parent.spawnedBy) throw new Error('Threads started by an agent cannot start more threads');
	if (store.state.chats.filter((c) => c.spawnedBy === parent.id).length >= MAX_SPAWNED)
		throw new Error(`This thread already started ${MAX_SPAWNED} threads`);
	store.get('workspaces', workspaceId);
	requireText(prompt, 'Prompt', 20000);
	const chat = engine.chat({
		workspaceId,
		title,
		members: [{ provider, mode, name: 'Lead' }]
	});
	chat.spawnedBy = parent.id;
	chat.corpusWorkspaceId = parent.corpusWorkspaceId;
	engine.turn(chat.id, `Started by an agent in the thread “${parent.title}”:\n\n${prompt}`);
	return {
		chatId: chat.id,
		href: `/workbench?${new URLSearchParams({ workspace: workspaceId, tab: 'agents', chat: chat.id })}`
	};
}

// ----- Conductor bridge -----
// Conductor (lib/server/conductor.ts) hands tickets to Workbench: a worktree in each chosen repository
// and one agent thread (in the first; the rest are added as writable directories), then reads the
// thread back to see whether the agent finished. Same per-user host as the UI.

const expandHome = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir()));

/**
 * The repositories Conductor can start in: `root` itself when it is a Git repository, otherwise the
 * Git repositories directly inside it (a folder of clones). Created when missing.
 */
export async function conductorRepos(root) {
	const dir = expandHome(root);
	fs.mkdirSync(dir, { recursive: true });
	const real = fs.realpathSync(dir);
	if ((await repositoryRoot(real).catch(() => null)) === real)
		return [{ path: real, name: path.basename(real) }];
	return fs
		.readdirSync(real, { withFileTypes: true })
		.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
		.map((e) => path.join(real, e.name))
		.filter((p) => fs.existsSync(path.join(p, '.git')))
		.sort((a, b) => a.localeCompare(b))
		.map((p) => ({ path: p, name: path.basename(p) }));
}

async function conductorWorkspace(engine, store, repoPath, { branch, title }) {
	const directory = fs.realpathSync(expandHome(repoPath));
	const root = (await repositoryRoot(directory).catch(() => null)) ?? directory;
	let project = store.state.projects.find((p) => p.path === root);
	if (!project) project = await engine.project({ path: root });
	if (project.folder) {
		const w = store.state.workspaces.find((x) => x.projectId === project.id && x.path === root);
		return {
			workspace: w,
			repo: { workspaceId: w.id, path: root, name: project.name, branch: null, base: null }
		};
	}
	// Always start from the latest default branch (main, master, …) on origin. Only the remote-tracking
	// ref is updated, so the human's own checkout and its branch are never touched. A repository with
	// no origin starts from its current branch.
	const git = (args) =>
		command('git', ['-C', root, ...args], {
			timeout: 120000,
			env: { ...agentEnv(), GIT_TERMINAL_PROMPT: '0' }
		});
	let base = null;
	let start = 'HEAD';
	if (await git(['remote', 'get-url', 'origin']).catch(() => '')) {
		try {
			const head = await git(['ls-remote', '--symref', 'origin', 'HEAD']);
			base = head.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1] ?? null;
			if (!base) throw new Error('origin has no default branch');
			await git(['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
		} catch (e) {
			throw new Error(
				`Couldn't get the latest ${base ?? 'default branch'} of ${project.name} from origin: ${e instanceof Error ? e.message : e}`,
				{ cause: e }
			);
		}
		start = `origin/${base}`;
	} else base = (await git(['branch', '--show-current']).catch(() => '')) || null;
	const w = await engine.workspace({
		projectId: project.id,
		name: title.slice(0, 60),
		branch,
		base: base && start === 'HEAD' ? base : start,
		prepare: true
	});
	return {
		workspace: w,
		repo: { workspaceId: w.id, path: root, name: project.name, branch, base }
	};
}

/**
 * Starts the ticket's thread. `repoPaths` get a worktree each (or `workspaceIds` are reused when the
 * previous thread was removed); the first is the thread's workspace.
 * @param {string} userId
 * @param {{ repoPaths?: string[]; workspaceIds?: string[]; branch: string; title: string; prompt: string; team: { provider: string; mode: string; name: string; role: string; model?: string; fullAccess?: boolean }[] }} input
 */
export async function conductorStart(
	userId,
	{ repoPaths = [], workspaceIds = [], branch, title, prompt, team }
) {
	const { engine, store } = host(userId);
	let workspaces;
	let repos = null;
	const reuse = workspaceIds.map((id) => store.state.workspaces.find((w) => w.id === id));
	if (workspaceIds.length && reuse.every(Boolean)) {
		workspaces = reuse;
	} else {
		if (!repoPaths.length) throw new Error('Choose a repository');
		const made = [];
		for (const p of repoPaths)
			made.push(await conductorWorkspace(engine, store, p, { branch, title }));
		workspaces = made.map((m) => m.workspace);
		repos = made.map((m) => m.repo);
	}
	const chat = engine.chat({
		workspaceId: workspaces[0].id,
		title: title.slice(0, 200),
		members: team
	});
	// Ticket agents read text other people wrote, so they don't get the user's calendar, notes or board.
	chat.corpusTools = false;
	// Conductor runs unattended, so agents keep handing off instead of pausing after MAX_HOPS turns.
	chat.autoHandoff = true;
	if (workspaces.length > 1) chat.extraDirs = workspaces.slice(1).map((w) => w.path);
	engine.turn(chat.id, prompt);
	return { chatId: chat.id, repos };
}

/**
 * Adds a repository to a running Conductor thread: a worktree on the ticket's branch from the latest
 * default branch, writable by the thread's agents. Each agent's process picks it up on its next turn.
 */
export async function conductorAddRepo(userId, chatId, repoPath, branch) {
	const { engine, store } = host(userId);
	const chat = store.get('chats', chatId);
	const { workspace, repo } = await conductorWorkspace(engine, store, repoPath, {
		branch,
		title: chat.title
	});
	chat.extraDirs = [...new Set([...(chat.extraDirs || []), workspace.path])];
	engine.changed();
	return { repo, dir: workspace.path };
}

/** Where a Conductor thread stands, or null when it no longer exists. Never changes state. */
export function conductorChat(userId, chatId) {
	if (!hosts.has(userId) && !hasState(userDirectory(userId))) return null;
	const { engine, store } = host(userId);
	const chat = store.state.chats.find((c) => c.id === chatId);
	if (!chat) return null;
	const last = [...chat.messages]
		.reverse()
		.find((m) => m.role === 'agent' && m.status !== 'running');
	return {
		status: chat.status,
		running: engine.chatRunning(chatId) || engine.queue.some((j) => j.chatId === chatId),
		error: chat.error ?? null,
		workspaceId: chat.workspaceId,
		lastAgentText: last?.text ?? null,
		lastAgentAt: last?.at ?? null,
		lastAgentName: chat.members.find((m) => m.id === last?.memberId)?.name ?? null,
		// A reviewer is at work: the thread is in its review step.
		reviewing: chat.members.some((m) => m.mode === 'review' && m.status === 'running'),
		/** Milliseconds since the running turn last showed any output; 0 while only queued. */
		quietMs: engine.chatRunning(chatId)
			? Date.now() - (engine.outputAt.get(chatId) ?? Date.now())
			: 0
	};
}

// The project checks Conductor runs itself before pushing an agent's work, in this order: the first
// root-level task whose name matches each. Watch modes never match.
const CHECKS = [/^(typecheck|type-check|types|tsc|check)$/, /^lint$/, /^tests?$/];
const CHECK_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs a worktree's own type check, lint and tests, as the Run tab finds them, so an agent's "done"
 * is checked by something other than the agent. Checks named in `skip` (failing before the change,
 * as the agent showed) are left out.
 * @param {string} userId
 * @param {string} workspaceId
 * @param {string[]} skip
 * @returns {Promise<{ name: string, command: string, ok: boolean, ms: number, output: string }[]>}
 */
export async function conductorChecks(userId, workspaceId, skip = []) {
	const w = host(userId).store.get('workspaces', workspaceId);
	const found = discoverCommands(w.path).filter((t) => !t.cwd);
	const picked = [];
	for (const pattern of CHECKS) {
		const t = found.find((x) => pattern.test(x.name) && !picked.includes(x));
		if (t && !skip.includes(t.name)) picked.push(t);
	}
	const results = [];
	for (const t of picked) {
		const started = Date.now();
		const line = [t.command, ...t.args].join(' ');
		const output = await new Promise((resolve) =>
			execFile(
				t.command,
				t.args,
				{
					cwd: w.path,
					timeout: CHECK_TIMEOUT_MS,
					maxBuffer: 16 * 1024 * 1024,
					env: { ...agentEnv(), CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }
				},
				(error, stdout, stderr) =>
					resolve({
						ok: !error,
						text: error?.killed
							? `Timed out after ${CHECK_TIMEOUT_MS / 60_000} minutes`
							: `${stdout}\n${stderr}`.trim() || error?.message || ''
					})
			)
		);
		results.push({
			name: t.name,
			command: line,
			ok: output.ok,
			ms: Date.now() - started,
			// The end of the output is where test runners and compilers put what failed.
			output: output.ok ? '' : output.text.slice(-6000)
		});
	}
	return results;
}

/** Stops a thread's running turn (a stuck one) and returns the thread as it is afterwards. */
export function conductorStop(userId, chatId) {
	host(userId).engine.cancel(chatId);
	return conductorChat(userId, chatId);
}

/**
 * Lists an external review that just ended in "Needs you", until the human dismisses or opens it.
 * Kept in Workbench state so it survives a restart. Reviews the human stopped aren't listed.
 * @param {string} userId
 * @param {{ id: string, itemId: string, title: string, pr: string, status: string, findings: number }} review
 */
export function reviewEnded(userId, review) {
	const { store, engine } = host(userId);
	store.state.reviewInbox = [
		...(store.state.reviewInbox || []).filter((r) => r.itemId !== review.itemId),
		{ ...review, at: new Date().toISOString() }
	].slice(-20);
	engine.changed();
}

/** Posts the user's note into the thread, which wakes its lead agent. */
export function conductorSend(userId, chatId, text) {
	host(userId).engine.turn(chatId, text);
}

/**
 * Commits what the agent left in one worktree, merges in its base, checks the diff and pushes.
 * `changed: false` when the branch has nothing beyond its base, so a repository the agent didn't
 * touch gets no PR. `warnings` are for the PR description; a conflict or a secret throws.
 */
export async function conductorPush(userId, workspaceId, message, base) {
	const w = host(userId).store.get('workspaces', workspaceId);
	const git = (args, timeout = 120000) =>
		command('git', args, {
			cwd: w.path,
			timeout,
			env: { ...agentEnv(), GIT_TERMINAL_PROMPT: '0' }
		}).catch((e) => {
			throw new Error(String(e.stderr || e.stdout || e.message).trim() || 'Git failed');
		});
	const remote = await git(['remote', 'get-url', 'origin']).catch(() => '');
	const result = { repo: githubRepo(remote), branch: w.branch, changed: true, warnings: [] };
	if (await git(['status', '--porcelain']).catch(() => '')) {
		await git(['add', '-A', '--', '.']);
		await git(['commit', '-m', message]);
	}
	// Bring in what landed on the base since the branch started, so the PR merges cleanly. A merge,
	// not a rebase: the branch may already be on GitHub, and a merge never needs a force push.
	if (base && remote) {
		await git(['fetch', '--quiet', 'origin', base], 180000).catch(() => '');
		const upstream = `origin/${base}`;
		const behind = await git(['rev-list', '--count', `HEAD..${upstream}`]).catch(() => '0');
		if (Number(behind) > 0)
			try {
				await git(['merge', '--no-edit', upstream]);
			} catch (e) {
				const conflicts = await git(['diff', '--name-only', '--diff-filter=U']).catch(() => '');
				await git(['merge', '--abort']).catch(() => '');
				throw new Error(
					conflicts
						? `Your branch conflicts with ${base} in: ${conflicts.split('\n').join(', ')}. Merge ${upstream} into your branch (git merge ${upstream}), resolve the conflicts keeping both sides' intent, and run the checks again.`
						: `Merging ${upstream} into your branch failed: ${e.message}`,
					{ cause: e }
				);
			}
	}
	const from = await baseRef(git, base);
	const ahead = Number(await git(['rev-list', '--count', `${from}..HEAD`]).catch(() => '1'));
	if (!ahead) return { ...result, changed: false };
	result.warnings = await reviewDiff(git, from);
	// The agent may have committed itself; make sure the branch is on the remote.
	await git(['push', '-u', 'origin', 'HEAD'], 180000);
	return result;
}

// Lines that look like credentials. A match stops the push: once on GitHub a secret counts as leaked.
const SECRETS = [
	/AKIA[0-9A-Z]{16}/,
	/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
	/\bgh[pousr]_[A-Za-z0-9]{36,}/,
	/\bgithub_pat_[A-Za-z0-9_]{40,}/,
	/\bxox[abpors]-[A-Za-z0-9-]{10,}/,
	/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/,
	/\bsk_live_[A-Za-z0-9]{20,}/
];
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$/i;
const LOCKFILES =
	/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;

/**
 * Cheap checks on what's about to leave the machine. Secrets and committed .env files throw, which
 * goes back to the agent; the rest are warnings for the PR description.
 */
async function reviewDiff(git, from) {
	const range = `${from}...HEAD`;
	const files = (await git(['diff', '--name-status', range]).catch(() => ''))
		.split('\n')
		.filter(Boolean)
		.map((l) => {
			const [status, ...paths] = l.split('\t');
			return { status: status[0], path: paths.at(-1) };
		});
	const envFiles = files.filter(
		(f) =>
			f.status !== 'D' &&
			/(^|\/)\.env(\.[\w-]+)?$/.test(f.path) &&
			!/\.(example|sample|template)$/.test(f.path)
	);
	if (envFiles.length)
		throw new Error(
			`Your branch commits ${envFiles.map((f) => f.path).join(', ')}, which usually holds secrets. Remove it from the branch (it's in a local commit, so amend or reset that commit) and add it to .gitignore.`
		);
	const added = (await git(['diff', '--unified=0', range], 60000).catch(() => ''))
		.split('\n')
		.filter((l) => l.startsWith('+') && !l.startsWith('+++'));
	const secret = added.find((l) => SECRETS.some((p) => p.test(l)));
	if (secret)
		throw new Error(
			`Your branch adds what looks like a secret: ${secret.slice(1, 60).trim()}… Remove it from the code and from the branch history (it's only in local commits, so amend or reset them), read it from the environment instead, and finish again.`
		);
	const warnings = [];
	const deletedTests = files.filter((f) => f.status === 'D' && TEST_FILE.test(f.path));
	if (deletedTests.length)
		warnings.push(`Deletes test files: ${deletedTests.map((f) => f.path).join(', ')}`);
	if (
		added.some((l) =>
			/\b(it|test|describe)\.(only|skip)\(|\bxit\(|@pytest\.mark\.skip|t\.Skip\(/.test(l)
		)
	)
		warnings.push('Adds a skipped or focused test (.skip, .only or similar)');
	const locks = files.filter((f) => LOCKFILES.test(f.path));
	const manifests = files.filter((f) =>
		/(^|\/)(package\.json|Cargo\.toml|pyproject\.toml|Gemfile|composer\.json|go\.mod)$/.test(f.path)
	);
	if (locks.length && !manifests.length)
		warnings.push(`Changes ${locks.map((f) => f.path).join(', ')} without a dependency change`);
	return warnings;
}

// What a ticket branch is compared with: origin's copy of its base when there is one, since the local
// branch of that name may be behind and would count other people's commits as the ticket's.
async function baseRef(git, base) {
	if (!base) return 'HEAD@{upstream}';
	const remote = `refs/remotes/origin/${base}`;
	return (await git(['rev-parse', '--verify', '--quiet', remote]).catch(() => ''))
		? `origin/${base}`
		: base;
}

/** The branch's changes against its base, for writing the PR description. Read-only. */
export async function conductorDiff(userId, workspaceId, base) {
	const w = host(userId).store.get('workspaces', workspaceId);
	const git = (args) => command('git', args, { cwd: w.path, timeout: 30000 }).catch(() => '');
	const range = `${await baseRef(git, base)}...HEAD`;
	const [stat, log, diff] = await Promise.all([
		git(['diff', '--stat', range]),
		git(['log', '--format=%s', range]),
		git(['diff', range])
	]);
	return { stat, log, diff };
}
