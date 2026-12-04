// Turns stored findings into the GitHub review you preview and post.
import { commentableLines, type ReviewComment } from '@corpus/core/integrations';
import type { Finding } from './findings';

// Reviewer text is shaped by hostile PRs, so it must not be able to ping anyone under your name.
const quiet = (text: string) => text.replace(/@(?=[\w-])/g, '@​');

function renderFinding(f: Finding) {
	// The user's own words, so they post as written, mentions included.
	if (f.custom) return f.custom;
	// The label stays outside the rewording, so no voice can change how serious a finding reads.
	const label = `**${f.severity[0].toUpperCase()}${f.severity.slice(1)}${f.disputed ? ' (disputed)' : ''}:**`;
	if (f.voiced) return quiet(`${label} ${f.voiced}`);
	return quiet(
		[
			`${label} ${f.title}`,
			[f.trigger, f.impact].filter(Boolean).join(' '),
			f.fix && `Suggested fix: ${f.fix}`
		]
			.filter(Boolean)
			.join('\n\n')
	);
}

/**
 * Dropped, dismissed and already-posted findings stay out. Everything else is posted: findings GitHub can't anchor
 * to a diff line go in the review body, because a rejected or skipped comment would lose them.
 */
export function buildGithubReview(findings: Finding[], patch: string) {
	const lines = commentableLines(patch);
	const live = findings.filter(
		(f) => !f.dropped && f.outcome !== 'dismissed' && f.outcome !== 'posted'
	);
	const comments: ReviewComment[] = [];
	const unanchored: Finding[] = [];
	for (const f of live) {
		if (f.line && lines.get(f.file)?.has(f.line))
			comments.push({ path: f.file, line: f.line, body: renderFinding(f) });
		else unanchored.push(f);
	}
	// Inline comments speak for themselves; the body only carries what couldn't be anchored to a line.
	const body = unanchored
		.map(
			(f) => `${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`: ` : ''}${renderFinding(f)}`
		)
		.join('\n\n');
	return { body, comments, ids: live.map((f) => f.id) };
}
