import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RepoMemory } from '../../src/lib/server/wrx/memory.js';
import { ProjectMemory } from '../../src/lib/server/wrx/project-memory.js';

const memories = new Map<string, RepoMemory>();
let facts: ProjectMemory;
vi.mock('../../src/lib/server/wrx/index.js', () => ({
	agentForToken: () => null,
	knownProjects: () => [],
	spawnThread: () => null,
	threadFacts: async (_userId: string, chat: { workspaceId: string }) => {
		const index = memories.get(chat.workspaceId)!;
		return { facts, workspaceId: chat.workspaceId, hashOf: (rel: string) => index.hashOf(rel) };
	},
	threadMemory: async (_userId: string, chat: { workspaceId: string }) => {
		const m = memories.get(chat.workspaceId);
		if (!m) throw new Error('workspaces entry not found');
		await m.refresh();
		return m;
	}
}));
const { handleMessage } = await import('../../src/lib/server/mcp/protocol.js');
const { repo } = await import('../../src/lib/server/mcp/repo-tools.js');
const { memory } = await import('../../src/lib/server/mcp/memory-tools.js');

let dir: string;
const mk = (name: string, files: Record<string, string>) => {
	const repo = path.join(dir, name);
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
		fs.writeFileSync(path.join(repo, rel), text);
	}
	execFileSync('git', ['init', '-q'], { cwd: repo });
	memories.set(name, new RepoMemory(path.join(dir, 'state', `${name}.db`), repo));
	return repo;
};
let repoA: string;

beforeAll(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-repo-mcp-')));
	repoA = mk('a', {
		'src/auth.ts':
			"// Verifies incoming webhooks.\nimport { db } from './db';\nexport function verifyWebhook() {}\n",
		'src/db.ts': 'export class Database {}\n'
	});
	mk('b', { 'lib/other.ts': 'export function verifyOther() {}\n' });
	facts = new ProjectMemory(path.join(dir, 'state', 'project.db'));
});
afterAll(() => {
	for (const m of memories.values()) m.close();
	facts.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (
	workspaceId: string,
	name: string,
	args: object,
	canWrite = false,
	memoryOn = true
) => {
	const reply = (await handleMessage(
		{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
		{
			tools: [...repo, ...memory],
			canWrite,
			instructions: '',
			context: async () =>
				({
					agent: {
						userId: 'u',
						chat: {
							id: 'c1',
							title: 'harness',
							workspaceId,
							memory: memoryOn,
							messages: [{ id: 'm1', role: 'user' }]
						},
						member: { handle: 'claude' }
					}
				}) as never
		}
	)) as { result: { content: { text: string }[]; isError?: boolean } };
	const text = reply.result.content[0].text;
	return reply.result.isError ? { error: text } : JSON.parse(text);
};

describe('repo index MCP tools', () => {
	it('are listed for read-only agents', async () => {
		const reply = (await handleMessage(
			{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
			{
				tools: repo,
				canWrite: false,
				instructions: '',
				context: async () => null as never
			}
		)) as { result: { tools: { name: string }[] } };
		expect(reply.result.tools.map((t) => t.name)).toEqual(
			expect.arrayContaining(['repo_search', 'repo_map', 'repo_file', 'repo_deps', 'repo_describe'])
		);
	});
	it('search, map, file and deps answer from the thread workspace only', async () => {
		expect(await call('a', 'repo_search', { query: 'verify' })).toEqual([
			{ path: 'src/auth.ts', about: 'Verifies incoming webhooks.', symbols: ['verifyWebhook'] }
		]);
		expect(await call('b', 'repo_search', { query: 'verifyWebhook' })).toEqual([]);
		expect((await call('a', 'repo_map', {})).files.map((f: { path: string }) => f.path)).toEqual([
			'src/auth.ts',
			'src/db.ts'
		]);
		expect(await call('a', 'repo_file', { path: './src/db.ts' })).toMatchObject({
			path: 'src/db.ts',
			usedBy: ['src/auth.ts'],
			symbols: ['Database']
		});
		expect(await call('a', 'repo_deps', { path: 'src/auth.ts', depth: 1 })).toMatchObject({
			dependsOn: [{ path: 'src/db.ts', level: 1 }]
		});
		expect((await call('a', 'repo_file', { path: 'nope.ts' })).error).toMatch(/not in the index/);
	});
	it('describe annotates a file, and a new file is found without waiting for a refresh', async () => {
		fs.writeFileSync(path.join(repoA, 'src/fresh.ts'), 'export const fresh = 1;\n');
		expect(
			await call('a', 'repo_describe', {
				path: 'src/fresh.ts',
				summary: 'A freshly made constant.'
			})
		).toEqual({
			path: 'src/fresh.ts',
			summary: 'A freshly made constant.'
		});
		expect(await call('a', 'repo_file', { path: 'src/fresh.ts' })).toMatchObject({
			about: 'A freshly made constant.'
		});
		expect((await call('a', 'repo_search', { query: 'freshly' }))[0].path).toBe('src/fresh.ts');
	});
});

describe('project memory MCP tools', () => {
	it('remember, recall, link to files and forget, scoped to the workspace', async () => {
		const saved = await call('a', 'remember', {
			text: 'Webhook verification must run before the body is parsed.',
			type: 'gotcha',
			confidence: 'confirmed',
			files: ['./src/auth.ts']
		});
		expect(saved).toMatchObject({
			scope: 'worktree',
			files: ['src/auth.ts'],
			source: { chatId: 'c1', thread: 'harness', by: 'claude' }
		});
		expect((await call('a', 'recall', { query: 'webhook body' })).facts[0].id).toBe(saved.id);
		// A file edited just before remember is hashed as it is now: the fact isn't born stale.
		fs.appendFileSync(path.join(repoA, 'src/db.ts'), '// edited\n');
		const fresh = await call('a', 'remember', {
			text: 'Database is the only export of the db module.',
			type: 'convention',
			confidence: 'confirmed',
			files: ['src/db.ts']
		});
		await memories.get('a')!.refresh({ force: true });
		expect((await call('a', 'repo_file', { path: 'src/db.ts' })).memory).toEqual([
			{ id: fresh.id, type: 'convention', text: fresh.text }
		]);
		expect((await call('a', 'recall', { query: 'webhook' })).note).toMatch(/standing instructions/);
		expect((await call('b', 'recall', { query: 'webhook' })).facts).toEqual([]);
		expect((await call('a', 'repo_file', { path: 'src/auth.ts' })).memory).toEqual([
			{ id: saved.id, type: 'gotcha', text: saved.text }
		]);
		fs.appendFileSync(path.join(repoA, 'src/auth.ts'), '// changed\n');
		await memories.get('a')!.refresh({ force: true });
		expect((await call('a', 'repo_file', { path: 'src/auth.ts' })).memory[0].possiblyStale).toBe(
			true
		);
		expect(
			(
				await call('a', 'remember', {
					text: 'Prod password: Xy7!kq99Lmn0pz',
					type: 'gotcha',
					confidence: 'confirmed'
				})
			).error
		).toMatch(/secret/);
		// forget needs write access.
		expect((await call('a', 'forget', { id: saved.id })).error).toBeTruthy();
		expect(await call('b', 'forget', { id: saved.id }, true)).toMatchObject({
			error: expect.stringMatching(/not found/)
		});
		// With memory off, repo_file shows no facts.
		expect(await call('a', 'repo_file', { path: 'src/auth.ts' }, false, false)).not.toHaveProperty(
			'memory'
		);
		expect(await call('a', 'forget', { id: saved.id }, true)).toEqual({ deleted: saved.id });
		expect((await call('a', 'recall', { query: 'webhook' })).facts).toEqual([]);
	});
});

describe('memory switch', () => {
	it('drops the memory tools from a thread with memory off', async () => {
		const { toolsFor } = await import('../../src/lib/server/mcp/tools.js');
		const names = (on: boolean) => toolsFor('x@example.com', { memory: on }).map((t) => t.name);
		expect(names(true)).toEqual(
			expect.arrayContaining(['remember', 'recall', 'forget', 'repo_file'])
		);
		expect(names(false)).not.toEqual(expect.arrayContaining(['remember']));
		expect(names(false).filter((n) => ['remember', 'recall', 'forget'].includes(n))).toEqual([]);
		expect(names(false)).toContain('repo_file');
	});
});
