// One review, end to end, with every outside effect injected. See prompts.ts for the reviewers.
import {
	applyCrosscheck,
	finalStatus,
	liveBlockers,
	liveFindings,
	parseCrosscheck,
	parseReview,
	parseVoice,
	resolvePrevious,
	type Finding,
	type PreviousFinding,
	type ReviewStatus,
	type ReviewerResult,
	type ReviewerRole
} from './findings';
import type { ProgressReporter } from './progress';
import { crosscheckPrompt, reviewPrompt, voicePrompt } from './prompts';
import {
	CODEX_ALLOWED_FOR_PR_REVIEW,
	type AgentRun,
	type ReviewProvider,
	type ReviewSlot
} from './runner';

export const ROLES: [ReviewerRole, ReviewerRole] = ['integrator', 'breaker'];

export const DEFAULT_SLOTS: [ReviewSlot, ReviewSlot] = [
	{ provider: 'claude', model: '' },
	{ provider: 'claude', model: '' }
];

export interface ResolvedSlots {
	slots: [ReviewSlot, ReviewSlot] | null;
	notices: string[];
}

/**
 * Applies what this machine can run. A slot that can't run moves to a usable provider with a notice,
 * so a Claude-only machine still gets two reviewers. Null means no reviewer can run at all.
 */
export function resolveSlots(
	wanted: ReviewSlot[] | undefined,
	installed: Record<ReviewProvider, boolean>,
	codexAllowed = CODEX_ALLOWED_FOR_PR_REVIEW
): ResolvedSlots {
	const usable = (p: ReviewProvider) => installed[p] && (p !== 'codex' || codexAllowed);
	const fallback = (['claude', 'codex'] as const).find(usable);
	if (!fallback)
		return { slots: null, notices: ['No reviewer CLI is available on this computer.'] };
	const notices: string[] = [];
	const slots = ROLES.map((role, i) => {
		const slot = wanted?.[i] ?? DEFAULT_SLOTS[i];
		if (usable(slot.provider)) return slot;
		notices.push(
			`The ${role} slot asked for ${slot.provider}, which ${installed[slot.provider] ? 'is not yet allowed for PR review' : 'is not installed here'}. Used ${fallback} instead.`
		);
		return { provider: fallback, model: '' };
	}) as [ReviewSlot, ReviewSlot];
	return { slots, notices };
}

export interface ReviewDeps {
	/** Runs one reviewer in the bundle. */
	run: (
		slot: ReviewSlot,
		prompt: string,
		onActivity?: (action: string | null) => void
	) => Promise<AgentRun>;
	/** Latest head, to catch a push that landed during the review. */
	currentHead: () => Promise<string>;
	progress?: ProgressReporter;
}

export interface ReviewOutcome {
	status: ReviewStatus;
	/** What the change does. The Integrator's, since it reads outward from the diff. */
	summary: string;
	findings: Finding[];
	previous: PreviousFinding[];
	questions: string[];
	notReviewed: { path: string; reason: string }[];
	notices: string[];
	costUsd: number;
	error: string | null;
	/** Should this commit be approved, 0 to 10: the reviewers' average. Null when neither scored it. */
	approval: number | null;
}

export async function reviewPullRequest(input: {
	slots: [ReviewSlot, ReviewSlot];
	/** Replaces a reviewer's built-in persona. */
	personas?: Partial<Record<ReviewerRole, string | null>>;
	/** Rewords the finished findings in this voice. */
	voice?: { slot: ReviewSlot; text: string } | null;
	/** Live findings from the review of an earlier commit, for the reviewers to recheck. */
	previous?: Finding[];
	bundleDir: string;
	treeState: string;
	partial: boolean;
	headSha: string;
	deps: ReviewDeps;
}): Promise<ReviewOutcome> {
	const { slots, personas, bundleDir, treeState, deps } = input;
	let costUsd = 0;
	const errors: string[] = [];
	const call = async (slot: ReviewSlot, prompt: string, role: ReviewerRole) => {
		const run = await deps.run(slot, prompt, (action) => deps.progress?.activity(role, action));
		costUsd += run.costUsd;
		if (run.error) errors.push(run.error);
		return run;
	};

	// One retry on unusable output. A reviewer that still fails makes the whole review failed.
	const firstPass = async (i: number): Promise<ReviewerResult | null> => {
		const prompt = reviewPrompt(
			ROLES[i],
			bundleDir,
			treeState,
			personas?.[ROLES[i]],
			input.previous
		);
		for (let attempt = 0; attempt < 2; attempt++) {
			deps.progress?.reviewer(ROLES[i], attempt ? 'retrying' : 'working');
			const run = await call(slots[i], prompt, ROLES[i]);
			if (run.error) continue;
			const parsed = parseReview(run.text, ROLES[i]);
			if (parsed) {
				deps.progress?.reviewer(ROLES[i], 'done');
				return parsed;
			}
			errors.push(`The ${ROLES[i]} returned output that could not be read.`);
		}
		deps.progress?.reviewer(ROLES[i], 'failed');
		return null;
	};
	deps.progress?.stage('reviewing');
	const results = await Promise.all(ROLES.map((_, i) => firstPass(i)));

	let findings = results.flatMap((r) => r?.findings ?? []);

	// Each reviewer tests the other's blockers. Only run when both finished: a reviewer that failed
	// already makes this review failed, and its findings should reach you untouched.
	if (results.every(Boolean)) {
		if (findings.some((f) => f.severity === 'blocker')) deps.progress?.stage('crosschecking');
		const checks = await Promise.all(
			ROLES.map(async (role, i) => {
				const blockers = findings.filter((f) => f.severity === 'blocker' && f.reviewer !== role);
				if (!blockers.length) return [];
				deps.progress?.reviewer(role, 'checking');
				const run = await call(
					slots[i],
					crosscheckPrompt(role, bundleDir, treeState, blockers, personas?.[role]),
					role
				);
				deps.progress?.reviewer(role, 'done');
				return { blockers, results: run.error ? null : parseCrosscheck(run.text) };
			})
		);
		for (const check of checks) {
			if (Array.isArray(check)) continue;
			const ids = new Set(check.blockers.map((b) => b.id));
			const tested = applyCrosscheck(
				findings.filter((f) => ids.has(f.id)),
				check.results
			);
			findings = findings.map((f) => tested.find((t) => t.id === f.id) ?? f);
		}
	}

	const scores = results.flatMap((r) => (r?.approval == null ? [] : [r.approval]));
	const average = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
	const base = {
		// A blocker that survived the cross-check caps it, whatever a reviewer scored before that.
		approval:
			average == null
				? null
				: Math.round(Math.min(average, liveBlockers(findings).length ? 3 : 10)),
		summary: results.map((r) => r?.summary).find(Boolean) ?? '',
		findings,
		previous: resolvePrevious(input.previous ?? [], results),
		questions: results.flatMap((r) => r?.questions ?? []),
		notReviewed: results.flatMap((r) => r?.notReviewed ?? []),
		notices: [] as string[],
		costUsd,
		error: null
	};
	const status = finalStatus({ results, partial: input.partial, findings });
	if (status === 'failed') return { ...base, status, error: errors.join(' ') || 'Review failed' };

	if ((await deps.currentHead()) !== input.headSha) return { ...base, status: 'stale' };

	// Last, so it only rewords what survived. Failing here costs the wording, never a finding.
	const live = liveFindings(findings);
	if (!input.voice || !live.length) return { ...base, status };
	deps.progress?.stage('voicing');
	const prompt = voicePrompt(input.voice.text, live);
	let voiced: Map<string, string> | null = null;
	for (let attempt = 0; attempt < 2 && !voiced; attempt++) {
		const run = await deps.run(input.voice.slot, prompt);
		costUsd += run.costUsd;
		voiced = run.error ? null : parseVoice(run.text);
	}
	const reworded = voiced ?? new Map<string, string>();
	const missed = live.filter((f) => !reworded.has(f.id)).length;
	return {
		...base,
		status,
		costUsd,
		findings: findings.map((f) =>
			!f.dropped && reworded.has(f.id) ? { ...f, voiced: reworded.get(f.id) } : f
		),
		notices: missed
			? [
					`${missed} of ${live.length} findings kept the reviewers' wording: your voice couldn't be applied.`
				]
			: []
	};
}
