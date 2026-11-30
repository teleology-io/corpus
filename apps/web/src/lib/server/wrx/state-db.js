/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Workbench state on disk, in SQLite. Each thread's messages are rows of their own, so a save while an
// agent streams writes the changed tail of one thread instead of every message of every thread.
// (Until this, state.json was rewritten whole on every flush, which stalled the server once threads
// grew to thousands of messages.)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const STATE_DB = 'state.db';
export const LEGACY_STATE = 'state.json';

/** Whether this directory holds Workbench state, in either format. */
export function hasState(directory) {
	return (
		fs.existsSync(path.join(directory, STATE_DB)) ||
		fs.existsSync(path.join(directory, LEGACY_STATE))
	);
}

export class StateDb {
	constructor(directory) {
		this.file = path.join(directory, STATE_DB);
		this.db = new DatabaseSync(this.file);
		fs.chmodSync(this.file, 0o600); // SQLite gives its -wal and -shm files the same mode
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			CREATE TABLE IF NOT EXISTS state (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				json TEXT NOT NULL,
				saved_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS chats (
				id TEXT PRIMARY KEY,
				position INTEGER NOT NULL,
				json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS messages (
				chat_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				json TEXT NOT NULL,
				PRIMARY KEY (chat_id, seq)
			) WITHOUT ROWID;
			PRAGMA user_version = 1;
		`);
		const q = (sql) => this.db.prepare(sql);
		this.sql = {
			savedAt: q('SELECT saved_at FROM state WHERE id = 1'),
			state: q('SELECT json FROM state WHERE id = 1'),
			putState: q(
				'INSERT INTO state (id, json, saved_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, saved_at = excluded.saved_at'
			),
			stamp: q('UPDATE state SET saved_at = ? WHERE id = 1'),
			chats: q('SELECT id, position, json FROM chats ORDER BY position'),
			putChat: q(
				'INSERT INTO chats (id, position, json) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position, json = excluded.json'
			),
			dropChat: q('DELETE FROM chats WHERE id = ?'),
			messages: q('SELECT chat_id, seq, json FROM messages ORDER BY chat_id, seq'),
			putMessage: q(
				'INSERT INTO messages (chat_id, seq, json) VALUES (?, ?, ?) ON CONFLICT (chat_id, seq) DO UPDATE SET json = excluded.json'
			),
			dropMessages: q('DELETE FROM messages WHERE chat_id = ? AND seq >= ?')
		};
		this.reset();
	}
	// What this process last wrote, so a save compares against it and writes only the differences.
	// After a failed write it's unknown, and the next write replaces everything.
	reset() {
		this.restRow = null;
		this.chatRows = new Map(); // chat id -> { position, json } (the chat without its messages)
		this.rows = new Map(); // chat id -> each message's JSON, by index
		this.tail = new Map(); // chat id -> index of its oldest running message (or its length)
		this.unknown = true;
	}
	/** When the state was last saved (ms), or null when the database is new. */
	savedAt() {
		return this.sql.savedAt.get()?.saved_at ?? null;
	}
	/** The saved state, with each chat's messages put back, or null when nothing was saved yet. */
	load() {
		const row = this.sql.state.get();
		if (!row) return null;
		this.reset();
		const state = JSON.parse(row.json);
		this.restRow = row.json;
		const byId = new Map();
		state.chats = this.sql.chats.all().map((r) => {
			const chat = JSON.parse(r.json);
			chat.messages = [];
			byId.set(r.id, chat);
			this.chatRows.set(r.id, { position: r.position, json: r.json });
			this.rows.set(r.id, []);
			return chat;
		});
		const gaps = new Set();
		for (const r of this.sql.messages.iterate()) {
			const chat = byId.get(r.chat_id);
			if (!chat) continue; // a chat that's gone; the next write clears these
			if (r.seq !== chat.messages.length) gaps.add(r.chat_id);
			chat.messages.push(JSON.parse(r.json));
			this.rows.get(r.chat_id).push(r.json);
		}
		// Rows out of sequence would be updated at the wrong index; rewrite those threads.
		for (const id of gaps) this.rows.delete(id);
		this.unknown = false;
		return state;
	}
	/**
	 * Writes what changed since the last write, in one transaction.
	 * Each thread's messages are compared from the oldest of: the end of what was written, its oldest
	 * message that was still running then, and any index in `touched` (an older message changed in
	 * place). `full` compares every message.
	 * @returns {Set<string>} ids of the chats that had changes
	 */
	write(state, { full = false, touched = new Map() } = {}) {
		const { chats, ...rest } = state;
		const changed = new Set();
		const now = Date.now();
		this.db.exec('BEGIN');
		try {
			if (this.unknown) {
				this.db.exec('DELETE FROM chats; DELETE FROM messages;');
				this.reset();
				this.unknown = false;
			}
			const restJson = JSON.stringify(rest);
			if (restJson !== this.restRow) {
				this.sql.putState.run(restJson, now);
				this.restRow = restJson;
			} else this.sql.stamp.run(now);
			const live = new Set();
			chats.forEach((chat, position) => {
				live.add(chat.id);
				const { messages = [], ...meta } = chat;
				const json = JSON.stringify(meta);
				const prev = this.chatRows.get(chat.id);
				if (!prev || prev.json !== json || prev.position !== position) {
					this.sql.putChat.run(chat.id, position, json);
					this.chatRows.set(chat.id, { position, json });
					changed.add(chat.id);
				}
				let rows = this.rows.get(chat.id);
				if (!rows) {
					// A new thread, or one whose rows on disk aren't trusted: start it over.
					this.sql.dropMessages.run(chat.id, 0);
					rows = [];
					this.rows.set(chat.id, rows);
				}
				const from = full
					? 0
					: Math.min(
							rows.length,
							this.tail.get(chat.id) ?? rows.length,
							touched.get(chat.id) ?? Infinity
						);
				let tail = messages.length;
				for (let i = from; i < messages.length; i++) {
					if (tail === messages.length && messages[i]?.status === 'running') tail = i;
					const j = JSON.stringify(messages[i]);
					if (rows[i] !== j) {
						this.sql.putMessage.run(chat.id, i, j);
						rows[i] = j;
						changed.add(chat.id);
					}
				}
				if (rows.length > messages.length) {
					this.sql.dropMessages.run(chat.id, messages.length);
					rows.length = messages.length;
					changed.add(chat.id);
				}
				this.tail.set(chat.id, tail);
			});
			for (const id of [...this.chatRows.keys()])
				if (!live.has(id)) {
					this.sql.dropChat.run(id);
					this.sql.dropMessages.run(id, 0);
					this.chatRows.delete(id);
					this.rows.delete(id);
					this.tail.delete(id);
				}
			this.db.exec('COMMIT');
		} catch (e) {
			try {
				this.db.exec('ROLLBACK');
			} catch {
				// already rolled back
			}
			this.reset();
			throw e;
		}
		return changed;
	}
	/** Whether a thread had a running message at the last write. */
	running(chat) {
		return (this.tail.get(chat.id) ?? chat.messages.length) < chat.messages.length;
	}
	close() {
		this.db.close();
	}
}
