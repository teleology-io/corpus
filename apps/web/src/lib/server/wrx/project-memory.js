/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Project memory: short, durable facts (decisions, conventions, gotchas, preferences) that agents and
// the human save explicitly, so later threads start out knowing them. One SQLite file per project, so
// no project reads another's. A fact belongs to the worktree it was saved in unless the human makes it
// project-wide. Unlike the repo index this is not derived data: deleting the file loses the facts.
// Facts the human stated (confidence instruction) are shown as standing instructions; the rest are
// context to check, and the prompt says so wherever they are shown.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;
export const FACT_TYPES = ['decision', 'convention', 'gotcha', 'preference'];
export const CONFIDENCE = ['instruction', 'confirmed', 'inferred'];
export const FACT_CHARS = 500;
const MAX_FILES = 10;

// Catches the common shapes of credentials. It lowers the odds of saving one; it guarantees nothing.
const SECRET_PATTERNS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\b(?:sk|pk|rk)[-_](?:live|test|proj|ant|api)?[-_]?[A-Za-z0-9_-]{20,}/,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/,
	/\bAIza[0-9A-Za-z_-]{30,}/,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
	/\b[a-z][\w+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i,
	/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\b\s*[:=]\s*['"]?(?=[^\s'"]*[\d!@#%^&*+/])[^\s'"]{8,}/i
];
// A long run of mixed-case letters and digits looks like a key; hex digests (commit ids) don't count.
const looksRandom = (s) =>
	s.length >= 32 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && !/^[0-9a-f]+$/i.test(s);
export function secretIn(text) {
	const t = String(text || '');
	if (SECRET_PATTERNS.some((re) => re.test(t))) return true;
	return (t.match(/[A-Za-z0-9+/_-]{32,}/g) || []).some(looksRandom);
}

const json = (s) => {
	try {
		return JSON.parse(s);
	} catch {
		return [];
	}
};
// Words for an OR query: whatever the human wrote may contain FTS syntax.
const ftsTerms = (text, max = 24) =>
	[
		...new Set(
			String(text || '')
				.toLowerCase()
				.match(/[\p{L}\p{N}_$]{3,}/gu) || []
		)
	]
		.slice(0, max)
		.map((w) => `"${w.replace(/"/g, '')}"*`)
		.join(' OR ');

// SQL for facts (alias f) a workspace can see, and ones not replaced by a fact it can see: a worktree's
// own replacement must not hide a project-wide fact from other worktrees. Each takes the workspace id.
const VISIBLE = '(f.workspace_id = ? OR f.workspace_id IS NULL)';
const UNREPLACED =
	'NOT EXISTS (SELECT 1 FROM facts n WHERE n.supersedes = f.id AND (n.workspace_id = ? OR n.workspace_id IS NULL))';

/**
 * A deliberately high token estimate, for budgets: about 3 ASCII characters per token, and one per
 * other character (CJK and symbols often cost that much). Real counts vary by model and tokenizer.
 */
export const estimateTokens = (text) => {
	const s = String(text || '');
	let ascii = 0;
	for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
	return Math.ceil(ascii / 3) + (s.length - ascii);
};

export class ProjectMemory {
	/** @param {string} file the SQLite file */
	constructor(file) {
		this.dbFile = file;
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		this.db = new DatabaseSync(file);
		this.db.exec(
			'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;'
		);
		this.migrate();
	}
	migrate() {
		const version = this.db.prepare('PRAGMA user_version').get().user_version;
		if (version === SCHEMA_VERSION) return;
		if (version > SCHEMA_VERSION)
			throw new Error(`Project memory ${this.dbFile} is from a newer Workbench`);
		// Facts are not derived: later versions migrate, never drop.
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS facts (
				id INTEGER PRIMARY KEY,
				workspace_id TEXT,
				type TEXT NOT NULL,
				confidence TEXT NOT NULL,
				text TEXT NOT NULL,
				files TEXT NOT NULL DEFAULT '[]',
				supersedes INTEGER REFERENCES facts(id) ON DELETE SET NULL,
				conflicts_with INTEGER REFERENCES facts(id) ON DELETE SET NULL,
				pinned INTEGER NOT NULL DEFAULT 0,
				source_chat TEXT,
				source_title TEXT,
				source_message TEXT,
				created_by TEXT,
				created_at INTEGER NOT NULL,
				used_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS facts_workspace ON facts(workspace_id);
			CREATE INDEX IF NOT EXISTS facts_supersedes ON facts(supersedes);
			CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(text, files, tokenize = 'unicode61 tokenchars ''_$''');
			PRAGMA user_version = ${SCHEMA_VERSION};
		`);
	}
	close() {
		try {
			this.db.close();
		} catch {
			// already closed
		}
	}
	tx(fn) {
		this.db.exec('BEGIN');
		try {
			const out = fn();
			this.db.exec('COMMIT');
			return out;
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}
	// Facts a workspace can see: its own and the project-wide ones.
	visible(workspaceId, id) {
		const r = this.db
			.prepare('SELECT * FROM facts WHERE id = ? AND (workspace_id = ? OR workspace_id IS NULL)')
			.get(Number(id), String(workspaceId));
		if (!r) throw new Error(`Memory #${id} not found`);
		return r;
	}
	/**
	 * Saves a fact for a workspace. `files` are [{ path, hash }] with the hash the file had when the
	 * fact was saved; a later hash mismatch marks the fact possibly stale. `replaces` and
	 * `conflictsWith` link an existing fact; both stay listed.
	 */
	remember(workspaceId, input) {
		const text = String(input.text || '')
			.replace(/\s+/g, ' ')
			.trim();
		if (text.length < 8) throw new Error('Write the fact as a full sentence');
		if (text.length > FACT_CHARS) throw new Error(`Keep a fact under ${FACT_CHARS} characters`);
		if (!FACT_TYPES.includes(input.type))
			throw new Error(`type is one of ${FACT_TYPES.join(', ')}`);
		if (!CONFIDENCE.includes(input.confidence))
			throw new Error(`confidence is one of ${CONFIDENCE.join(', ')}`);
		const files = (input.files || []).slice(0, MAX_FILES).map((f) => ({
			path: String(f.path).replace(/^\.?\/+/, ''),
			hash: f.hash ?? null
		}));
		// Best effort: it misses some secrets and flags some harmless strings.
		if ([text, ...files.map((f) => f.path)].some(secretIn))
			throw new Error(
				"This looks like it contains a secret (a key, token, password or credentialed URL), so it wasn't saved. Describe where the secret lives instead of its value. If it is a false alarm, rephrase without the token-like string."
			);
		if (input.replaces != null) this.visible(workspaceId, input.replaces);
		if (input.conflictsWith != null) this.visible(workspaceId, input.conflictsWith);
		const saved = this.tx(() => {
			const id = this.db
				.prepare(
					`INSERT INTO facts (workspace_id, type, confidence, text, files, supersedes, conflicts_with,
						source_chat, source_title, source_message, created_by, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
				)
				.get(
					String(workspaceId),
					input.type,
					input.confidence,
					text,
					JSON.stringify(files),
					input.replaces ?? null,
					input.conflictsWith ?? null,
					input.sourceChat ?? null,
					input.sourceTitle ? String(input.sourceTitle).slice(0, 200) : null,
					// The human message a stated instruction came from; other facts rest on the agent's own work.
					input.confidence === 'instruction' ? (input.sourceMessage ?? null) : null,
					input.by ? String(input.by).slice(0, 100) : null,
					Date.now()
				).id;
			this.db
				.prepare('INSERT INTO facts_fts (rowid, text, files) VALUES (?, ?, ?)')
				.run(id, text, files.map((f) => f.path).join(' '));
			return id;
		});
		return this.get(workspaceId, saved);
	}
	get(workspaceId, id, hashOf) {
		return this.row(this.visible(workspaceId, id), workspaceId, hashOf);
	}
	// `hashOf(path)` gives a file's current hash in this workspace (undefined when unknown).
	row(r, workspaceId, hashOf) {
		const files = json(r.files);
		const changed = hashOf
			? files.filter((f) => {
					const now = hashOf(f.path);
					return f.hash && now !== undefined && now !== f.hash;
				})
			: [];
		const replacedBy = this.db
			.prepare(
				'SELECT id FROM facts WHERE supersedes = ? AND (workspace_id = ? OR workspace_id IS NULL) ORDER BY id DESC LIMIT 1'
			)
			.get(r.id, String(workspaceId))?.id;
		return {
			id: r.id,
			type: r.type,
			confidence: r.confidence,
			text: r.text,
			scope: r.workspace_id ? 'worktree' : 'project',
			files: files.map((f) => f.path),
			...(changed.length ? { possiblyStale: changed.map((f) => f.path) } : {}),
			...(r.supersedes ? { replaces: r.supersedes } : {}),
			...(replacedBy ? { replacedBy } : {}),
			...(r.conflicts_with ? { conflictsWith: r.conflicts_with } : {}),
			pinned: !!r.pinned,
			source: {
				chatId: r.source_chat,
				thread: r.source_title,
				by: r.created_by,
				...(r.source_message ? { promptedBy: r.source_message } : {})
			},
			createdAt: new Date(r.created_at).toISOString()
		};
	}
	/** Facts matching a query, best first. Replaced facts only when asked for. */
	recall(workspaceId, query, { limit = 10, includeReplaced = false, hashOf } = {}) {
		const terms = ftsTerms(query);
		const rows = terms
			? this.db
					.prepare(
						`SELECT f.* FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
						 WHERE facts_fts MATCH ? AND ${VISIBLE} AND (? OR ${UNREPLACED})
						 ORDER BY f.pinned DESC, bm25(facts_fts) LIMIT ?`
					)
					.all(terms, String(workspaceId), includeReplaced ? 1 : 0, String(workspaceId), limit)
			: [];
		if (rows.length)
			this.db
				.prepare(`UPDATE facts SET used_at = ? WHERE id IN (${rows.map(() => '?').join(',')})`)
				.run(Date.now(), ...rows.map((r) => r.id));
		return rows.map((r) => this.row(r, workspaceId, hashOf));
	}
	/** Current facts linked to a file. */
	forFile(workspaceId, rel, hashOf) {
		return this.db
			.prepare(
				`SELECT f.* FROM facts f, json_each(f.files) j
				 WHERE json_extract(j.value, '$.path') = ? AND ${VISIBLE} AND ${UNREPLACED}
				 ORDER BY f.pinned DESC, f.id DESC LIMIT 20`
			)
			.all(rel, String(workspaceId), String(workspaceId))
			.map((r) => this.row(r, workspaceId, hashOf));
	}
	/** Everything a workspace can see, newest first, replaced facts included. */
	list(workspaceId, hashOf) {
		return this.db
			.prepare(
				'SELECT * FROM facts WHERE workspace_id = ? OR workspace_id IS NULL ORDER BY pinned DESC, id DESC'
			)
			.all(String(workspaceId))
			.map((r) => this.row(r, workspaceId, hashOf));
	}
	/** Deletes a fact the workspace can see. `ownOnly` (agents) refuses project-wide facts. */
	delete(workspaceId, id, { ownOnly = false } = {}) {
		const r = this.visible(workspaceId, id);
		if (ownOnly && r.workspace_id === null)
			throw new Error(
				`#${r.id} is project-wide; only the human can delete it (Memory in the workspace header)`
			);
		this.tx(() => {
			this.db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(r.id);
			this.db.prepare('DELETE FROM facts WHERE id = ?').run(r.id);
		});
		return { deleted: r.id };
	}
	/** Every fact the workspace can see, project-wide ones included. */
	deleteAll(workspaceId) {
		const ids = this.db
			.prepare('SELECT id FROM facts WHERE workspace_id = ? OR workspace_id IS NULL')
			.all(String(workspaceId))
			.map((r) => r.id);
		this.deleteIds(ids);
		return { deleted: ids.length };
	}
	/** A removed workspace's own facts. Project-wide facts stay. */
	dropWorkspace(workspaceId) {
		this.deleteIds(
			this.db
				.prepare('SELECT id FROM facts WHERE workspace_id = ?')
				.all(String(workspaceId))
				.map((r) => r.id)
		);
	}
	deleteIds(ids) {
		if (!ids.length) return;
		const list = ids.map(() => '?').join(',');
		this.tx(() => {
			this.db.prepare(`DELETE FROM facts_fts WHERE rowid IN (${list})`).run(...ids);
			this.db.prepare(`DELETE FROM facts WHERE id IN (${list})`).run(...ids);
		});
	}
	setPinned(workspaceId, id, pinned) {
		const r = this.visible(workspaceId, id);
		this.db.prepare('UPDATE facts SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, r.id);
		return this.get(workspaceId, r.id);
	}
	// Only the human changes scope (the HTTP route, never an MCP tool). Narrowing a project-wide fact
	// gives it to the workspace doing it.
	setScope(workspaceId, id, projectWide) {
		const r = this.visible(workspaceId, id);
		this.db
			.prepare('UPDATE facts SET workspace_id = ? WHERE id = ?')
			.run(projectWide ? null : String(workspaceId), r.id);
		return this.get(workspaceId, r.id);
	}
	/**
	 * The facts for a first prompt, within `maxTokens` (estimated): the human's instructions, then
	 * pinned ones, then those matching `query`; within each group the best match first. Replaced facts
	 * are left out. Returns [] when nothing fits.
	 */
	brief(workspaceId, query, { maxTokens = 450, hashOf } = {}) {
		const wid = String(workspaceId);
		const current = `${VISIBLE} AND ${UNREPLACED}`;
		const terms = ftsTerms(query);
		const matching = terms
			? this.db
					.prepare(
						`SELECT f.* FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
						 WHERE facts_fts MATCH ? AND ${current} ORDER BY bm25(facts_fts) LIMIT 50`
					)
					.all(terms, wid, wid)
			: [];
		const rank = new Map(matching.map((r, i) => [r.id, i]));
		const group = (where) =>
			this.db
				.prepare(`SELECT f.* FROM facts f WHERE ${where} AND ${current} LIMIT 100`)
				.all(wid, wid)
				.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || b.id - a.id);
		const out = [];
		const seen = new Set();
		let used = 0;
		for (const r of [
			...group("f.confidence = 'instruction'"),
			...group('f.pinned = 1'),
			...matching
		]) {
			if (seen.has(r.id)) continue;
			seen.add(r.id);
			const fact = this.row(r, wid, hashOf);
			const size = estimateTokens(factLine(fact)) + 1;
			if (used + size > maxTokens) continue;
			used += size;
			out.push(fact);
		}
		return out;
	}
}

/** One fact as a prompt line. */
export const factLine = (f) =>
	`- #${f.id} ${f.type} (${f.confidence}, ${f.createdAt.slice(0, 10)}${f.scope === 'project' ? ', project-wide' : ''}): ${f.text}${f.files.length ? ` [files: ${f.files.join(', ')}]` : ''}${f.possiblyStale ? ` [possibly stale: ${f.possiblyStale.join(', ')} changed since]` : ''}${f.conflictsWith ? ` [conflicts with #${f.conflictsWith}]` : ''}`;
