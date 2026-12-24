import { db, schema } from '@corpus/db';
import { notify } from '@corpus/db/notify';
import { LOCAL, updateStatus } from './local-install.js';
import { workbenchAllowed } from './wrx/access.js';

/**
 * Imported once at server start: a local install checks origin/master a couple of minutes in,
 * then every 6 hours, and tells its users once per new upstream commit. Applying is left to the
 * login script or the Update now button, so nothing restarts under someone mid-work.
 */
async function check() {
	try {
		const s = await updateStatus();
		if (!s.behind) return;
		const users = await db
			.select({ id: schema.user.id, email: schema.user.email })
			.from(schema.user);
		const changes = `${s.behind} new change${s.behind === 1 ? '' : 's'}.`;
		const next = s.blocked
			? `Not installed automatically: ${s.blocked}.`
			: s.auto && process.env.CORPUS_AUTOSTART
				? 'Installs at your next login, or update now in Settings.'
				: 'Open Settings to update.';
		await notify(
			users
				.filter((u) => workbenchAllowed(u.email))
				.map((u) => ({
					userId: u.id,
					type: 'update_available' as const,
					title: 'Corpus update available',
					body: `${changes} ${next}`,
					href: '/settings#updates',
					dedupeKey: `update_available:${s.remote}:${u.id}`
				}))
		);
	} catch (error) {
		console.warn('[corpus] update check failed:', error);
	}
}

if (LOCAL) {
	setTimeout(check, 2 * 60_000).unref();
	setInterval(check, 6 * 60 * 60_000).unref();
}
