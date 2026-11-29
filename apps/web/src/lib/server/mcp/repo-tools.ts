// Repo index tools: search, map and follow imports in the thread's own workspace (wrx/memory.js).
import { z } from 'zod';
import { threadMemory } from '../wrx/index.js';
import { factsOf, type Fact } from './memory-tools.js';
import { tool as define, type Tool } from './protocol.js';
import type { AgentCtx } from './tools.js';

const tool = define<AgentCtx>();

interface IndexedFile {
	path: string;
	lang: string;
	lines: number;
	symbols: string[];
	doc: string | null;
	summary: string | null;
	summaryStale: boolean;
}
// What a file is for: a description an agent wrote for its current content, else its doc comment.
const about = (f: IndexedFile) =>
	(f.summary && !f.summaryStale ? f.summary : f.doc) ?? f.summary ?? null;
const brief = (f: IndexedFile, symbols = 12) => ({
	path: f.path,
	about: about(f),
	symbols: f.symbols.slice(0, symbols),
	...(f.symbols.length > symbols ? { moreSymbols: f.symbols.length - symbols } : {})
});
interface Deps {
	dependsOn: { path: string; level: number }[];
	usedBy: { path: string; level: number }[];
	external: string[];
}
/** The slice of wrx/memory.js's RepoMemory these tools use. */
interface RepoIndex {
	refresh(opts?: { force?: boolean }): Promise<unknown>;
	search(query: string, limit: number): IndexedFile[];
	map(prefix: string, limit: number): IndexedFile[];
	file(rel: string): (IndexedFile & Deps) | null;
	deps(rel: string, depth: number): Deps;
	setSummary(rel: string, summary: string, by: string): { path: string; summary: string };
}
const memoryOf = (ctx: AgentCtx): Promise<RepoIndex> =>
	threadMemory(ctx.agent.userId, ctx.agent.chat);
// A file made since the last refresh (which runs at most every few seconds) is picked up on a miss.
async function indexedFile(ctx: AgentCtx, rel: string) {
	const m = await memoryOf(ctx);
	let f = m.file(rel);
	if (!f) {
		await m.refresh({ force: true });
		f = m.file(rel);
	}
	if (!f) throw new Error(`${rel} is not in the index (ignored, binary, or not a source file)`);
	return { m, f };
}
const repoPath = z
	.string()
	.trim()
	.min(1)
	.max(4096)
	.transform((p) => p.replace(/^\.?\/+/, ''))
	.describe("Path relative to the workspace root, e.g. 'src/lib/auth.ts'");

// The thread's own workspace only: no tool takes a workspace or project id.
export const repo: Tool<AgentCtx>[] = [
	tool({
		name: 'repo_search',
		description:
			"Search this thread's workspace index for files by symbol name, path or description (prefix matching, camelCase split; best match first). Faster and more compact than grepping the whole tree when you are looking for where something lives.",
		write: false,
		input: z.object({
			query: z.string().trim().min(1).max(300),
			limit: z.number().int().min(1).max(50).default(15)
		}),
		run: async (ctx, i) => (await memoryOf(ctx)).search(i.query, i.limit).map((f) => brief(f))
	}),
	tool({
		name: 'repo_map',
		description:
			"List the indexed source files under a directory of this thread's workspace (the whole tree when empty), one line each: path, what it is for, top symbols.",
		write: false,
		input: z.object({
			path: z.string().trim().max(4096).default('').describe('Directory relative to the root'),
			limit: z.number().int().min(1).max(500).default(200)
		}),
		run: async (ctx, i) => {
			const m = await memoryOf(ctx);
			const files = m.map(i.path, i.limit + 1);
			return {
				files: files.slice(0, i.limit).map((f) => brief(f, 6)),
				...(files.length > i.limit ? { truncated: true } : {})
			};
		}
	}),
	tool({
		name: 'repo_file',
		description:
			"One file in this thread's workspace index: what it is for, its symbols, what it imports (resolved files and packages), which files import it, and project-memory facts linked to it. Import edges are best-effort.",
		write: false,
		input: z.object({ path: repoPath }),
		run: async (ctx, i) => {
			const { f } = await indexedFile(ctx, i.path);
			let linked: Fact[] = [];
			if ((ctx.agent.chat as { memory?: boolean }).memory !== false) {
				const { facts, workspaceId, hashOf } = await factsOf(ctx);
				linked = facts.forFile(workspaceId, f.path, hashOf);
			}
			return {
				path: f.path,
				lang: f.lang,
				lines: f.lines,
				about: about(f),
				doc: f.doc,
				summary: f.summary,
				...(f.summaryStale ? { summaryStale: true } : {}),
				symbols: f.symbols,
				dependsOn: f.dependsOn.map((d) => d.path),
				usedBy: f.usedBy.map((d) => d.path),
				external: f.external,
				...(linked.length
					? {
							memory: linked.map(({ id, type, text, possiblyStale }) => ({
								id,
								type,
								text,
								...(possiblyStale ? { possiblyStale: true } : {})
							}))
						}
					: {})
			};
		}
	}),
	tool({
		name: 'repo_deps',
		description:
			"Follow imports from a file in this thread's workspace: files it depends on and files that use it, up to `depth` levels (level 1 = direct). Best-effort: path aliases other than SvelteKit's $lib are not resolved.",
		write: false,
		input: z.object({ path: repoPath, depth: z.number().int().min(1).max(5).default(2) }),
		run: async (ctx, i) => {
			const { m } = await indexedFile(ctx, i.path);
			return { path: i.path, ...m.deps(i.path, i.depth) };
		}
	}),
	// Not a write tool: it annotates the thread's own derived index, which any agent reading the code
	// may improve, and nothing in the human's data changes.
	tool({
		name: 'repo_describe',
		description:
			"Record a one-line description (at most 300 characters) of what a file in this thread's workspace is for, after you have read it. It is shown to agents in repo_search, repo_map and repo_file, and marked stale when the file changes. Describe its responsibility, not its syntax.",
		write: false,
		input: z.object({ path: repoPath, summary: z.string().trim().min(8).max(300) }),
		run: async (ctx, i) =>
			(await indexedFile(ctx, i.path)).m.setSummary(i.path, i.summary, ctx.agent.member.handle)
	})
];
