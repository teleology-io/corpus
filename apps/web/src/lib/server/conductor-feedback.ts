// Which comments on a Conductor PR are worth sending back to its agents.
import type { PullComment } from '@corpus/core/integrations';

// A nit or an approval still goes to the agents when it points at real harm.
const DETRIMENTAL =
	/\b(bugs?|buggy|break(s|ing)?|broken|crash(es|ing)?|security|vulnerab\w*|leaks?|leaking|race|deadlocks?|data loss|incorrect|wrong|fails?|failing|failure|exceptions?|panics?|regressions?|injection|unsafe|infinite|blockers?|blocking)\b/i;
// Praise or sign-off at the start: "LGTM", "Looks good", "Ship it", 👍.
const APPROVING =
	/^\W*(lgtm|looks good|ship\s*it|approved?\b|nice\b|great\b|thanks?\b|thank you|\+1|:\+1:|👍|🚀|✅)/i;
// Marked optional by the reviewer: "nit:", "Nitpick", "minor:", "optional:", "non-blocking".
const NIT = /^\W*(nit|nitpick|minor|optional|non-?blocking|small thing|style)\b/i;

/**
 * New feedback from others since `since`: change requests, line comments and review or conversation
 * comments, minus approvals, LGTMs and nits that don't point at real harm, and bot chatter in the
 * conversation (deploy previews, coverage). `latest` is the newest time seen, ignored ones included,
 * so they aren't looked at again.
 */
export function prFeedback(comments: PullComment[], o: { author: string; since: string }) {
	// Compared as numbers: GitHub writes "…05Z" and toISOString "…05.000Z".
	const since = Date.parse(o.since) || 0;
	let latest = since;
	const keep: PullComment[] = [];
	for (const c of comments) {
		const at = Date.parse(c.at) || 0;
		if (at > latest) latest = at;
		if (at <= since || c.author === o.author) continue;
		if (c.state === 'CHANGES_REQUESTED') {
			keep.push(c);
			continue;
		}
		const body = c.body.trim();
		if (!body || c.state === 'DISMISSED' || c.state === 'PENDING') continue;
		if (c.kind === 'issue' && c.author.endsWith('[bot]')) continue;
		const optional = c.state === 'APPROVED' || APPROVING.test(body) || NIT.test(body);
		if (optional && !DETRIMENTAL.test(body)) continue;
		keep.push(c);
	}
	return { keep, latest: new Date(latest).toISOString() };
}
