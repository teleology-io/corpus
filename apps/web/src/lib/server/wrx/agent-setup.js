/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS, like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of wrx.
// First-run agent setup: which agent CLIs are installed and signed in, the commands that install them
// and sign in (run in a setup terminal, see terminal.js), and a test that each one really answers.
import { spawn } from 'node:child_process';
import os from 'node:os';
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
	return null;
}

// The state route calls this on every refresh, so it never waits once a value is cached: a stale one
// is returned at once and rechecked in the background. Status commands can take seconds.
export async function agentStatus(fresh = false) {
	if (!fresh && cache) {
		if (Date.now() - cache.at >= 30000) checking ??= checkAgents().finally(() => (checking = null));
		return cache.value;
	}
	checking ??= checkAgents().finally(() => (checking = null));
	return checking;
}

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
	cache = { at: Date.now(), value };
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
			const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
			let stderr = '';
			let pending = '';
			const client = new AcpClient((line) => child.stdin.write(line), {
				emit: () => {},
				writes: () => false
			});
			try {
				await new Promise((resolve, reject) => {
					const timer = setTimeout(
						() => reject(new Error("It didn't answer within 60 seconds")),
						60000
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
						for (const line of lines)
							try {
								client.receive(JSON.parse(line));
							} catch {
								// Not JSON-RPC: a log line some agents print on stdout.
							}
					});
					client
						.start({ cwd, sessionId: null, mcp: () => [] })
						.then(resolve, reject)
						.finally(() => clearTimeout(timer));
				});
			} finally {
				client.close();
				child.kill();
			}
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
	cache = null;
	return result;
}
