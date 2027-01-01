// Workbench as an Agent Client Protocol client (agentclientprotocol.com): JSON-RPC 2.0 over an agent
// process's stdio. One AcpClient per thread member's process. It turns the agent's session/update
// notifications into the same stream events Claude prints, so a turn renders the same way whatever
// agent ran it.
//
// Workbench advertises no fs or terminal capability, so agents use their own file and shell tools.
// That means Workbench can't confine them: permission requests are answered by the member's mode,
// but an agent may act without asking. The engine treats every ACP member as a writer for locking.
import fs from 'node:fs';

/** @typedef {any} Json A message from the agent process: untrusted, shape unchecked. */

const PROTOCOL_VERSION = 1;
const SAFE_KINDS = new Set(['read', 'search', 'think', 'fetch']);
/** @type {Record<string, string>} */
const TOOL_NAMES = { read: 'Read', edit: 'Edit', delete: 'Edit', move: 'Edit', execute: 'Bash' };
// Stop reasons that end a turn normally; any other one fails it with the reason.
const CLEAN_STOPS = new Set(['end_turn', 'cancelled']);

/**
 * Parses one "Name: command args" line per agent. Arguments are split on spaces, without quoting.
 * @param {unknown} text
 */
export function parseAcpAgents(text) {
	/** @type {{ id: string, name: string, command: string }[]} */
	const agents = [];
	for (const line of String(text ?? '').split('\n')) {
		const m = /^\s*([^:]{1,40}?)\s*:\s*(\S.*?)\s*$/.exec(line);
		if (!m) {
			if (line.trim()) throw new Error(`Write each agent as "Name: command", not "${line.trim()}"`);
			continue;
		}
		const id = m[1]
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '');
		if (!id) throw new Error(`"${m[1]}" needs a letter or number in its name`);
		if (agents.some((a) => a.id === id)) throw new Error(`Two agents are named "${m[1]}"`);
		agents.push({ id, name: m[1], command: m[2].slice(0, 500) });
	}
	if (agents.length > 20) throw new Error('Up to 20 ACP agents');
	return agents;
}

export class AcpClient {
	/**
	 * @param {(line: string) => void} write sends one JSON-RPC message line to the agent's stdin
	 * @param {{ emit: (event: object) => void, writes: () => boolean, allow?: (toolCall: Json) => boolean }} hooks
	 *   `emit` receives Claude-style stream events; `writes` says whether the member may change files
	 *   right now; `allow`, when given, decides each permission request instead
	 */
	constructor(write, hooks) {
		this.write = write;
		this.hooks = hooks;
		this.nextId = 1;
		/** @type {Map<number, { resolve: (value: Json) => void, reject: (error: Error) => void }>} */
		this.pending = new Map();
		/** @type {Json} */
		this.capabilities = {};
		/** @type {string | null} */
		this.sessionId = null;
		this.replaying = false;
		/** @type {{ kind: string | null, text: string }} */
		this.buffer = { kind: null, text: '' };
		/** @type {number | null} */
		this.cost = null;
		/** @type {Promise<string> | undefined} */
		this.ready = undefined;
		/** @type {Json} what session/new or session/load returned */
		this.session = null;
	}
	/**
	 * @param {string} method
	 * @param {object} params
	 * @returns {Promise<Json>}
	 */
	request(method, params) {
		const id = this.nextId++;
		this.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
	}
	/**
	 * Starts or reloads the session, on `model` and in session mode `mode` when given. `mcp(capabilities)`
	 * returns the MCP servers to offer.
	 * @param {{ cwd: string, sessionId: string | null, model: string, mode?: string, mcp: (capabilities: Json) => object[] }} options
	 */
	start({ cwd, sessionId, model, mode, mcp }) {
		this.ready = (async () => {
			const init = await this.request('initialize', {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: 'workbench', version: '1' }
			});
			this.capabilities = init?.agentCapabilities || {};
			const mcpServers = mcp(this.capabilities);
			let session = null;
			if (sessionId && this.capabilities.loadSession) {
				// The agent replays the conversation as updates; the thread already shows it.
				this.replaying = true;
				try {
					session = (await this.request('session/load', { sessionId, cwd, mcpServers })) || {};
					this.sessionId = sessionId;
				} catch {
					// A session the agent no longer has: start a new one below.
				} finally {
					this.replaying = false;
				}
			}
			if (!session) {
				session = (await this.request('session/new', { cwd, mcpServers })) || {};
				this.sessionId = session.sessionId;
				if (!this.sessionId) throw new Error('The agent did not return a session');
			}
			this.session = session;
			if (model) {
				// The spec's config option first, then the older `models` field some agents still send.
				const option = this.modelOption();
				if (option) {
					if (option.currentValue !== model)
						await this.request('session/set_config_option', {
							sessionId: this.sessionId,
							configId: option.id,
							value: model
						});
				} else if (Array.isArray(session.models?.availableModels)) {
					if (session.models.currentModelId !== model)
						await this.request('session/set_model', { sessionId: this.sessionId, modelId: model });
				} else
					throw new Error(
						`This agent doesn't let Workbench pick its model. Choose "Agent default" for it, and set the model in the agent's own config.`
					);
			}
			if (mode && session.modes?.currentModeId !== mode)
				await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode });
			return /** @type {string} */ (this.sessionId);
		})();
		return this.ready;
	}
	/** @returns {Json} the session's model setting (spec "Session Config Options"), if it has one */
	modelOption() {
		return (this.session?.configOptions || []).find(
			(/** @type {Json} */ o) => o?.category === 'model' && o.type === 'select'
		);
	}
	/**
	 * Runs one turn and always ends it with a `result` event. Resolves false when the session itself
	 * failed to start, so the caller can drop the process. `text` gets the session the turn runs in,
	 * which is a new one when the agent couldn't reload the old. It returns null when the turn was
	 * stopped meanwhile, and then nothing is sent.
	 * @param {(sessionId: string) => string | null | Promise<string | null>} text
	 * @param {{ type: string, path: string }[]} images
	 */
	async prompt(text, images = []) {
		let sessionId;
		try {
			sessionId = await this.ready;
		} catch (error) {
			this.hooks.emit({
				type: 'result',
				is_error: true,
				result: `Agent failed to start: ${error instanceof Error ? error.message : error}`
			});
			return false;
		}
		const body = await text(String(sessionId));
		if (body === null) return true;
		/** @type {object[]} */
		const prompt = [{ type: 'text', text: body }];
		if (this.capabilities.promptCapabilities?.image)
			for (const i of images)
				prompt.push({
					type: 'image',
					mimeType: i.type,
					data: fs.readFileSync(i.path).toString('base64')
				});
		/** @type {{ is_error: boolean, result?: string }} */
		let result;
		try {
			const { stopReason } = await this.request('session/prompt', {
				sessionId: this.sessionId,
				prompt
			});
			result = CLEAN_STOPS.has(stopReason)
				? { is_error: false }
				: { is_error: true, result: `Agent stopped: ${stopReason || 'no reason given'}` };
		} catch (error) {
			result = { is_error: true, result: error instanceof Error ? error.message : String(error) };
		}
		this.flush();
		this.hooks.emit({
			type: 'result',
			session_id: this.sessionId,
			...result,
			// Cumulative, like Claude's; the engine keeps only what this turn added.
			...(this.cost !== null ? { total_cost_usd: this.cost } : {})
		});
		return true;
	}
	/** Stops the running turn (spec `session/cancel`); its `session/prompt` then ends "cancelled". */
	cancel() {
		if (this.sessionId)
			this.write(
				`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })}\n`
			);
	}
	/**
	 * One parsed message from the agent's stdout.
	 * @param {Json} msg
	 */
	receive(msg) {
		if (msg.id != null && !msg.method) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			if (msg.error) p.reject(new Error(msg.error.message || `ACP error ${msg.error.code}`));
			else p.resolve(msg.result);
			return;
		}
		if (msg.method === 'session/update') {
			if (!this.replaying) this.update(msg.params?.update || {});
			return;
		}
		if (msg.id == null) return;
		/** @type {object} */
		let reply = { error: { code: -32601, message: `Workbench does not support ${msg.method}` } };
		if (msg.method === 'session/request_permission') {
			// Writers get every tool; read-only members only tools that don't change anything.
			const { toolCall, options = [] } = msg.params || {};
			const allow = this.hooks.allow
				? this.hooks.allow(toolCall)
				: this.hooks.writes() || SAFE_KINDS.has(toolCall?.kind);
			const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
			const option = kinds
				.map((k) => options.find((/** @type {Json} */ o) => o.kind === k))
				.find(Boolean);
			reply = {
				result: {
					outcome: option
						? { outcome: 'selected', optionId: option.optionId }
						: { outcome: 'cancelled' }
				}
			};
		}
		this.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })}\n`);
	}
	// Streamed message and thought chunks are joined until something else happens.
	flush() {
		const { kind, text } = this.buffer;
		this.buffer = { kind: null, text: '' };
		if (!text) return;
		const content =
			kind === 'thought' ? { type: 'thinking', thinking: text } : { type: 'text', text };
		this.hooks.emit({ type: 'assistant', message: { content: [content] } });
	}
	/** @param {Json} u one session/update payload */
	update(u) {
		const kind =
			u.sessionUpdate === 'agent_message_chunk'
				? 'text'
				: u.sessionUpdate === 'agent_thought_chunk'
					? 'thought'
					: null;
		if (kind) {
			if (this.buffer.kind !== kind) this.flush();
			this.buffer.kind = kind;
			if (u.content?.type === 'text') this.buffer.text += u.content.text;
			return;
		}
		if (u.sessionUpdate === 'usage_update') {
			if (u.cost?.currency === 'USD' && typeof u.cost.amount === 'number')
				this.cost = u.cost.amount;
			if (typeof u.used === 'number') this.hooks.emit({ type: 'usage', used: u.used });
			return;
		}
		this.flush();
		if (u.sessionUpdate === 'tool_call') {
			const where = u.locations?.[0]?.path;
			const name = TOOL_NAMES[u.kind] || u.title || u.kind || 'tool';
			const input =
				u.kind === 'execute'
					? { command: u.rawInput?.command ?? u.title }
					: where
						? { file_path: where }
						: { description: u.title };
			this.hooks.emit({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', id: u.toolCallId, name, input }] }
			});
		}
		if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update')
			if (u.status === 'completed' || u.status === 'failed')
				this.hooks.emit({
					type: 'user',
					message: {
						content: [
							{
								type: 'tool_result',
								tool_use_id: u.toolCallId,
								is_error: u.status === 'failed',
								content:
									(u.content || [])
										.map((/** @type {Json} */ c) =>
											c.type === 'content' && c.content?.type === 'text'
												? c.content.text
												: c.type === 'diff'
													? `Edited ${c.path}`
													: ''
										)
										.filter(Boolean)
										.join('\n') || (u.rawOutput ? JSON.stringify(u.rawOutput) : '')
							}
						]
					}
				});
		if (u.sessionUpdate === 'plan')
			this.hooks.emit({
				type: 'plan',
				todos: (u.entries || []).map((/** @type {Json} */ e) => ({
					content: String(e.content ?? ''),
					status: e.status
				}))
			});
	}
	// Rejects requests still waiting when the process goes away.
	close() {
		for (const p of this.pending.values()) p.reject(new Error('Agent process exited'));
		this.pending.clear();
	}
}
