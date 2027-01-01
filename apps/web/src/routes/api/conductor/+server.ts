import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, requireCtx } from '#lib/server/ctx.js';
import {
	addRepo,
	board,
	clearDone,
	COLUMNS,
	confirmPlan,
	createCard,
	moveCard,
	requireConductor,
	searchLinear,
	sendBack,
	startTicket
} from '#lib/server/conductor.js';
import { setSetting } from '#lib/server/settings.js';

export const GET: RequestHandler = async ({ locals }) => {
	const ctx = requireCtx(locals);
	requireConductor(ctx.user.email);
	return Response.json(await board(ctx.userId));
};

// The ticket's Designer agent: claude, codex, grok or acp:<id>, and a model (empty: the agent's default).
const designer = z
	.object({
		provider: z.string().regex(/^(claude|codex|grok|acp:[\w.-]+)$/),
		model: z.string().trim().max(100).default('')
	})
	.nullable()
	.optional();

const input = z.discriminatedUnion('action', [
	z.object({ action: z.literal('plan'), cardIds: z.array(z.string().uuid()).max(100) }),
	z.object({ action: z.literal('move'), cardId: z.string().uuid(), column: z.enum(COLUMNS) }),
	z.object({
		action: z.literal('clear_done'),
		cardIds: z.array(z.string().uuid()).min(1).max(500)
	}),
	z.object({
		action: z.literal('send_back'),
		cardId: z.string().uuid(),
		note: z.string().trim().min(1).max(4000)
	}),
	z.object({
		action: z.literal('start'),
		cardId: z.string().uuid(),
		repoPaths: z.array(z.string().max(4096)).max(20).optional(),
		kickoff: z.string().max(20000).optional(),
		designer
	}),
	z.object({
		action: z.literal('create'),
		title: z.string().trim().min(1).max(300),
		body: z.string().max(20000).default(''),
		column: z.enum(COLUMNS).default('inbox'),
		source: z
			.object({
				provider: z.string().trim().min(1).max(40),
				ref: z.string().trim().max(100),
				url: z.string().url().max(2000)
			})
			.nullable()
			.optional(),
		repoPaths: z.array(z.string().max(4096)).max(20).optional(),
		kickoff: z.string().max(20000).optional(),
		designer,
		start: z.boolean().optional()
	}),
	z.object({ action: z.literal('linear_search'), term: z.string().trim().min(1).max(200) }),
	z.object({
		action: z.literal('add_repo'),
		cardId: z.string().uuid(),
		repoPath: z.string().max(4096)
	}),
	z.object({
		action: z.literal('settings'),
		repoPath: z.string().trim().max(4000).optional(),
		readyWhen: z.enum(['draft_pr', 'ci_green']).optional(),
		preReview: z.boolean().optional(),
		maxRunning: z.number().int().min(1).max(10).optional(),
		repoNotes: z.record(z.string().max(4096), z.string().trim().max(500)).optional()
	})
]);

export const POST: RequestHandler = async ({ locals, request }) => {
	const ctx = requireCtx(locals);
	requireConductor(ctx.user.email);
	const i = await body(request, input);
	switch (i.action) {
		case 'plan':
			await confirmPlan(ctx.userId, ctx.tz, i.cardIds);
			break;
		case 'move':
			await moveCard(ctx.userId, i.cardId, i.column);
			break;
		case 'clear_done':
			await clearDone(ctx.userId, i.cardIds);
			break;
		case 'send_back':
			await sendBack(ctx.userId, i.cardId, i.note);
			break;
		case 'start':
			await startTicket(ctx.userId, i.cardId, i.repoPaths, i.kickoff, '', false, i.designer);
			break;
		case 'create': {
			const { action: _, ...card } = i;
			const made = await createCard(ctx.userId, card);
			return Response.json({ ...(await board(ctx.userId)), made });
		}
		case 'linear_search':
			return Response.json({ issues: await searchLinear(ctx.userId, i.term) });
		case 'add_repo':
			await addRepo(ctx.userId, i.cardId, i.repoPath);
			break;
		case 'settings':
			if (i.repoPath !== undefined) await setSetting(ctx.userId, 'conductor.repoPath', i.repoPath);
			if (i.readyWhen) await setSetting(ctx.userId, 'conductor.readyWhen', i.readyWhen);
			if (i.preReview !== undefined)
				await setSetting(ctx.userId, 'conductor.preReview', i.preReview);
			if (i.maxRunning !== undefined)
				await setSetting(ctx.userId, 'conductor.maxRunning', i.maxRunning);
			if (i.repoNotes)
				await setSetting(
					ctx.userId,
					'conductor.repoNotes',
					JSON.stringify(Object.fromEntries(Object.entries(i.repoNotes).filter(([, v]) => v)))
				);
			break;
	}
	return Response.json(await board(ctx.userId));
};
