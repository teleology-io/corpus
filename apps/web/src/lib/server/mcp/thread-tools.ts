// Older context from the agent's own thread: what the summary and recent messages left out. Read-only,
// and limited to the thread the agent's token belongs to.
import { z } from 'zod';
import { agentModels } from '../wrx/agent-setup.js';
import { host } from '../wrx/index.js';
import { readThread, searchThread } from '../wrx/thread-search.js';
import { tool as define, type Tool } from './protocol.js';
import type { AgentCtx } from './tools.js';

const tool = define<AgentCtx>();
type Chat = Parameters<typeof searchThread>[0];

export const thread: Tool<AgentCtx>[] = [
	tool({
		name: 'thread_search',
		description:
			"Search this thread's full message history (the human's and agents' messages, not tool output) for a detail the summary or recent messages don't have: an earlier decision and its reason, a file, a number, something the human said. Best match first, with an excerpt; read a whole message with thread_read. Use it only when you need something specific.",
		write: false,
		input: z.object({
			query: z
				.string()
				.trim()
				.min(1)
				.max(300)
				.describe('Distinctive words or names, not a sentence'),
			limit: z.number().int().min(1).max(20).default(5)
		}),
		run: async (ctx, i) => ({
			total: (ctx.agent.chat as Chat).messages.length,
			results: searchThread(ctx.agent.chat as Chat, i.query, { limit: i.limit })
		})
	}),
	tool({
		name: 'thread_read',
		description:
			'Read whole messages of this thread (up to `count` messages or about 20k characters), starting at an index from thread_search, or at a message the human referenced as `[msg <id> …]` (pass that id as `message`).',
		write: false,
		input: z.object({
			index: z.number().int().min(0).optional(),
			message: z
				.string()
				.trim()
				.min(4)
				.max(64)
				.optional()
				.describe('Id from a [msg <id> …] reference'),
			count: z.number().int().min(1).max(10).default(1)
		}),
		run: async (ctx, i) => {
			const chat = ctx.agent.chat as Chat;
			const index = i.message
				? chat.messages.findIndex((m: { id: string }) => m.id.startsWith(i.message!))
				: (i.index ?? -1);
			if (index < 0)
				throw new Error(
					i.message ? `No message ${i.message} in this thread` : 'Pass index or message'
				);
			return readThread(chat, index, i.count);
		}
	})
];

// How many agents the lead may have added at once, so a thread can't fan out into a token sink.
const MAX_ADDED = 4;
type Member = { id: string; handle: string; addedBy?: string };
const leadOnly = (ctx: AgentCtx) => {
	const chat = ctx.agent.chat as { id: string; leadId: string; members: Member[] };
	if (ctx.agent.member.id !== chat.leadId) throw new Error('Only the thread lead can do this');
	return chat;
};

// The thread lead's team tools: add a focused agent for one task, dismiss it when it has reported.
// Not `write`: they change who is in this thread, not files or the human's data, and leads usually
// run read-only (assess).
export const team: Tool<AgentCtx>[] = [
	tool({
		name: 'agent_models',
		description:
			'List the models each agent CLI (claude, codex, grok, ACP agents) offers right now, for thread_add_agent.',
		write: false,
		input: z.object({}),
		run: async (ctx) => agentModels(host(ctx.userId).store.state.acpAgents)
	}),
	tool({
		name: 'thread_add_agent',
		description: `Add an agent to this thread for one self-contained task (up to ${MAX_ADDED} added at a time). It sees only messages from its joining on, so after adding it, @mention it in your reply with a complete brief: the task, the files it may change and must not touch, and how it proves the work is done. Pick the cheapest model that can reliably do the task (exploring, searching, small edits: a fast model; design, tricky bugs, review: the strongest) and move up if it struggles. Codex suits only narrow, precisely specified slices. Do small tasks yourself instead. Dismiss it with thread_dismiss_agent once it has reported.`,
		write: false,
		input: z.object({
			name: z
				.string()
				.trim()
				.min(1)
				.max(40)
				.describe('Its purpose as a short label, e.g. "Autosave worker"'),
			provider: z.string().max(100).default('claude').describe('claude, codex, grok or acp:<id>'),
			model: z
				.string()
				.max(100)
				.default('')
				.describe('A value from agent_models; empty for the default'),
			mode: z
				.enum(['assess', 'implement', 'review'])
				.default('implement')
				.describe('implement may edit files; assess and review are read-only'),
			role: z.string().trim().min(1).max(4000).describe('One or two sentences on what it owns')
		}),
		run: async (ctx, i) => {
			const chat = leadOnly(ctx);
			if (chat.members.filter((m) => m.addedBy).length >= MAX_ADDED)
				throw new Error(
					`You already added ${MAX_ADDED} agents. Dismiss one that has finished first.`
				);
			const m = host(ctx.userId).engine.addMember(chat.id, i, ctx.agent.member);
			return { handle: `@${m.handle}`, name: m.name, model: m.model || 'default' };
		}
	}),
	tool({
		name: 'thread_dismiss_agent',
		description:
			'Remove an agent you added with thread_add_agent once its task is reported or no longer needed. Agents the human added stay.',
		write: false,
		input: z.object({ handle: z.string().trim().min(1).max(60).describe('e.g. @autosave-worker') }),
		run: async (ctx, i) => {
			const chat = leadOnly(ctx);
			const handle = i.handle.replace(/^@/, '');
			const m = chat.members.find((x) => x.handle === handle);
			if (!m) throw new Error(`No agent @${handle} in this thread`);
			if (!m.addedBy) throw new Error(`@${handle} was added by the human; ask @you to remove it`);
			host(ctx.userId).engine.removeMember(chat.id, m.id, ctx.agent.member);
			return { dismissed: `@${handle}` };
		}
	})
];
