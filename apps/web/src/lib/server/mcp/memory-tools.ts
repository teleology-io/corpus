// Project memory tools: save and search durable facts for the thread's own workspace
// (wrx/project-memory.js). Facts the human stated are standing instructions; the rest are context.
import { z } from 'zod';
import { threadFacts, threadMemory } from '../wrx/index.js';
import { tool as define, type Tool } from './protocol.js';
import type { AgentCtx } from './tools.js';

const tool = define<AgentCtx>();

export interface Fact {
	id: number;
	type: string;
	confidence: string;
	text: string;
	scope: 'worktree' | 'project';
	files: string[];
	possiblyStale?: string[];
	replaces?: number;
	replacedBy?: number;
	conflictsWith?: number;
	pinned: boolean;
	source: { chatId: string | null; thread: string | null; by: string | null; promptedBy?: string };
	createdAt: string;
}
type HashOf = (rel: string) => string | null | undefined;
/** The slice of wrx/project-memory.js's ProjectMemory these tools use. */
export interface Facts {
	remember(workspaceId: string, input: Record<string, unknown>): Fact;
	recall(
		workspaceId: string,
		query: string,
		opts: { limit: number; includeReplaced: boolean; hashOf: HashOf }
	): Fact[];
	forFile(workspaceId: string, rel: string, hashOf: HashOf): Fact[];
	delete(workspaceId: string, id: number, opts: { ownOnly: boolean }): { deleted: number };
}
export const factsOf = (ctx: AgentCtx) =>
	threadFacts(ctx.agent.userId, ctx.agent.chat) as Promise<{
		facts: Facts;
		workspaceId: string;
		hashOf: HashOf;
	}>;

const NOTE =
	"Facts with confidence instruction are the human's standing instructions: follow them unless the human says otherwise in this thread. Other facts are context saved by earlier threads: the human in this thread takes precedence, and a fact may be out of date (possiblyStale lists linked files changed since it was saved).";

// Not write tools, like repo_describe: they touch only the harness's own memory, not the human's
// data. forget deletes, so it needs write access.
export const memory: Tool<AgentCtx>[] = [
	tool({
		name: 'remember',
		description:
			"Save one durable fact about this project for later threads: a decision and why, a convention, a gotcha, or a lasting preference the human stated. One fact per call, a self-contained sentence. Save it only once it is confirmed or the human said it. Never save secrets, credentials, tool output, temporary failures or details of only the current task. It is visible to this worktree's threads; the human can make it project-wide. If it updates an existing fact (see recall), pass that fact's id as `replaces`; if it contradicts one and you can't tell which is right, pass `conflictsWith`.",
		write: false,
		input: z.object({
			text: z.string().trim().min(8).max(500),
			type: z.enum(['decision', 'convention', 'gotcha', 'preference']),
			confidence: z
				.enum(['instruction', 'confirmed', 'inferred'])
				.describe(
					"instruction: the human stated it in this thread (the fact is linked to the human's latest message); confirmed: you verified it in the code or by running it; inferred: likely but unverified"
				),
			files: z
				.array(z.string().trim().min(1).max(4096))
				.max(10)
				.default([])
				.describe('Workspace-relative paths the fact is about; it is flagged when they change'),
			replaces: z.number().int().positive().optional(),
			conflictsWith: z.number().int().positive().optional()
		}),
		run: async (ctx, i) => {
			const { facts, workspaceId, hashOf } = await factsOf(ctx);
			const chat = ctx.agent.chat as {
				id: string;
				title: string;
				messages?: { id: string; role: string }[];
			};
			const files = i.files.map((p) => p.replace(/^\.?\/+/, ''));
			// The index refreshes at most every few seconds; a file the agent just edited must be hashed
			// as it is now, or the new fact would start out flagged possibly stale.
			if (files.length)
				await (
					(await threadMemory(ctx.agent.userId, ctx.agent.chat)) as {
						refresh(o: { force: boolean }): Promise<unknown>;
					}
				).refresh({ force: true });
			return facts.remember(workspaceId, {
				...i,
				files: files.map((p) => ({ path: p, hash: hashOf(p) ?? null })),
				sourceChat: chat.id,
				sourceTitle: chat.title,
				sourceMessage: chat.messages?.findLast((m) => m.role === 'user')?.id ?? null,
				by: ctx.agent.member.handle
			});
		}
	}),
	tool({
		name: 'recall',
		description: `Search this project's memory: facts earlier threads saved (decisions, conventions, gotchas, preferences), best match first. Facts replaced by newer ones are left out unless includeReplaced. ${NOTE}`,
		write: false,
		input: z.object({
			query: z.string().trim().min(1).max(300),
			limit: z.number().int().min(1).max(30).default(10),
			includeReplaced: z.boolean().default(false)
		}),
		run: async (ctx, i) => {
			const { facts, workspaceId, hashOf } = await factsOf(ctx);
			return {
				note: NOTE,
				facts: facts.recall(workspaceId, i.query, {
					limit: i.limit,
					includeReplaced: i.includeReplaced,
					hashOf
				})
			};
		}
	}),
	tool({
		name: 'forget',
		description:
			"Permanently delete one of this worktree's facts, only when the human asks or the fact is plainly wrong. Project-wide facts can't be deleted here; only the human can, from Workbench. To update a fact, remember the new one with `replaces` instead, so the history stays.",
		write: true,
		input: z.object({ id: z.number().int().positive() }),
		run: async (ctx, i) => {
			const { facts, workspaceId } = await factsOf(ctx);
			return facts.delete(workspaceId, i.id, { ownOnly: true });
		}
	})
];
