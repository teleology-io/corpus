<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { refreshAll } from '$app/navigation';
	import { BellRing, Plus, Trash2 } from '@lucide/svelte';
	import Switch from '#lib/components/ui/Switch.svelte';
	import Icon, { ICONS } from '#lib/components/ui/Icon.svelte';
	import Avatar from '#lib/components/ui/Avatar.svelte';
	import { api } from '#lib/api.js';
	import { attempt, readToastPrefs, saveToastPrefs, toast } from '#lib/stores/toast.svelte.js';
	import { DEFAULT_TOAST_PREFS, TOAST_SECONDS } from '#lib/stores/toast-prefs.js';
	import { currentSubscription, disablePush, enablePush, pushSupported } from '#lib/push.js';
	import {
		DEFAULT_REWRITE_PREFS,
		readRewritePrefs,
		saveRewritePrefs
	} from '#lib/stores/rewrite-prefs.js';
	import {
		removeRewriteModel,
		rewriteModelStored,
		rewriteSupported,
		stopRewriteDownload
	} from '#lib/components/notes/rewrite.js';
	import {
		DEFAULT_STANDUP_DEVICE_PREFS,
		readStandupDevicePrefs,
		saveStandupDevicePrefs
	} from '#lib/stores/standup-prefs.js';
	import { SETTINGS, type SettingKey } from '#lib/settings.js';
	import { sidebar } from '#lib/stores/sidebar.svelte.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let name = $state('');
	let timezone = $state('');
	let weekStartsOn = $state(0);
	let types = $state<typeof data.prefs.types>([]);
	let quietOn = $state(false);
	let quietStart = $state('22:00');
	let quietEnd = $state('07:00');
	let dailyDigest = $state(false);
	let pushOn = $state(false);
	let pushAvailable = $state(false);
	let toastPrefs = $state({ ...DEFAULT_TOAST_PREFS });
	let rewritePrefs = $state({ ...DEFAULT_REWRITE_PREFS });
	let rewriteAvailable = $state<boolean | null>(null);
	let rewriteStored = $state(false);
	let newCat = $state({ name: '', color: '#2C87F2', icon: 'calendar' });
	let standupEnabled = $state(false);
	let standupDetail = $state('compact');
	let standupDevice = $state({ ...DEFAULT_STANDUP_DEVICE_PREFS });
	let autostart = $state<{ supported: boolean; on: boolean } | null>(null);
	type UpdateInfo = {
		head: string;
		behind: number;
		commits: string[];
		blocked: string | null;
		auto: boolean;
		autostarted: boolean;
		error?: string;
	};
	let update = $state<UpdateInfo | null>(null);
	let updateBusy = $state(false);

	// Seed the form once; live refreshes (refreshAll on notifications) must not wipe edits.
	untrack(() => {
		name = data.user.name;
		timezone = data.user.timezone;
		weekStartsOn = data.user.weekStartsOn;
		types = data.prefs.types.map((t) => ({ ...t }));
		quietOn = !!data.prefs.quietStart;
		quietStart = data.prefs.quietStart ?? '22:00';
		quietEnd = data.prefs.quietEnd ?? '07:00';
		dailyDigest = data.prefs.dailyDigest;
		standupEnabled = data.settings['standup.enabled'];
		standupDetail = data.settings['standup.detail'];
	});

	onMount(async () => {
		toastPrefs = readToastPrefs();
		standupDevice = readStandupDevicePrefs();
		rewritePrefs = readRewritePrefs();
		void rewriteSupported().then((ok) => (rewriteAvailable = ok));
		void rewriteModelStored().then((stored) => (rewriteStored = stored));
		// Only answers for a local `make dev`; anywhere else the section stays hidden.
		void api<{ supported: boolean; on: boolean }>('/api/autostart')
			.then((r) => (autostart = r))
			.catch(() => {});
		// Also local-install only (404 elsewhere, so the section stays hidden).
		void api<UpdateInfo>('/api/update')
			.then((r) => (update = r))
			.catch(() => {});
		pushAvailable = pushSupported() && !!data.config.vapidKey;
		if (pushAvailable) pushOn = !!(await currentSubscription());
	});

	async function saveProfile(e: SubmitEvent) {
		e.preventDefault();
		const ok = await attempt(() =>
			api('/api/me', { method: 'PATCH', body: { name, timezone, weekStartsOn } }).then(() => true)
		);
		if (ok) {
			toast('Profile saved', { tone: 'success' });
			await refreshAll();
		}
	}

	let prefTimer: ReturnType<typeof setTimeout>;
	function savePrefs() {
		clearTimeout(prefTimer);
		prefTimer = setTimeout(() => {
			void attempt(() =>
				api('/api/notifications/prefs', {
					method: 'PUT',
					body: {
						types,
						quietStart: quietOn ? quietStart : null,
						quietEnd: quietOn ? quietEnd : null,
						dailyDigest
					}
				})
			);
		}, 300);
	}

	async function togglePush(on: boolean) {
		const ok = await attempt(async () => {
			if (on) await enablePush(data.config.vapidKey!);
			else await disablePush();
			return true;
		}, 'Push notifications');
		pushOn = ok ? on : !on;
		if (ok && on) toast('Push enabled on this device', { tone: 'success' });
	}

	async function removeModel() {
		const ok = await attempt(() => removeRewriteModel().then(() => true), 'Remove model');
		if (!ok) return;
		// Otherwise the next app load would download it straight back.
		rewritePrefs.enabled = false;
		saveRewritePrefs($state.snapshot(rewritePrefs));
		rewriteStored = false;
		toast('Model removed from this browser', { tone: 'success' });
	}

	async function saveSetting(key: SettingKey, value: unknown) {
		const ok = await attempt(() =>
			api('/api/settings', { method: 'PATCH', body: { key, value } }).then(() => true)
		);
		if (ok) await refreshAll();
	}

	function toggleRewrite() {
		saveRewritePrefs($state.snapshot(rewritePrefs));
		if (!rewritePrefs.enabled) stopRewriteDownload();
	}

	async function addCategory(e: SubmitEvent) {
		e.preventDefault();
		if (!newCat.name.trim()) return;
		await attempt(() => api('/api/categories', { body: newCat }));
		newCat = { name: '', color: '#2C87F2', icon: 'calendar' };
		await refreshAll();
	}

	async function updateCategory(id: string, patch: Record<string, string>) {
		await attempt(() => api(`/api/categories/${id}`, { method: 'PATCH', body: patch }));
		await refreshAll();
	}

	async function removeCategory(id: string) {
		await attempt(() => api(`/api/categories/${id}`, { method: 'DELETE' }));
		await refreshAll();
	}

	const groups = $derived([...new Set(types.map((t) => t.group))]);
</script>

<svelte:head><title>Settings · Corpus</title></svelte:head>

<div class="mx-auto max-w-4xl space-y-6 p-4 lg:p-8">
	<section class="card p-5">
		<h2 class="font-semibold">Profile</h2>
		<form class="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]" onsubmit={saveProfile}>
			<Avatar name={data.user.name} image={data.user.image} size={64} />
			<div class="grid gap-3 sm:grid-cols-2">
				<div>
					<label class="label" for="s-name">Name</label>
					<input id="s-name" class="input" bind:value={name} required />
				</div>
				<div>
					<label class="label" for="s-email">Email</label>
					<input id="s-email" class="input bg-canvas" value={data.user.email} disabled />
				</div>
				<div>
					<label class="label" for="s-tz">Time zone</label>
					<select id="s-tz" class="input" bind:value={timezone}>
						{#each data.timezones as tz (tz)}<option value={tz}>{tz.replace(/_/g, ' ')}</option
							>{/each}
					</select>
				</div>
				<div>
					<label class="label" for="s-week">Week starts on</label>
					<select id="s-week" class="input" bind:value={weekStartsOn}>
						<option value={0}>Sunday</option>
						<option value={1}>Monday</option>
						<option value={6}>Saturday</option>
					</select>
				</div>
				<div class="sm:col-span-2"><button class="btn-primary">Save profile</button></div>
			</div>
		</form>
	</section>

	<section class="card p-5" id="appearance">
		<label class="flex items-center justify-between gap-4">
			<span class="flex min-w-0 flex-col">
				<span class="font-semibold">Compact sidebar</span>
				<span class="text-sm text-muted">
					Show the main menu as icons only on desktop, on this device. You can also toggle it from
					the button under Help Me.
				</span>
			</span>
			<Switch
				checked={sidebar.compact}
				onchange={(v) => sidebar.set(v ? 'compact' : 'full')}
				label="Compact sidebar"
			/>
		</label>
	</section>

	{#if autostart?.supported}
		<section class="card p-5" id="autostart">
			<label class="flex items-center justify-between gap-4">
				<span class="flex min-w-0 flex-col">
					<span class="font-semibold">Start Corpus when this computer starts</span>
					<span class="text-sm text-muted">
						Runs Corpus in the background when you log in, starting Docker first, then opens
						Workbench in your browser. No terminal needed. Turning it off takes effect at the next
						login; Corpus keeps running until then.
					</span>
				</span>
				<Switch
					bind:checked={autostart.on}
					onchange={async (on) => {
						const r = await attempt(
							() =>
								api<{ supported: boolean; on: boolean }>('/api/autostart', {
									method: 'PUT',
									body: { on }
								}),
							'Start at login'
						);
						autostart = r ?? { supported: true, on: !on };
					}}
					label="Start Corpus when this computer starts"
				/>
			</label>
		</section>
	{/if}

	{#if update}
		<section class="card p-5" id="updates">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<span class="flex min-w-0 flex-col">
					<span class="font-semibold">Updates</span>
					<span class="text-sm text-muted">
						{#if update.error}
							{update.error}
						{:else if update.behind}
							{update.behind} new change{update.behind === 1 ? '' : 's'} on origin/master (you're on
							{update.head}).
						{:else}
							Up to date with origin/master ({update.head}).
						{/if}
					</span>
				</span>
				<span class="flex shrink-0 gap-2">
					<button
						class="btn-outline h-8 px-3 text-sm"
						disabled={updateBusy}
						onclick={async () => {
							updateBusy = true;
							update =
								(await attempt(() => api<UpdateInfo>('/api/update'), 'Check for updates')) ??
								update;
							updateBusy = false;
						}}
					>
						Check now
					</button>
					{#if update.behind && !update.blocked}
						<button
							class="btn-primary h-8 px-3 text-sm"
							disabled={updateBusy}
							onclick={async () => {
								updateBusy = true;
								const r = await attempt(
									() =>
										api<{ updated: boolean; restarting: boolean }>('/api/update', {
											method: 'POST'
										}),
									'Update'
								);
								if (r?.restarting)
									toast('Updated. Corpus is restarting, this page reconnects in a minute', {
										tone: 'success'
									});
								else if (r?.updated)
									toast('Updated. Restart Corpus (make dev) to finish', { tone: 'success' });
								if (r?.updated) update = { ...update!, behind: 0, commits: [] };
								updateBusy = false;
							}}
						>
							Update now
						</button>
					{/if}
				</span>
			</div>
			{#if update.blocked && update.behind}
				<p class="mt-2 text-xs text-muted">Can't update here: {update.blocked}.</p>
			{/if}
			{#if update.commits.length}
				<ul class="mt-3 space-y-1 border-t border-line pt-3 text-xs text-muted">
					{#each update.commits as c (c)}
						<li class="truncate">
							<code>{c.slice(0, c.indexOf(' '))}</code>{c.slice(c.indexOf(' '))}
						</li>
					{/each}
				</ul>
			{/if}
			{#if autostart?.supported}
				<label class="mt-4 flex items-center justify-between gap-4 border-t border-line pt-4">
					<span class="flex min-w-0 flex-col">
						<span class="text-sm font-medium">Update automatically</span>
						<span class="text-xs text-muted">
							When Corpus starts at login, it first updates to origin/master. Skipped if this
							checkout has local changes or unpushed commits. Off: you get a notification and update
							from here.{autostart.on ? '' : ' Needs “Start Corpus when this computer starts”.'}
						</span>
					</span>
					<Switch
						bind:checked={update.auto}
						onchange={async (auto) => {
							const r = await attempt(
								() => api<{ auto: boolean }>('/api/update', { method: 'PUT', body: { auto } }),
								'Update automatically'
							);
							update = { ...update!, auto: r ? r.auto : !auto };
						}}
						label="Update automatically"
					/>
				</label>
			{/if}
		</section>
	{/if}

	<section class="card p-5" id="notifications">
		<div class="flex flex-wrap items-start gap-3">
			<div class="flex-1">
				<h2 class="font-semibold">Notifications</h2>
				<p class="text-sm text-muted">Choose how you hear about each kind of event.</p>
			</div>
			<div class="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
				<BellRing class="size-4 text-primary-500" />
				<span class="text-sm">Push on this device</span>
				<Switch
					checked={pushOn}
					disabled={!pushAvailable}
					label="Push on this device"
					onchange={togglePush}
				/>
			</div>
		</div>
		{#if !pushAvailable}
			<p class="mt-2 text-xs text-muted">
				{data.config.vapidKey
					? 'This browser does not support web push.'
					: 'Web push is not configured on the server (VAPID keys).'}
			</p>
		{/if}

		<div class="mt-5 overflow-x-auto">
			<table class="w-full min-w-[520px] text-sm">
				<thead>
					<tr class="text-left text-xs text-muted">
						<th class="pb-2 font-medium">Type</th>
						<th class="w-20 pb-2 text-center font-medium">In-app</th>
						<th class="w-20 pb-2 text-center font-medium">Push</th>
						<th class="w-20 pb-2 text-center font-medium">Email</th>
					</tr>
				</thead>
				{#each groups as g (g)}
					<tbody>
						<tr
							><td
								colspan="4"
								class="pt-4 pb-1 text-[11px] font-semibold tracking-wide text-gray-400 uppercase"
								>{g}</td
							></tr
						>
						{#each types.filter((t) => t.group === g) as t (t.type)}
							<tr class="border-t border-line/70">
								<td class="py-2.5 pr-3">
									<p class="font-medium">{t.label}</p>
									<p class="text-xs text-muted">{t.description}</p>
								</td>
								<td class="text-center"
									><input
										type="checkbox"
										class="size-4 accent-primary-500"
										bind:checked={t.inApp}
										onchange={savePrefs}
										aria-label="{t.label} in-app"
									/></td
								>
								<td class="text-center"
									><input
										type="checkbox"
										class="size-4 accent-primary-500"
										bind:checked={t.push}
										onchange={savePrefs}
										aria-label="{t.label} push"
									/></td
								>
								<td class="text-center"
									><input
										type="checkbox"
										class="size-4 accent-primary-500"
										bind:checked={t.email}
										onchange={savePrefs}
										aria-label="{t.label} email"
									/></td
								>
							</tr>
						{/each}
					</tbody>
				{/each}
			</table>
		</div>

		<div class="mt-6 flex flex-col gap-4 border-t border-line pt-5">
			<div>
				<label class="flex items-center justify-between gap-4">
					<span class="flex min-w-0 flex-col">
						<span class="text-sm font-medium">Quiet hours</span>
						<span class="text-xs text-muted">No push notifications during this window.</span>
					</span>
					<Switch bind:checked={quietOn} onchange={savePrefs} label="Quiet hours" />
				</label>
				{#if quietOn}
					<div class="mt-2 flex items-center gap-2">
						<input type="time" class="input" bind:value={quietStart} onchange={savePrefs} />
						<span class="text-muted">to</span>
						<input type="time" class="input" bind:value={quietEnd} onchange={savePrefs} />
					</div>
				{/if}
			</div>
			<label class="flex items-center justify-between gap-4">
				<span class="flex min-w-0 flex-col">
					<span class="text-sm font-medium">Daily digest</span>
					<span class="text-xs text-muted">A 7am summary of your day's appointments and tasks.</span
					>
				</span>
				<Switch bind:checked={dailyDigest} onchange={savePrefs} label="Daily digest" />
			</label>
			<label class="flex items-center justify-between gap-4">
				<span class="flex min-w-0 flex-col">
					<span class="text-sm font-medium">Keep pop-ups until dismissed</span>
					<span class="text-xs text-muted">
						Applies to every pop-up card in Corpus, on this device. Close them with the X.
					</span>
				</span>
				<Switch
					bind:checked={toastPrefs.sticky}
					onchange={() => saveToastPrefs($state.snapshot(toastPrefs))}
					label="Keep pop-ups until dismissed"
				/>
			</label>
			<label class="flex items-center justify-between gap-4">
				<span class="flex min-w-0 flex-col">
					<span class="text-sm font-medium">Time on screen</span>
					<span class="text-xs text-muted">
						{toastPrefs.sticky
							? 'Not used while pop-ups stay until dismissed.'
							: 'How long pop-ups stay. Errors stay at least 7 seconds.'}
					</span>
				</span>
				<select
					class="input w-32 shrink-0"
					bind:value={toastPrefs.seconds}
					disabled={toastPrefs.sticky}
					onchange={() => saveToastPrefs($state.snapshot(toastPrefs))}
				>
					{#each TOAST_SECONDS as s (s)}<option value={s}>{s} seconds</option>{/each}
				</select>
			</label>
		</div>
	</section>

	<section class="card p-5" id="standup">
		<label class="flex items-center justify-between gap-4">
			<span class="flex min-w-0 flex-col">
				<span class="font-semibold">{SETTINGS['standup.enabled'].label}</span>
				<span class="text-sm text-muted">{SETTINGS['standup.enabled'].description}</span>
			</span>
			<Switch
				bind:checked={standupEnabled}
				onchange={(v) => saveSetting('standup.enabled', v)}
				label={SETTINGS['standup.enabled'].label}
			/>
		</label>
		{#if standupEnabled}
			<div class="mt-4 space-y-3 border-t border-line pt-4">
				<label class="flex flex-wrap items-center justify-between gap-3">
					<span class="flex min-w-0 flex-col">
						<span class="text-sm font-medium">{SETTINGS['standup.detail'].label}</span>
						<span class="text-xs text-muted">{SETTINGS['standup.detail'].description}</span>
					</span>
					<select
						class="input w-36 shrink-0"
						bind:value={standupDetail}
						onchange={() => saveSetting('standup.detail', standupDetail)}
					>
						{#each SETTINGS['standup.detail'].options as o (o.value)}
							<option value={o.value}>{o.label}</option>
						{/each}
					</select>
				</label>
				<label class="flex flex-wrap items-center justify-between gap-3">
					<span class="flex min-w-0 flex-col">
						<span class="text-sm font-medium">Writer on this device</span>
						<span class="text-xs text-muted">
							Liquid AI runs in this browser (needs the Rewrite model below). Hosted sends the
							standup evidence to Claude through Workbench{data.hostedStandup
								? ''
								: ', which your account can’t use'}. Anything that fails its checks falls back to a
							plain template.
						</span>
					</span>
					<select
						class="input w-44 shrink-0"
						bind:value={standupDevice.provider}
						onchange={() => saveStandupDevicePrefs($state.snapshot(standupDevice))}
					>
						<option value="auto">Liquid, then hosted</option>
						<option value="liquid">Liquid only</option>
						<option value="hosted">Hosted only</option>
					</select>
				</label>
			</div>
		{/if}
	</section>

	<section class="card p-5" id="notes-rewrite">
		<label class="flex items-center justify-between gap-4">
			<span class="flex min-w-0 flex-col">
				<span class="font-semibold">Rewrite in notes</span>
				<span class="text-sm text-muted">
					Improve or clarify selected text, and title new Telescope recordings from their
					transcript. Runs in this browser, so your text stays on this device.
				</span>
			</span>
			<Switch
				bind:checked={rewritePrefs.enabled}
				disabled={rewriteAvailable === false}
				onchange={toggleRewrite}
				label="Rewrite in notes"
			/>
		</label>
		{#if rewriteAvailable === false}
			<p class="mt-2 text-xs text-muted">
				Not available here. It needs a browser with WebGPU, on HTTPS or localhost.
			</p>
		{/if}
		<div class="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
			<p class="text-xs text-muted">
				Downloads in the background when you open Corpus, unless this is off or you're on a metered
				connection. LFM2.5-1.2B-Instruct by Liquid AI, about 850 MB. Used under the
				<a
					class="underline"
					href="https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-ONNX/blob/main/LICENSE"
					target="_blank"
					rel="noreferrer">LFM Open License v1.0</a
				>.
			</p>
			{#if rewriteStored}
				<button class="btn-outline h-8 px-3 text-sm" onclick={removeModel}>
					Remove downloaded model
				</button>
			{/if}
		</div>
	</section>

	<section class="card p-5">
		<h2 class="font-semibold">Schedule categories</h2>
		<p class="text-sm text-muted">
			The “Mark Schedule” options when creating events in this workspace.
		</p>
		<ul class="mt-4 divide-y divide-line">
			{#each data.categories as c (c.id)}
				<li class="flex items-center gap-3 py-2.5">
					<input
						type="color"
						value={c.color}
						class="size-7 cursor-pointer rounded border-0 bg-transparent p-0"
						aria-label="Color"
						onchange={(e) => updateCategory(c.id, { color: e.currentTarget.value })}
					/>
					<span style:color={c.color}><Icon name={c.icon} /></span>
					<input
						class="input h-8 flex-1"
						value={c.name}
						onchange={(e) => updateCategory(c.id, { name: e.currentTarget.value })}
					/>
					<select
						class="input h-8 w-36 text-xs"
						value={c.icon}
						onchange={(e) => updateCategory(c.id, { icon: e.currentTarget.value })}
					>
						{#each Object.keys(ICONS) as i (i)}<option value={i}>{i}</option>{/each}
					</select>
					<button
						class="btn-icon size-8 hover:text-red-600"
						aria-label="Delete category"
						onclick={() => removeCategory(c.id)}><Trash2 class="size-4" /></button
					>
				</li>
			{/each}
		</ul>
		<form class="mt-3 flex items-center gap-2" onsubmit={addCategory}>
			<input
				type="color"
				bind:value={newCat.color}
				class="size-7 cursor-pointer rounded border-0 bg-transparent p-0"
				aria-label="New color"
			/>
			<input class="input h-9 flex-1" placeholder="New category" bind:value={newCat.name} />
			<select class="input h-9 w-36 text-xs" bind:value={newCat.icon}>
				{#each Object.keys(ICONS) as i (i)}<option value={i}>{i}</option>{/each}
			</select>
			<button class="btn-outline h-9"><Plus class="size-4" /> Add</button>
		</form>
	</section>
</div>
