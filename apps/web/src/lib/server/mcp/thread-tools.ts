// Older context from the agent's own thread: what the summary and recent messages left out. Read-only,
// and limited to the thread the agent's token belongs to.
import { z } from 'zod';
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
			'Read whole messages of this thread, starting at an index from thread_search (up to `count` messages or about 20k characters).',
		write: false,
		input: z.object({
			index: z.number().int().min(0),
			count: z.number().int().min(1).max(10).default(1)
		}),
		run: async (ctx, i) => readThread(ctx.agent.chat as Chat, i.index, i.count)
	})
];
