// REST reads and the one write that Integration Review needs for a single pull request.
import { ProviderAuthError } from './types';

const API = 'https://api.github.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 5;

export interface PullRef {
	owner: string;
	repo: string;
	number: number;
}

export interface PullComment {
	author: string;
	body: string;
	path?: string;
	line?: number | null;
	/** Conversation comment, review summary or line comment. */
	kind: 'issue' | 'review' | 'line';
	/** A review's verdict: APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED. */
	state?: string;
	/** When it was posted (a review's submit time). */
	at: string;
}

export interface PullDetails {
	title: string;
	body: string;
	author: string;
	draft: boolean;
	state: string;
	headSha: string;
	baseSha: string;
	baseRef: string;
	/** GitHub's test merge with the current base. Null while computing or when conflicted. */
	mergeSha: string | null;
	mergeable: boolean | null;
	commits: { sha: string; message: string }[];
	comments: PullComment[];
	checks: { name: string; status: string; conclusion: string | null }[];
}

export interface PullDiff {
	patch: string;
	/** True when GitHub wouldn't produce the full diff, so some of the change is missing. */
	partial: boolean;
}

export interface ReviewComment {
	path: string;
	line: number;
	body: string;
}

/** The `owner/repo#123` subtitle that poll() stores on integration items. */
export function parsePullRef(subtitle: string | null | undefined): PullRef | null {
	const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(subtitle ?? '');
	return match ? { owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
}

async function request(token: string, path: string, init: RequestInit = {}, accept?: string) {
	const res = await fetch(`${API}${path}`, {
		...init,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: accept ?? 'application/vnd.github+json',
			'User-Agent': 'corpus-app',
			'X-GitHub-Api-Version': '2022-11-28',
			...(init.body ? { 'Content-Type': 'application/json' } : {})
		}
	});
	if (res.status === 401) throw new ProviderAuthError('GitHub token rejected');
	return res;
}

async function json<T>(token: string, path: string): Promise<T> {
	const res = await request(token, path);
	if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
	return (await res.json()) as T;
}

/** Up to MAX_PAGES of a list. The second value reports whether more remained. */
async function list<T>(token: string, path: string): Promise<[T[], boolean]> {
	const out: T[] = [];
	const join = path.includes('?') ? '&' : '?';
	for (let page = 1; page <= MAX_PAGES; page++) {
		const batch = await json<T[]>(token, `${path}${join}per_page=${PAGE_SIZE}&page=${page}`);
		out.push(...batch);
		if (batch.length < PAGE_SIZE) return [out, false];
	}
	return [out, true];
}

const base = ({ owner, repo }: PullRef) =>
	`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export async function pullDetails(token: string, ref: PullRef): Promise<PullDetails> {
	const pull = `${base(ref)}/pulls/${ref.number}`;
	const pr = await json<{
		title: string;
		body: string | null;
		state: string;
		draft?: boolean;
		user: { login: string } | null;
		head: { sha: string };
		base: { sha: string; ref: string };
		merge_commit_sha: string | null;
		mergeable: boolean | null;
	}>(token, pull);
	type Raw = {
		user: { login: string } | null;
		body: string | null;
		path?: string;
		line?: number | null;
		state?: string;
		created_at?: string;
		submitted_at?: string;
	};
	const [[commits], [threads], [issue], [reviews], checks] = await Promise.all([
		list<{ sha: string; commit: { message: string } }>(token, `${pull}/commits`),
		list<Raw>(token, `${pull}/comments`),
		list<Raw>(token, `${base(ref)}/issues/${ref.number}/comments`),
		list<Raw>(token, `${pull}/reviews`),
		json<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>(
			token,
			`${base(ref)}/commits/${pr.head.sha}/check-runs?per_page=${PAGE_SIZE}`
		)
	]);
	const comment =
		(kind: PullComment['kind']) =>
		(c: Raw): PullComment => ({
			author: c.user?.login ?? 'unknown',
			body: c.body ?? '',
			path: c.path,
			line: c.line,
			kind,
			state: c.state,
			at: c.submitted_at ?? c.created_at ?? ''
		});
	return {
		title: pr.title,
		body: pr.body ?? '',
		author: pr.user?.login ?? 'unknown',
		draft: pr.draft === true,
		state: pr.state,
		headSha: pr.head.sha,
		baseSha: pr.base.sha,
		baseRef: pr.base.ref,
		// merge_commit_sha can linger from an earlier test merge, so only trust it when mergeable.
		mergeSha: pr.mergeable === true ? pr.merge_commit_sha : null,
		mergeable: pr.mergeable,
		commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message })),
		comments: [
			...issue.map(comment('issue')),
			...reviews.map(comment('review')),
			...threads.map(comment('line'))
		].filter((c) => c.body.trim() || c.state === 'CHANGES_REQUESTED'),
		checks: checks.check_runs.map((c) => ({
			name: c.name,
			status: c.status,
			conclusion: c.conclusion
		}))
	};
}

/**
 * The full diff when GitHub will produce one. Oversized PRs fall back to per-file patches, which
 * GitHub truncates, so that result is always marked partial.
 */
export async function pullDiff(token: string, ref: PullRef): Promise<PullDiff> {
	const pull = `${base(ref)}/pulls/${ref.number}`;
	const res = await request(token, pull, {}, 'application/vnd.github.diff');
	if (res.ok) return { patch: await res.text(), partial: false };
	if (res.status !== 406 && res.status !== 422)
		throw new Error(`GitHub ${res.status} on ${pull}: ${await res.text()}`);
	const [files] = await list<{ filename: string; patch?: string }>(token, `${pull}/files`);
	const patch = files
		.map(
			(f) => `--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch ?? '(patch omitted by GitHub)'}`
		)
		.join('\n');
	return { patch, partial: true };
}

/** The repository at one commit, as a tar.gz stream. Merge and fork commits resolve through the base repo. */
export async function pullTarball(token: string, ref: PullRef, sha: string) {
	const path = `${base(ref)}/tarball/${encodeURIComponent(sha)}`;
	const res = await request(token, path);
	if (!res.ok || !res.body) throw new Error(`GitHub ${res.status} on ${path}`);
	return res.body;
}

/**
 * Posts as the connected user. Comments, or approves when the user explicitly asks. It never requests
 * changes: blocking someone's PR stays a decision made on GitHub.
 */
export async function postPullReview(
	token: string,
	ref: PullRef,
	review: {
		commitSha: string;
		body: string;
		comments: ReviewComment[];
		event?: 'COMMENT' | 'APPROVE';
	}
): Promise<{ url: string; author: string | null }> {
	const path = `${base(ref)}/pulls/${ref.number}/reviews`;
	const res = await request(token, path, {
		method: 'POST',
		body: JSON.stringify({
			commit_id: review.commitSha,
			event: review.event ?? 'COMMENT',
			// Omitted when empty: a review made only of line comments needs no summary.
			body: review.body || undefined,
			comments: review.comments.map((c) => ({
				path: c.path,
				line: c.line,
				side: 'RIGHT',
				body: c.body
			}))
		})
	});
	if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
	const posted = (await res.json()) as { html_url: string; user?: { login?: string } | null };
	return { url: posted.html_url, author: posted.user?.login ?? null };
}

/** Lines a review comment can anchor to: added or context lines on the new side, by file. */
export function commentableLines(patch: string): Map<string, Set<number>> {
	const out = new Map<string, Set<number>>();
	let lines: Set<number> | null = null;
	let next = 0;
	for (const row of patch.split('\n')) {
		if (row.startsWith('diff --git ')) {
			lines = null;
			continue;
		}
		const file = /^\+\+\+ b\/(.+)$/.exec(row);
		if (file) {
			lines = new Set();
			out.set(file[1]!, lines);
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
		if (hunk) {
			next = Number(hunk[1]);
			continue;
		}
		if (!lines || !next) continue;
		if (row.startsWith('+') || row.startsWith(' ')) lines.add(next++);
	}
	return out;
}

/** Opens a pull request from `head` into `base`. `draft` falls back to a normal PR where drafts aren't allowed. */
export async function createPull(
	token: string,
	repo: { owner: string; repo: string },
	input: { title: string; head: string; base: string; body: string; draft: boolean }
): Promise<{ url: string; number: number; draft: boolean }> {
	const open = async (draft: boolean) =>
		fetch(`${API}/repos/${repo.owner}/${repo.repo}/pulls`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: 'application/vnd.github+json',
				'Content-Type': 'application/json',
				'X-GitHub-Api-Version': '2022-11-28'
			},
			body: JSON.stringify({ ...input, draft })
		});
	let res = await open(input.draft);
	let draft = input.draft;
	// Plans without draft PRs answer 422 with a message about drafts.
	if (res.status === 422 && input.draft) {
		const text = await res.clone().text();
		if (/draft/i.test(text)) {
			res = await open(false);
			draft = false;
		}
	}
	if (!res.ok) {
		const data = (await res.json().catch(() => null)) as {
			message?: string;
			errors?: { message?: string }[];
		} | null;
		const detail = data?.errors
			?.map((e) => e.message)
			.filter(Boolean)
			.join('; ');
		throw new Error(`GitHub ${res.status}: ${detail || data?.message || res.statusText}`);
	}
	const pr = (await res.json()) as { html_url: string; number: number; draft: boolean };
	return { url: pr.html_url, number: pr.number, draft: pr.draft ?? draft };
}

/** Replaces a pull request's description. */
export async function updatePullBody(token: string, ref: PullRef, body: string) {
	const res = await fetch(`${API}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, {
		method: 'PATCH',
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'Content-Type': 'application/json',
			'X-GitHub-Api-Version': '2022-11-28'
		},
		body: JSON.stringify({ body })
	});
	if (!res.ok) throw new Error(`GitHub ${res.status}: ${res.statusText}`);
}

/** One line comment on a pull request's diff, as GitHub shows it in a conversation. */
export interface PullLineComment {
	id: number;
	/** The conversation's first comment. GitHub always points replies at it, never at another reply. */
	replyTo: number | null;
	author: string;
	body: string;
	path: string;
	/** Where it sits on the current diff. Null once the code it was on has changed. */
	line: number | null;
	startLine: number | null;
	side: 'LEFT' | 'RIGHT';
	/** The line when it was written, for comments on older code. */
	originalLine: number | null;
	createdAt: string;
	url: string;
}

/** Every line comment on the PR, oldest first, with the head they'd be anchored against. */
export async function pullLineComments(
	token: string,
	ref: PullRef
): Promise<{ headSha: string; comments: PullLineComment[] }> {
	const pull = `${base(ref)}/pulls/${ref.number}`;
	type Raw = {
		id: number;
		in_reply_to_id?: number;
		user: { login: string } | null;
		body: string | null;
		path: string;
		line: number | null;
		start_line: number | null;
		side?: 'LEFT' | 'RIGHT';
		original_line: number | null;
		created_at: string;
		html_url: string;
	};
	const [pr, [raw]] = await Promise.all([
		json<{ head: { sha: string } }>(token, pull),
		list<Raw>(token, `${pull}/comments`)
	]);
	return {
		headSha: pr.head.sha,
		comments: raw.map((c) => ({
			id: c.id,
			replyTo: c.in_reply_to_id ?? null,
			author: c.user?.login ?? 'unknown',
			body: c.body ?? '',
			path: c.path,
			line: c.line,
			startLine: c.start_line,
			side: c.side ?? 'RIGHT',
			originalLine: c.original_line,
			createdAt: c.created_at,
			url: c.html_url
		}))
	};
}

/** Posts one line comment straight away (not part of a pending review), as the connected user. */
export async function postLineComment(
	token: string,
	ref: PullRef,
	comment: {
		commitSha: string;
		path: string;
		line: number;
		side: 'LEFT' | 'RIGHT';
		/** First line of a multi-line comment, on the same side. */
		startLine?: number;
		body: string;
	}
) {
	const path = `${base(ref)}/pulls/${ref.number}/comments`;
	const res = await request(token, path, {
		method: 'POST',
		body: JSON.stringify({
			commit_id: comment.commitSha,
			path: comment.path,
			line: comment.line,
			side: comment.side,
			...(comment.startLine && comment.startLine < comment.line
				? { start_line: comment.startLine, start_side: comment.side }
				: {}),
			body: comment.body
		})
	});
	if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
}

/** Replies to a line comment's conversation straight away, as the connected user. */
export async function replyLineComment(
	token: string,
	ref: PullRef,
	commentId: number,
	body: string
) {
	const path = `${base(ref)}/pulls/${ref.number}/comments/${commentId}/replies`;
	const res = await request(token, path, { method: 'POST', body: JSON.stringify({ body }) });
	if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
}
