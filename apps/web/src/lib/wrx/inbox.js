// The "Needs you" list: which threads are waiting on the human, and which of those are new enough to
// announce. Kept out of app.js so the rules can be tested without a DOM.

// Why a thread needs the human: its last turn finished, failed, or paused handoffs for a reply. A thread
// drops out once the human has seen that turn end (seenAt), until its next turn ends. `since` is when
// the list started existing; anything that ended before it counts as seen.
/** @param {{ updatedAt?: string, seenAt?: string, status: string, awaitingReply?: boolean, messages: { role: string }[] }} c @param {string} [since] */
export function needsYou(c, since = '') {
	const ended = c.updatedAt;
	if (!ended || ended <= (c.seenAt || since || '')) return null;
	if (c.status === 'failed') return 'Failed';
	if (c.status !== 'completed') return null;
	if (c.awaitingReply) return 'Paused';
	return c.messages.findLast((m) => m.role !== 'system')?.role === 'agent' ? 'Finished' : null;
}

// Returns a function that, given each fresh state, lists the threads that newly need the human, once per
// turn end. The first state only records what's already waiting, so a page load doesn't notify for it.
export function inboxWatcher() {
	const announced = new Map();
	let initialized = false;
	/** @param {any[]} chats @param {string} [since] */
	return (chats, since) => {
		const fresh = [];
		for (const c of chats) {
			const why = needsYou(c, since);
			if (!why || announced.get(c.id) === c.updatedAt) continue;
			announced.set(c.id, c.updatedAt);
			if (initialized) fresh.push({ chat: c, why });
		}
		initialized = true;
		return fresh;
	};
}

// Marks a dismissed toast's turn end seen on the server. `shown` maps toast key -> the turn end it showed
// and keeps a dismissed toast from coming back on the next refresh; if the server never records the
// dismissal, the entry is dropped so the toast returns instead of being lost. Resolves to the error, if any.
/**
 * @param {{ id: string, updatedAt?: string }} c
 * @param {string} key
 * @param {Map<string, string>} shown
 * @param {(body: { seen: { id: string, at?: string }[] }) => Promise<unknown>} post
 * @returns {Promise<Error | null>}
 */
export async function acknowledge(c, key, shown, post) {
	try {
		await post({ seen: [{ id: c.id, at: c.updatedAt }] });
		return null;
	} catch (e) {
		shown.delete(key);
		return /** @type {Error} */ (e);
	}
}
