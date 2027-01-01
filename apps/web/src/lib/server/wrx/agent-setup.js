/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS, like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of wrx.
// First-run agent setup: which agent CLIs are installed and signed in, the commands that install them
// and sign in (run in a setup terminal, see terminal.js), and a test that each one really answers.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from './acp.js';
import { agentEnv, command } from './core.js';

// Installs go to ~/.npm-global when they use npm, so they never need sudo. Workbench looks there
// (agentSearchPath) even though a terminal's PATH may not.
const NPM = 'npm install -g --prefix "$HOME/.npm-global"';
export const AGENTS = [
	{
		id: 'claude',
		name: 'Claude Code',
		by: 'Anthropic',
		bin: 'claude',
		install: 'curl -fsSL https://claude.ai/install.sh | bash',
		login: 'claude auth login',
		loginNote: 'A browser window opens. Sign in with your Claude account, then come back here.'
	},
	{
		id: 'codex',
		name: 'Codex',
		by: 'OpenAI',
		bin: 'codex',
		install: `${NPM} @openai/codex`,
		login: 'codex login',
		loginNote: 'A browser window opens. Sign in with your ChatGPT account, then come back here.'
	},
	{
		id: 'grok',
		name: 'Grok Build',
		by: 'SpaceXAI',
		bin: 'grok',
		install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
		login: 'grok login',
		loginNote: 'A browser window opens. Sign in with your Grok account, then come back here.'
	},
	{
		id: 'opencode',
		name: 'OpenCode',
		by: 'ACP · many model providers, local ones too',
		bin: 'opencode',
		acp: 'opencode acp',
		install: `${NPM} opencode-ai`,
		login: 'opencode auth login',
		loginNote: 'Pick a provider with the arrow keys and Enter, then follow its sign-in steps.'
	},
	{
		id: 'gemini',
		name: 'Gemini',
		by: 'ACP · Google',
		bin: 'gemini',
		acp: 'gemini --acp',
		install: `${NPM} @google/gemini-cli`,
		login: 'gemini',
		loginNote:
			'Choose "Sign in with Google" and finish in the browser. Once it shows a prompt, type /quit.'
	}
];

// Latest test per agent id, kept until the server restarts.
const tests = new Map();
let cache = null;
let checking = null;

// `loggedIn` is true, false, or null when this CLI can't say (the test tells).
async function signedIn(agent, env) {
	if (agent.id === 'claude') {
		let out;
		try {
			out = await command('claude', ['auth', 'status', '--json'], { timeout: 10000, env });
		} catch (error) {
			// It exits non-zero when signed out, still printing its JSON.
			out = String(error.stdout || '');
		}
		try {
			return !!JSON.parse(out).loggedIn;
		} catch {
			return null;
		}
	}
	if (agent.id === 'codex')
		try {
			await command('codex', ['login', 'status'], { timeout: 10000, env });
			return true;
		} catch (error) {
			return typeof error.code === 'number' ? false : null;
		}
	if (agent.id === 'grok')
		try {
			const out = await command('grok', ['whoami', '--format', 'json'], { timeout: 10000, env });
			return !!JSON.parse(out).isAuthenticated;
		} catch (error) {
			try {
				return !!JSON.parse(String(error.stdout || '')).isAuthenticated;
			} catch {
				return typeof error.code === 'number' ? false : null;
			}
		}
	return null;
}

// Status commands take seconds and sign-in rarely changes, so the state route checks once and then
// reads the saved result. Only Set up agents rechecks (`fresh`): when it opens and after each step.
export async function agentStatus(fresh = false) {
	if (!fresh && cache) return cache;
	checking ??= checkAgents().finally(() => (checking = null));
	return checking;
}

// Start the one check when the server loads this, so the first page load doesn't wait on it.
agentStatus().catch(() => {});

async function checkAgents() {
	const env = agentEnv();
	const value = await Promise.all(
		AGENTS.map(async (agent) => {
			let version;
			try {
				version = (await command(agent.bin, ['--version'], { timeout: 10000, env })).split('\n')[0];
			} catch {
				return { ...agent, installed: false, loggedIn: null, test: tests.get(agent.id) || null };
			}
			return {
				...agent,
				installed: true,
				version,
				loggedIn: await signedIn(agent, env),
				test: tests.get(agent.id) || null
			};
		})
	);
	cache = value;
	return value;
}

// Asks the agent for one word, or for ACP agents opens a session, which fails when signed out.
// `acpCommand` tests a custom ACP agent from Settings.
export async function testAgent(id, acpCommand) {
	const agent = AGENTS.find((a) => a.id === id);
	const acp = acpCommand || agent?.acp;
	if (!agent && !acp) throw new Error('Unknown agent');
	const env = agentEnv();
	const cwd = os.homedir();
	const started = Date.now();
	let result;
	try {
		if (acp) {
			const [bin, ...args] = acp.split(/\s+/);
			await jsonLines(bin, args, env, 60000, (write, listen) => {
				const client = new AcpClient(write, { emit: () => {}, writes: () => false });
				listen((msg) => client.receive(msg));
				return client
					.start({ cwd, sessionId: null, model: '', mcp: () => [] })
					.finally(() => client.close());
			});
			result = { ok: true, message: 'It started a session.' };
		} else {
			const prompt = 'Reply with just the word OK.';
			const out = await command(
				agent.bin,
				agent.id === 'codex' ? ['exec', '--skip-git-repo-check', prompt] : ['-p', prompt],
				{ timeout: 120000, env, cwd }
			);
			result = { ok: true, message: `It answered: ${out.split('\n').pop().slice(0, 80)}` };
		}
	} catch (error) {
		const detail =
			error.code === 'ENOENT'
				? `${agent?.bin || 'The command'} isn't installed`
				: error.killed
					? "It didn't answer within 2 minutes"
					: String(error.stderr || error.stdout || error.message)
							.trim()
							.split('\n')
							.slice(-3)
							.join(' ')
							.slice(0, 300);
		result = { ok: false, message: detail || 'It failed without saying why' };
	}
	result.at = new Date().toISOString();
	result.seconds = Math.round((Date.now() - started) / 1000);
	if (agent) tests.set(agent.id, result);
	// A test usually follows an install or sign-in, which can change what models the agent offers.
	models.clear();
	return result;
}

// Runs `bin` talking JSON lines on stdin and stdout, until `talk(write, listen)` settles or the time
// runs out, then kills it. `listen(fn)` gets every JSON message the process prints.
async function jsonLines(bin, args, env, timeout, talk) {
	const child = spawn(bin, args, { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
	child.stdin.on('error', () => {}); // a process that exited early: its exit rejects below
	let stderr = '';
	let pending = '';
	let receive = () => {};
	try {
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`It didn't answer within ${timeout / 1000} seconds`)),
				timeout
			);
			child.on('error', (error) =>
				reject(error.code === 'ENOENT' ? new Error(`${bin} isn't installed`) : error)
			);
			child.on('exit', () =>
				reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || 'It exited early'))
			);
			child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
			child.stdout.on('data', (d) => {
				const lines = (pending + d).split('\n');
				pending = lines.pop();
				for (const line of lines) {
					let msg;
					try {
						msg = JSON.parse(line);
					} catch {
						continue; // not JSON: a log line some agents print on stdout
					}
					receive(msg);
				}
			});
			Promise.resolve(
				talk(
					(line) => child.stdin.write(line),
					(fn) => (receive = fn)
				)
			)
				.then(resolve, reject)
				.finally(() => clearTimeout(timer));
		});
	} finally {
		child.kill();
	}
}

// Model pickers list what each CLI says it offers right now, asked when a picker opens. Answers are
// kept an hour (a failure a minute), and a stale one is shown while a new one is fetched. Claude and
// Codex answer without a prompt, so nothing is spent; an ACP agent opens and drops one empty session.
const MODELS_TTL = 60 * 60 * 1000;
const MODELS_RETRY = 60 * 1000;
const models = new Map();
// When a CLI can't be asked. Aliases always mean the newest model of their family.
const CLAUDE_ALIASES = [
	['opus', 'Opus — newest'],
	['sonnet', 'Sonnet — newest'],
	['haiku', 'Haiku — newest']
];

/** @param {{ id: string, name: string, command: string }[]} acpAgents from Settings → ACP agents */
export async function agentModels(acpAgents = []) {
	const env = agentEnv();
	const sources = {
		claude: {
			fallback: () => CLAUDE_ALIASES.map(([value, label]) => ({ value, label })),
			// The stream-json `initialize` handshake lists the models this account can pick.
			fetch: () =>
				jsonLines(
					'claude',
					['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
					env,
					20000,
					(write, listen) =>
						new Promise((resolve, reject) => {
							listen((msg) => {
								if (msg.type !== 'control_response') return;
								const list = msg.response?.response?.models;
								if (!Array.isArray(list)) return reject(new Error('No model list'));
								const found = list
									.filter((m) => typeof m?.value === 'string' && m.value !== 'default')
									.map((m) => ({
										value: m.value,
										label: m.overflow
											? `${m.displayName || m.value} · ${m.value}`
											: `${m.displayName || m.value}${m.description ? ` — ${m.description}` : ''}`
									}));
								// Not listed, but the CLI takes it, and Conductor's Builder uses it.
								if (!found.some((m) => m.value === 'best'))
									found.unshift({ value: 'best', label: 'Best — strongest model you can use' });
								resolve(found);
							});
							write(
								`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`
							);
						})
				)
		},
		codex: {
			// What the Codex CLI cached the last time it fetched its model list.
			fallback: () => {
				const file = path.join(
					process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
					'models_cache.json'
				);
				const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
				return (cache.models || [])
					.filter((m) => m.visibility === 'list' && typeof m.slug === 'string')
					.map((m) => ({ value: m.slug, label: m.display_name || m.slug }));
			},
			fetch: () =>
				jsonLines('codex', ['app-server'], env, 20000, (write, listen) => {
					const send = (msg) => write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
					return new Promise((resolve, reject) => {
						listen((msg) => {
							if (msg.id === 1 && !msg.error) {
								send({ method: 'initialized' });
								send({ id: 2, method: 'model/list', params: {} });
							} else if (msg.error) reject(new Error(msg.error.message || 'Codex refused'));
							else if (msg.id === 2)
								resolve(
									(msg.result?.data || [])
										.filter((m) => !m.hidden && typeof (m.model || m.id) === 'string')
										.map((m) => ({
											value: m.model || m.id,
											label: `${m.displayName || m.model || m.id}${m.isDefault ? ' (default)' : ''}`
										}))
								);
						});
						send({
							id: 1,
							method: 'initialize',
							params: { clientInfo: { name: 'workbench', version: '1' } }
						});
					});
				})
		},
		grok: {
			fallback: () => [{ value: 'grok-4.7', label: 'Grok 4.7' }],
			fetch: async () => {
				const out = await command('grok', ['models'], { timeout: 20000, env });
				return out.split('\n').flatMap((line) => {
					const m = /^\s*[*-]\s+(\S+)/.exec(line);
					return m
						? [{ value: m[1], label: m[1] + (/\(default\)/.test(line) ? ' (default)' : '') }]
						: [];
				});
			}
		}
	};
	for (const agent of acpAgents)
		sources[`acp:${agent.id}`] = {
			command: agent.command,
			fallback: () => [],
			fetch: () => {
				const [bin, ...args] = agent.command.split(/\s+/);
				return jsonLines(bin, args, env, 30000, async (write, listen) => {
					const client = new AcpClient(write, { emit: () => {}, writes: () => false });
					listen((msg) => client.receive(msg));
					try {
						await client.start({ cwd: os.homedir(), sessionId: null, model: '', mcp: () => [] });
						// The spec's model config option (options maybe grouped), else the older `models` field.
						const option = client.modelOption();
						const list = option
							? (option.options || []).flatMap((o) => (Array.isArray(o?.options) ? o.options : [o]))
							: (client.session?.models?.availableModels || []).map((m) => ({
									value: m?.modelId,
									name: m?.name,
									description: m?.description
								}));
						return list
							.filter((o) => typeof o?.value === 'string' && o.value)
							.map((o) => ({
								value: o.value,
								label: `${o.name || o.value}${o.description ? ` — ${o.description}` : ''}`
							}));
					} finally {
						client.close();
					}
				});
			}
		};
	const refresh = (key, source) => {
		const entry = {
			command: source.command,
			at: Date.now(),
			ttl: MODELS_TTL,
			value: source.fetch().catch(() => {
				entry.ttl = MODELS_RETRY;
				try {
					return source.fallback();
				} catch {
					return [];
				}
			})
		};
		// Keep showing the old list until the new one arrives.
		const old = models.get(key);
		models.set(key, old ? { ...old, refreshing: true } : entry);
		entry.value.then(() => models.set(key, entry));
		return old ? old.value : entry.value;
	};
	const lists = await Promise.all(
		Object.entries(sources).map(([key, source]) => {
			const entry = models.get(key);
			// An ACP agent whose command changed is a different agent: don't show its old list.
			if (entry && entry.command !== source.command) models.delete(key);
			if (!models.has(key) || (!entry.refreshing && Date.now() - entry.at > entry.ttl))
				return refresh(key, source);
			return entry.value;
		})
	);
	return Object.fromEntries(Object.keys(sources).map((key, i) => [key, lists[i]]));
}
