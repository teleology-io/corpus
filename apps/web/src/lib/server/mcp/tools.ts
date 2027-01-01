// What Workbench agents can do in Corpus. Nothing here shares, invites or pushes, and nothing deletes
// the human's data (forget removes only a project-memory fact).
import { HocuspocusProvider } from '@hocuspocus/provider';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { z } from 'zod';
import { db, env, optionalEnv, schema } from '@corpus/db';
import type { NoteRole } from '@corpus/db/access';
import { signToken } from '@corpus/core/crypto';
import {
	createEvent,
	eventInput,
	eventPatch,
	listCalendars,
	listOccurrences,
	updateEvent
} from '../calendar.js';
import { board, COLUMNS, conductorAllowed, createCard, LABEL, moveCard } from '../conductor.js';
import type { Ctx } from '../ctx.js';
import { createNote, requireNote, searchNotes, updateNote } from '../notes.js';
import { createTask, listTasks, taskInput, updateTask } from '../planner.js';
import { CONDITIONS } from '../wrx/automations.js';
import { agentForToken, host, knownProjects, saveAutomation, spawnThread } from '../wrx/index.js';
import { blockMarkdown, editNote, noteDocument } from './note-doc.js';
import { memory } from './memory-tools.js';
import { repo } from './repo-tools.js';
import { team, thread } from './thread-tools.js';
import { tool as define, type Tool } from './protocol.js';

export interface AgentCtx extends Ctx {
	agent: NonNullable<ReturnType<typeof agentForToken>>;
}

const tool = define<AgentCtx>();

/**
 * Opens a note through the collab server, the same way the editor does, so edits merge with
 * anyone who has it open and the collab server saves them. Writing the database directly would be
 * overwritten by the copy the collab server keeps in memory while the note is open.
 */
async function liveNote<T>(ctx: AgentCtx, noteId: string, role: NoteRole, use: (doc: Y.Doc) => T) {
	const doc = new Y.Doc();
	const provider = new HocuspocusProvider({
		url: optionalEnv('PUBLIC_COLLAB_URL') ?? 'ws://localhost:1234',
		name: `note:${noteId}`,
		document: doc,
		token: signToken(
			{ sub: ctx.userId, name: ctx.user.name, note: noteId, role },
			env('BETTER_AUTH_SECRET', 'dev-secret-change-me-dev-secret-change-me'),
			60
		)
	});
	const settled = (event: 'synced' | 'unsyncedChanges') =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error('The notes server did not answer. Is the collab server running?')),
				10_000
			);
			const done = () => (clearTimeout(timer), resolve());
			if (event === 'synced') provider.on('synced', done);
			else provider.on('unsyncedChanges', ({ number }: { number: number }) => number || done());
			provider.on(
				'authenticationFailed',
				() => (clearTimeout(timer), reject(new Error('No access to this note')))
			);
		});
	try {
		await settled('synced');
		const result = use(doc);
		if (provider.hasUnsyncedChanges) await settled('unsyncedChanges');
		return result;
	} finally {
		provider.destroy();
		doc.destroy();
	}
}
const when = z.iso.datetime({ offset: true });

// No attendees (that invites people) and no note linking; colour and timezone get defaults.
const eventFields = eventInput.omit({ attendees: true, noteId: true, color: true, timezone: true });
const newEvent = eventFields.extend({
	color: eventInput.shape.color.default('#2C87F2'),
	timezone: z.string().max(100).optional().describe("IANA name; defaults to the user's")
});
// Declared without defaults, so fields left out of a patch stay untouched.
const eventChange = z.object({
	eventId: z.uuid(),
	title: z.string().trim().min(1).max(200).optional(),
	description: z.string().max(5000).nullish(),
	location: z.string().max(300).nullish(),
	start: when.optional(),
	end: when.optional(),
	allDay: z.boolean().optional(),
	scope: z
		.enum(['this', 'following', 'all'])
		.optional()
		.describe('For recurring events. Default: this'),
	originalStart: when
		.optional()
		.describe("The occurrence's originalStart; required for recurring events")
});

const base: Tool<AgentCtx>[] = [
	tool({
		name: 'list_events',
		description: 'List calendar events between two times (at most 62 days apart).',
		write: false,
		input: z.object({ from: when, to: when, search: z.string().max(200).optional() }),
		run: async (ctx, i) => {
			const from = new Date(i.from);
			const to = new Date(i.to);
			if (to <= from || to.getTime() - from.getTime() > 62 * 86_400_000)
				throw new Error('Choose a range of up to 62 days');
			const rows = await listOccurrences(ctx, from, to, { search: i.search });
			return {
				now: new Date().toISOString(),
				timezone: ctx.tz,
				events: rows.slice(0, 200).map((e) => ({
					eventId: e.eventId,
					title: e.title,
					start: e.start,
					end: e.end,
					originalStart: e.originalStart,
					allDay: e.allDay,
					recurring: e.recurring,
					location: e.location,
					description: e.description?.slice(0, 500) ?? null,
					calendarId: e.calendarId,
					canEdit: e.canEdit
				}))
			};
		}
	}),
	tool({
		name: 'list_calendars',
		description: 'List the calendars events can go in.',
		write: false,
		input: z.object({}),
		run: (ctx) => listCalendars(ctx.workspaceId)
	}),
	tool({
		name: 'create_event',
		description: 'Add a calendar event. Check list_events first to avoid duplicates and conflicts.',
		write: true,
		input: newEvent,
		run: async (ctx, i) => {
			const row = await createEvent(
				ctx,
				eventInput.parse({ ...i, timezone: i.timezone ?? ctx.tz, attendees: [] })
			);
			return { eventId: row.id, href: `/calendar?event=${row.id}` };
		}
	}),
	tool({
		name: 'update_event',
		description: 'Change a calendar event. Only the fields given change.',
		write: true,
		input: eventChange,
		run: async (ctx, { eventId, scope, ...patch }) => {
			const [row] = await db
				.select({ rrule: schema.event.rrule })
				.from(schema.event)
				.where(eq(schema.event.id, eventId));
			if (row?.rrule && !patch.originalStart)
				throw new Error('Recurring event: pass originalStart from list_events, and scope');
			await updateEvent(ctx, eventId, eventPatchOnly({ ...patch, scope: scope ?? 'this' }));
			return { eventId, href: `/calendar?event=${eventId}` };
		}
	}),
	tool({
		name: 'search_notes',
		description: 'Search notes by title and text.',
		write: false,
		input: z.object({ query: z.string().trim().min(1).max(200) }),
		run: (ctx, i) => searchNotes(ctx, i.query)
	}),
	tool({
		name: 'read_note',
		description: 'Read a note as Markdown. Mentions show as plain @name text.',
		write: false,
		input: z.object({ noteId: z.uuid() }),
		run: async (ctx, i) => {
			const { note, role } = await requireNote(ctx, i.noteId);
			const markdown = await liveNote(ctx, i.noteId, role, (doc) =>
				doc
					.getXmlFragment('default')
					.toArray()
					.map((el) => blockMarkdown(el as Y.XmlElement))
					.join('\n\n')
			).catch(() => note.contentText);
			return { title: note.title, markdown };
		}
	}),
	tool({
		name: 'update_note',
		description:
			'Edit a note. `replace` makes the body match `markdown`: send the whole note as read_note returned it, with your changes; blocks you leave unchanged keep their mentions and formatting. `append` adds `markdown` at the end. Read the note first; never create a new note to change an existing one.',
		write: true,
		input: z.object({
			noteId: z.uuid(),
			title: z.string().trim().min(1).max(300).optional(),
			markdown: z.string().max(100_000).optional(),
			mode: z.enum(['replace', 'append']).default('replace')
		}),
		run: async (ctx, i) => {
			await requireNote(ctx, i.noteId, 'edit');
			if (i.markdown !== undefined)
				await liveNote(ctx, i.noteId, 'edit', (doc) => editNote(doc, i.markdown!, i.mode));
			if (i.title) await updateNote(ctx, i.noteId, { title: i.title });
			return { noteId: i.noteId, href: `/notes/${i.noteId}` };
		}
	}),
	tool({
		name: 'create_note',
		description: 'Create a note from Markdown. Put the title in `title`, not in the body.',
		write: true,
		input: z.object({
			title: z.string().trim().min(1).max(300),
			markdown: z.string().max(100_000).default(''),
			parentId: z.uuid().optional()
		}),
		run: async (ctx, i) => {
			const row = await createNote(ctx, { title: i.title, parentId: i.parentId });
			if (i.markdown.trim())
				await db
					.update(schema.note)
					.set(noteDocument(i.markdown))
					.where(eq(schema.note.id, row.id));
			return { noteId: row.id, href: `/notes/${row.id}` };
		}
	}),
	tool({
		name: 'list_tasks',
		description: 'List open planner tasks.',
		write: false,
		input: z.object({}),
		run: async (ctx) =>
			(await listTasks(ctx, { completed: false })).map((t) => ({
				id: t.id,
				title: t.title,
				dueAt: t.dueAt,
				priority: t.priority
			}))
	}),
	tool({
		name: 'create_task',
		description: 'Create a planner task. Check list_tasks first; do not duplicate.',
		write: true,
		input: taskInput.omit({ assigneeId: true }),
		run: async (ctx, i) => ({ id: (await createTask(ctx, i)).id })
	}),
	tool({
		name: 'set_task_completed',
		description: 'Mark a planner task done or not done.',
		write: true,
		input: z.object({ taskId: z.uuid(), completed: z.boolean() }),
		run: async (ctx, i) => {
			await updateTask(ctx, i.taskId, { completed: i.completed });
			return { id: i.taskId, completed: i.completed };
		}
	}),
	tool({
		name: 'list_projects',
		description: 'List Workbench projects (repositories) and their workspaces.',
		write: false,
		input: z.object({}),
		run: async (ctx) => knownProjects(ctx.userId)
	}),
	tool({
		name: 'start_thread',
		description:
			'Start a new agent thread in a workspace from list_projects. It runs on its own; you do not get its replies. Use only when the human asked for it.',
		write: true,
		input: z.object({
			workspaceId: z.string().max(100),
			title: z.string().trim().min(1).max(200),
			prompt: z.string().trim().min(1).max(20_000),
			provider: z.enum(['claude', 'codex', 'grok']).default('claude'),
			mode: z.enum(['assess', 'implement', 'review']).default('assess')
		}),
		run: async (ctx, i) => spawnThread(ctx.userId, ctx.agent.chat, i)
	})
];

// One step an automation takes under Then or Else. {output} in a text is the check's output.
const automationAction = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('notify'),
		text: z
			.string()
			.max(2000)
			.default('')
			.describe('Optional message; {output} adds the check output')
	}),
	z.object({
		kind: z.literal('command'),
		command: z
			.string()
			.trim()
			.min(1)
			.max(4000)
			.describe('Shell command; $CHECK_OUTPUT holds the check output')
	}),
	z.object({
		kind: z.literal('thread'),
		prompt: z.string().trim().min(1).max(20_000).describe('Prompt for a new agent thread'),
		mode: z.enum(['assess', 'implement', 'review']).default('assess'),
		reuse: z
			.boolean()
			.default(false)
			.describe(
				'Post every run into one thread kept for this automation instead of a new thread each run, so the agent can compare with earlier runs'
			)
	}),
	z.object({
		kind: z.literal('message'),
		chatId: z.string().max(100).describe('A thread id in this workspace'),
		text: z.string().trim().min(1).max(20_000)
	}),
	z.object({
		kind: z.literal('automation'),
		automationId: z.string().max(100).describe('Another automation, from automation_list')
	})
]);

// Shared by automation_create and automation_update.
const automationSchedule = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.describe("5-field cron in this computer's time, e.g. */15 * * * * or 0 9 * * 1-5");
const automationCheck = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('command'), command: z.string().trim().min(1).max(4000) }),
	z.object({
		kind: z.literal('ai'),
		prompt: z.string().trim().min(1).max(20_000).describe('A yes/no question'),
		command: z.string().max(4000).default('').describe('Optional; the AI reads its output')
	})
]);
const automationTimeout = z
	.number()
	.int()
	.min(1)
	.max(60)
	.optional()
	.describe(
		'Time limit in minutes for the check and for each command action. Defaults to 2 for a command check, 5 for an AI check.'
	);
const automationCondition = z.object({
	kind: z
		.enum(CONDITIONS as [string, ...string[]])
		.describe(
			'exit0/failed: the command succeeded/failed. contains/matches: output has text/regex (needs value). empty/notEmpty: output. yes/no: the AI answer (AI checks only).'
		),
	value: z.string().max(2000).default('')
});

const automations: Tool<AgentCtx>[] = [
	tool({
		name: 'automation_list',
		description:
			"List the Workbench automations in this thread's workspace: schedule, check, whether on, last result.",
		write: false,
		input: z.object({}),
		run: async (ctx) =>
			host(ctx.userId)
				.store.state.automations.filter(
					(a: { workspaceId: string }) => a.workspaceId === ctx.agent.chat.workspaceId
				)
				.map(
					({
						id,
						name,
						enabled,
						schedule,
						check,
						condition,
						then,
						else: otherwise,
						timeoutMinutes,
						last,
						createdBy
					}: {
						[key: string]: unknown;
						last: { at: string; status: string; branch: string } | null;
					}) => ({
						id,
						name,
						enabled,
						schedule,
						check,
						condition,
						then,
						else: otherwise,
						timeoutMinutes,
						last: last && { at: last.at, status: last.status, branch: last.branch },
						createdBy
					})
				)
	}),
	tool({
		name: 'automation_create',
		description:
			"Create a Workbench automation in this thread's workspace, only when the human asked for one. On a cron schedule it runs a check (a shell command, or an AI yes/no question that can run commands but not edit files), tests a condition on the result, then runs the Then actions when it holds and the Else actions when it doesn't. It is saved turned off: tell the human to review it and turn it on in the Automations tab. Check automation_list for an existing one first.",
		write: true,
		input: z.object({
			name: z.string().trim().min(1).max(120),
			schedule: automationSchedule,
			check: automationCheck,
			timeoutMinutes: automationTimeout,
			condition: automationCondition,
			then: z.array(automationAction).max(10).default([]),
			else: z.array(automationAction).max(10).default([])
		}),
		run: async (ctx, i) => {
			const a = saveAutomation(
				ctx.userId,
				{ ...i, workspaceId: ctx.agent.chat.workspaceId, enabled: false },
				ctx.agent.member.name
			);
			return {
				id: a.id,
				name: a.name,
				enabled: false,
				href: `/workbench?${new URLSearchParams({ workspace: a.workspaceId, tab: 'automations' })}`
			};
		}
	}),
	tool({
		name: 'automation_update',
		description:
			"Change an automation in this thread's workspace, only when the human asked for it. Pass its id (from automation_list) and only the fields to change; the rest stay. then/else replace that whole branch. Changing the check, condition, then or else turns it off until the human turns it back on in the Automations tab; changing only the name, schedule or timeout leaves it as it was.",
		write: true,
		// No defaults here (zod fills them in even for optional fields), so omitted fields stay as they are.
		input: z.object({
			id: z.string().max(100),
			name: z.string().trim().min(1).max(120).optional(),
			schedule: automationSchedule.optional(),
			check: automationCheck.optional(),
			timeoutMinutes: automationTimeout,
			condition: automationCondition.optional(),
			then: z.array(automationAction).max(10).optional(),
			else: z.array(automationAction).max(10).optional()
		}),
		run: async (ctx, { id, ...changes }) => {
			const current = host(ctx.userId).store.get('automations', id);
			if (current.workspaceId !== ctx.agent.chat.workspaceId)
				throw new Error("That automation isn't in this thread's workspace");
			const defined = Object.fromEntries(
				Object.entries(changes).filter(([, value]) => value !== undefined)
			);
			// What runs unattended changed: the human looks it over again before it runs.
			const offAgain = ['check', 'condition', 'then', 'else'].some((k) => k in defined);
			const a = saveAutomation(ctx.userId, {
				...current,
				...defined,
				automationId: current.id,
				enabled: current.enabled && !offAgain
			});
			return {
				id: a.id,
				name: a.name,
				enabled: a.enabled,
				turnedOff: current.enabled && !a.enabled,
				href: `/workbench?${new URLSearchParams({ workspace: a.workspaceId, tab: 'automations' })}`
			};
		}
	})
];

// eventPatch fills defaults in; keep only what was asked for.
function eventPatchOnly(patch: Record<string, unknown>) {
	const keys = new Set(Object.keys(patch).filter((k) => patch[k] !== undefined));
	const full = eventPatch.parse(patch);
	return Object.fromEntries(Object.entries(full).filter(([k]) => keys.has(k))) as typeof full;
}

const conductor: Tool<AgentCtx>[] = [
	tool({
		name: 'conductor_list',
		description: 'List Conductor cards (tickets and reviews) with their column.',
		write: false,
		input: z.object({}),
		run: async (ctx) =>
			(await board(ctx.userId)).cards.map((c) => ({
				id: c.id,
				kind: c.kind,
				column: c.column,
				title: c.title,
				ref: c.ref,
				url: c.url || null,
				blocked: c.blocked,
				prUrl: c.prUrl
			}))
	}),
	tool({
		name: 'conductor_move',
		description: `Move a Conductor card to a column: ${COLUMNS.map((c) => `${c} (${LABEL[c]})`).join(', ')}. Moving does not start agents.`,
		write: true,
		input: z.object({ cardId: z.uuid(), column: z.enum(COLUMNS) }),
		run: async (ctx, i) => {
			await moveCard(ctx.userId, i.cardId, i.column, ctx.agent.member.name);
			return i;
		}
	}),
	tool({
		name: 'conductor_create',
		description:
			"Create a Conductor ticket: a piece of work agents can do start to finish in its own worktree, ending in a PR. Only when the human asked for it, or to hand off a self-contained piece of work the human agreed to. The card lives in Corpus; no Linear or GitHub issue is made. Write the body as a ticket: the goal, what is out of scope, and how to tell it is done. repoPaths are absolute repository paths (this thread's repository is a good default); start: true starts its agents straight away. If an open card already has this title, nothing is created and that card is returned; if nobody started it yet it takes these repositories and starts when start is true. Check conductor_list for the same work under another title first.",
		write: true,
		input: z.object({
			title: z.string().trim().min(1).max(300),
			body: z.string().max(20_000).default(''),
			column: z.enum(COLUMNS).default('inbox'),
			repoPaths: z.array(z.string().max(4096)).max(20).optional(),
			designer: z
				.object({
					provider: z
						.string()
						.regex(/^(claude|codex|grok|acp:[\w.-]+)$/)
						.describe('claude, codex, grok or acp:<id>'),
					model: z
						.string()
						.trim()
						.max(100)
						.default('')
						.describe('From agent_models; empty for the default')
				})
				.optional()
				.describe('Adds a Designer agent to the ticket thread, for work with a user-facing part'),
			start: z.boolean().default(false)
		}),
		run: (ctx, i) => createCard(ctx.userId, i, ctx.agent.member.name)
	})
];

// A thread with project memory off gets no memory tools (repo_file leaves facts out too). Only the
// thread lead gets the team tools.
export const toolsFor = (email: string, { memory: withMemory = true, lead = false } = {}) => [
	...base,
	...repo,
	...thread,
	...(lead ? team : []),
	...automations,
	...(withMemory ? memory : []),
	...(conductorAllowed(email) ? conductor : [])
];
