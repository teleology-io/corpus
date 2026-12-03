import { error } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { body, requireCtx } from '#lib/server/ctx.js';
import { workbenchAllowed } from '#lib/server/wrx/access.js';
import { conductorSettings } from '#lib/server/conductor.js';
import {
	approvePlan,
	deleteTask,
	searchLinear,
	sendBackTask,
	startTask,
	syncTasks,
	taskRepos,
	watch
} from '#lib/server/task-runs.js';

/** Workbench task runs: the repositories a workspace's tasks can run in, and the run's actions. */
export const GET: RequestHandler = async ({ locals, url }) => {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Workbench is not enabled for this account');
	// Opening the Tasks tab also picks up runs left going before a restart.
	if (syncTasks(ctx.userId)) watch(ctx.userId);
	const workspaceId = url.searchParams.get('workspaceId');
	const { readyWhen, preReview } = await conductorSettings(ctx.userId);
	return Response.json({
		repos: workspaceId ? await taskRepos(ctx.userId, workspaceId) : [],
		// New tasks start from Conductor's settings.
		defaults: { readyWhen, preReview }
	});
};

const input = z.discriminatedUnion('action', [
	z.object({
		action: z.literal('start'),
		taskId: z.string().min(1).max(100),
		repoPaths: z.array(z.string().max(4096)).max(20).optional()
	}),
	z.object({ action: z.literal('delete'), taskId: z.string().min(1).max(100) }),
	z.object({ action: z.literal('approve'), taskId: z.string().min(1).max(100) }),
	z.object({
		action: z.literal('send_back'),
		taskId: z.string().min(1).max(100),
		note: z.string().trim().min(1).max(4000)
	}),
	z.object({ action: z.literal('linear_search'), term: z.string().trim().min(1).max(200) })
]);

export const POST: RequestHandler = async ({ locals, request }) => {
	const ctx = requireCtx(locals);
	if (!workbenchAllowed(ctx.user.email)) error(403, 'Workbench is not enabled for this account');
	const i = await body(request, input);
	switch (i.action) {
		case 'start':
			await startTask(ctx.userId, i.taskId, i.repoPaths);
			break;
		case 'delete':
			deleteTask(ctx.userId, i.taskId);
			break;
		case 'approve':
			approvePlan(ctx.userId, i.taskId);
			break;
		case 'send_back':
			sendBackTask(ctx.userId, i.taskId, i.note);
			break;
		case 'linear_search':
			return Response.json({ issues: await searchLinear(ctx.userId, i.term) });
	}
	return Response.json({ ok: true });
};
