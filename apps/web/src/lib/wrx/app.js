/* eslint-disable @typescript-eslint/ban-ts-comment, no-empty, no-control-regex, @typescript-eslint/no-unused-expressions -- verbatim WRX port */
// @ts-nocheck — ported from WRX public/app.js (plain JS, string-rendered UI).
// Mounted by routes/(app)/workbench into a `.wrx` element; styles in ./wrx.css.
import { Dictation } from '#lib/components/notes/dictation.js';
import { dismiss, toast as notify, toasts } from '#lib/stores/toast.svelte.js';
import { openSearch } from '#lib/stores/search.svelte.js';
import { commitModelReady, generateCommitMessage } from './commit-message.js';
import { acknowledge, inboxWatcher, needsYou as waitingReason } from './inbox.js';

// Drafts and pending images survive navigating away from the workbench during this session.
const drafts = new Map();
const attachments = new Map(); // chatId → [{ name, type, size, data (base64), url (data: preview, images only) }]
// The workbench as it was left: coming back renders it at once, then a fresh state replaces it.
let resume = null; // { state, workspaceId, chatId, tab, files }

export function mountWrx(root, { onSidebar } = {}) {
	root.innerHTML =
		'<div id="app"></div><dialog id="dialog"></dialog><dialog id="switcher" class="switcher" aria-label="Switch workspace" autofocus></dialog><dialog id="conversations" class="conversations-drawer" aria-label="Conversations" autofocus></dialog><dialog id="files-drawer" class="conversations-drawer files-drawer" aria-label="Files" autofocus></dialog>';
	let destroyed = false,
		events = null;
	const listeners = [];
	const on = (target, type, handler, capture) => {
		target.addEventListener(type, handler, capture);
		listeners.push(() => target.removeEventListener(type, handler, capture));
	};
	const $ = (s) => root.querySelector(s);
	const esc = (value) =>
		String(value ?? '').replace(
			/[&<>"']/g,
			(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
		);
	const icons = {
		clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
		grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
		branch:
			'<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 7v10m12-10c0 6-12 3-12 10"/>',
		chat: '<path d="M21 11a8 8 0 0 1-8 8H7l-5 3V11a9 9 0 0 1 19 0Z"/>',
		box: '<path d="m12 3 9 5v9l-9 5-9-5V8l9-5Zm0 9L3 8m9 4 9-4m-9 4v10M7 5l9 5"/>',
		check: '<path d="m5 12 4 4L19 6"/>',
		expand: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
		minimize: '<path d="M3 8h5V3m13 5h-5V3M8 21v-5H3m13 5v-5h5"/>',
		plus: '<path d="M12 5v14M5 12h14"/>',
		arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
		code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18"/>',
		terminal: '<path d="m4 5 6 6-6 6m9 1h7"/>',
		settings:
			'<circle cx="12" cy="12" r="3"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3"/>',
		search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
		chevron: '<path d="m9 6 6 6-6 6"/>',
		menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
		folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
		file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>',
		music:
			'<circle cx="7" cy="17" r="3"/><circle cx="18" cy="15" r="3"/><path d="M10 17V5l11-2v12"/>',
		film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m10 0h4M3 15h4m10 0h4"/>',
		refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',
		paperclip:
			'<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
		image:
			'<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5-5-9 9"/>',
		mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
		download: '<path d="M12 4v11m-5-5 5 5 5-5M4 20h16"/>',
		thumbsUp:
			'<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>',
		thumbsDown:
			'<path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/>',
		trash: '<path d="M4 7h16m-10 4v6m4-6v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>'
	};
	const icon = (name, cls = '') =>
		`<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.grid}</svg>`;
	let state,
		workspaceId = localStorage.getItem('wrx.workspace'),
		chatId = null,
		conversationFullscreen = false,
		filesFullscreen = false,
		tab = 'overview',
		diff = null,
		// Rows picked for a comment in the Changes diff: { anchor, start, end } as diff row indexes.
		changeComment = null,
		committing = false,
		loading = false;
	// The thread last open in each workspace, so the first state request already carries its
	// messages instead of a one-line preview that needs a second round trip.
	let lastChats = {};
	try {
		lastChats = JSON.parse(localStorage.getItem('wrx.chats') || '{}') || {};
	} catch {}
	function rememberChat(wid, id) {
		if (lastChats[wid] === id) return;
		lastChats = { ...lastChats, [wid]: id };
		try {
			localStorage.setItem('wrx.chats', JSON.stringify(lastChats));
		} catch {}
	}
	const current = () => state?.workspaces.find((w) => w.id === workspaceId);
	const project = () => state?.projects.find((p) => p.id === current()?.projectId);
	const env = () => state?.environments.find((e) => e.id === current()?.environmentId);
	const badge = (text, color = '') => `<span class="badge ${color}"><i></i>${esc(text)}</span>`;
	const needsYou = (c) => waitingReason(c, state.inboxSince);
	// Threads that newly need the human since the last state, for desktop notifications.
	const newlyWaiting = inboxWatcher();
	// Toast key -> the turn end and reason it shows, so a refresh doesn't re-add one the human dismissed
	// before the server's ack arrives.
	const inboxToasts = new Map();
	let seenPosted = null;
	// Ended reviews already marked seen from this page, so each is posted once.
	const reviewSeenPosted = new Set();
	// Automation notifications already shown on the desktop; null until the first load records them.
	let automationNotified = null;
	const btn = (label, action, symbol = 'plus', cls = '') =>
		`<button class="${cls}" data-action="${action}">${icon(symbol)}${label}</button>`;
	async function api(route, body) {
		const res = await fetch(`/api/wrx/${route}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		});
		const data = await res.json().catch(() => ({}));
		if (res.status === 401) {
			location.reload();
			throw new Error('Signed out');
		}
		if (!res.ok) throw new Error(data.error || data.message || 'Request failed');
		return data;
	}
	const toast = (message, tone = 'info') => notify(message, { tone });
	const selecting = () => {
		const sel = getSelection();
		return sel && !sel.isCollapsed && $('#transcript')?.contains(sel.anchorNode);
	};
	// The host sends only the open chat's latest messages (other chats come as a one-line preview).
	// "Show earlier" raises this chat's limit.
	const HISTORY_PAGE = 60;
	const historyLimits = new Map();
	let loadingChat = false;
	// Height the human dragged the message box to; 0 keeps the normal CSS size.
	let composerHeight = Number(localStorage.getItem('wrx.composerHeight')) || 0;
	let focusMessage = null;
	let scrolledMessage = null;
	async function refresh() {
		if (!chatId && workspaceId) chatId = lastChats[workspaceId] || null;
		state = await api(
			`state?chat=${encodeURIComponent(chatId || '')}&limit=${historyLimits.get(chatId) || HISTORY_PAGE}&message=${encodeURIComponent(focusMessage || '')}`
		);
		if (!current()) workspaceId = state.workspaces[0]?.id;
		// Desktop notifications for threads that newly need the human, unless they're looking at it.
		// The first load only records what's already waiting.
		for (const { chat: c, why } of newlyWaiting(state.chats, state.inboxSince)) {
			const watching = !document.hidden && tab === 'agents' && chatId === c.id;
			if (
				watching ||
				localStorage.getItem('wrx.notify') !== '1' ||
				typeof Notification === 'undefined' ||
				Notification.permission !== 'granted'
			)
				continue;
			const n = new Notification(`${c.title || 'Thread'}: ${why.toLowerCase()}`, {
				body: (c.messages.findLast((m) => m.role !== 'system')?.text || '').slice(0, 160),
				tag: c.id
			});
			n.onclick = () => {
				window.focus();
				n.close();
				// Workbench may have been left since; then load the thread's link instead.
				if (destroyed)
					return void (location.href = `/workbench?workspace=${encodeURIComponent(c.workspaceId)}&chat=${encodeURIComponent(c.id)}`);
				rememberChat(c.workspaceId, c.id);
				if (c.workspaceId !== workspaceId) chooseWorkspace(c.workspaceId);
				else stopDictation();
				chatId = c.id;
				tab = 'agents';
				render();
			};
		}
		if (selecting()) {
			deferred = true;
			return;
		}
		deferred = false;
		render();
	}
	// Drag the strip on the message box's top edge to make it taller; double-click it to go back.
	on(root, 'pointerdown', (event) => {
		const handle = event.target.closest?.('[data-composer-resize]');
		const box = $('#message');
		if (!handle || !box || event.button !== 0) return;
		event.preventDefault();
		const startY = event.clientY,
			startH = box.offsetHeight;
		handle.setPointerCapture(event.pointerId);
		handle.classList.add('dragging');
		const move = (e) => {
			composerHeight = Math.round(
				Math.min(Math.max(startH + startY - e.clientY, 64), innerHeight * 0.7)
			);
			box.style.height = `${composerHeight}px`;
			box.style.maxHeight = 'none';
		};
		const end = () => {
			handle.removeEventListener('pointermove', move);
			handle.classList.remove('dragging');
			if (composerHeight) localStorage.setItem('wrx.composerHeight', String(composerHeight));
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', end, { once: true });
		handle.addEventListener('pointercancel', end, { once: true });
	});
	on(root, 'dblclick', (event) => {
		if (!event.target.closest?.('[data-composer-resize]')) return;
		composerHeight = 0;
		localStorage.removeItem('wrx.composerHeight');
		$('#message')?.removeAttribute('style');
	});
	on(document, 'selectionchange', () => {
		if (deferred && !selecting()) {
			deferred = false;
			render();
		}
	});
	// Project → workspace rows for the mobile "Switch workspace" sheet.
	function projectTree(projects, w, sheet = false) {
		return projects
			.map(
				(p) =>
					`<div class="project-label">${icon('code')}<span>${esc(p.name)}</span>${sheet ? '' : `<button class="row-delete" data-delete-project="${p.id}" title="Remove project" aria-label="Remove project ${esc(p.name)}">${icon('trash')}</button>`}</div>${state.workspaces
						.filter((x) => x.projectId === p.id)
						.map((x) => {
							const chats = state.chats.filter((c) => c.workspaceId === x.id);
							const live = chats.some((c) => c.status === 'running');
							const selected = w?.id === x.id;
							const running =
								chats.reduce(
									(n, c) => n + c.members.filter((m) => m.status === 'running').length,
									0
								) || chats.filter((c) => c.status === 'running').length;
							const status = !live
								? ''
								: sheet
									? `<small class="running"><i class="live-dot"></i>${running} running</small>`
									: '<i class="live-dot"></i>';
							return `<button class="workspace-link ${selected ? 'selected' : ''}" data-workspace="${x.id}"${sheet && selected ? ' aria-current="true"' : ''}>${icon('branch')}<span>${esc(x.name)}</span>${status}${sheet && selected ? icon('check') : ''}</button>`;
						})
						.join('')}`
			)
			.join('');
	}
	// The desktop projects sidebar is a Svelte component (WorkbenchSidebar) mounted into
	// #wrx-sidebar; render() hands it this snapshot.
	function sidebarData() {
		const live = new Set(
			state.chats.filter((c) => c.status === 'running').map((c) => c.workspaceId)
		);
		return {
			projects: state.projects.map((p) => ({ id: p.id, name: p.name })),
			workspaces: state.workspaces.map((x) => ({
				id: x.id,
				name: x.name,
				projectId: x.projectId,
				live: live.has(x.id),
				waiting: state.chats.some((c) => c.workspaceId === x.id && needsYou(c))
			})),
			environments: state.environments.length,
			workspaceId: current()?.id ?? null
		};
	}
	function switcherHtml() {
		const tree = projectTree(state.projects, current(), true);
		return `<div class="switcher-body"><div class="modal-title"><h2>Switch workspace</h2></div><nav class="switcher-tree" aria-label="Projects">${
			tree ||
			`<div class="switcher-empty"><p>Add your first project</p><button class="primary" data-action="project">${icon('plus')}Add project</button></div>`
		}</nav><div class="sidebar-bottom">${tree ? `<button data-action="project">${icon('plus')}Add project</button>` : ''}<button data-action="search">${icon('search')}Search</button><button data-action="environments">${icon('box')}Environments<span>${state.environments.length}</span></button><button data-action="computers">${icon('terminal')}Computers</button><button data-action="settings">${icon('settings')}Settings</button></div></div>`;
	}
	function chooseWorkspace(id) {
		stopDictation();
		workspaceId = id;
		chatId = lastChats[id] || null;
		diff = null;
		tab = 'overview';
		localStorage.setItem('wrx.workspace', id);
		render();
		// Fetch that thread now, so opening Agent chats shows it without a loading placeholder.
		if (chatId) void refresh().catch(() => {});
	}
	// Patches the live DOM toward freshly rendered markup instead of replacing it, so scroll position
	// (and in-flight scroll momentum), focus, text selection, images and open <details> survive the
	// frequent refreshes that stream in while agents work.
	function patch(target, html) {
		const next = document.createElement(target.tagName);
		next.innerHTML = html;
		patchChildren(target, next);
	}
	function patchChildren(from, to) {
		const current = [...from.childNodes],
			incoming = [...to.childNodes];
		incoming.forEach((node, i) => {
			const el = current[i];
			if (!el) from.appendChild(node);
			else if (
				el.nodeType !== node.nodeType ||
				el.nodeName !== node.nodeName ||
				(el.nodeType === 1 && el.id !== node.id)
			)
				from.replaceChild(node, el);
			else if (el.nodeType === 1) patchElement(el, node);
			else if (el.nodeValue !== node.nodeValue) el.nodeValue = node.nodeValue;
		});
		for (let i = current.length - 1; i >= incoming.length; i--) current[i].remove();
	}
	function patchElement(el, next) {
		for (const { name } of [...el.attributes])
			if (!next.hasAttribute(name) && name !== 'style') el.removeAttribute(name); // style holds live values such as the mic level
		for (const { name, value } of [...next.attributes])
			if (el.getAttribute(name) !== value) el.setAttribute(name, value);
		// A textarea's live value is managed separately; a data-keep element holds DOM built outside render().
		if (el.nodeName !== 'TEXTAREA' && !el.hasAttribute('data-keep')) patchChildren(el, next);
	}
	function render() {
		if (destroyed) return;
		if ($('#switcher').open) patch($('#switcher'), switcherHtml());
		if ($('#conversations').open) patch($('#conversations'), conversationsHtml());
		if ($('#files-drawer').open) {
			if (tab === 'files' && current())
				patch($('#files-drawer'), fileTreeHtml('file-query-drawer'));
			else $('#files-drawer').close();
		}
		const w = current(),
			p = project();
		const chats = state.chats.filter((c) => c.workspaceId === w?.id);
		if (w && chatId && chats.some((c) => c.id === chatId)) rememberChat(w.id, chatId);
		if (tab !== 'agents' || !chats.length) conversationFullscreen = false;
		root.classList.toggle('conversation-fullscreen', conversationFullscreen);
		if (tab !== 'files' || !w) filesFullscreen = false;
		if (tab !== 'reviews') reviewFullscreen = null;
		root.classList.toggle('files-fullscreen', filesFullscreen);
		const old = $('#transcript');
		const stick = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 24;
		const scrolledRunLogs = new Set();
		for (const log of $('#app').querySelectorAll('.run-output .runtime-log'))
			if (log.scrollHeight - log.scrollTop - log.clientHeight >= 24) scrolledRunLogs.add(log.id);
		patch(
			$('#app'),
			`<aside id="wrx-sidebar" class="sidebar" data-keep></aside><section class="wrx-main">${
				!w
					? welcome()
					: `<section class="workspace-header"><div><div class="eyebrow">PROJECT WORKSPACE</div><h1><span class="workspace-name">${esc(w.name)}</span><button class="workspace-switch" data-action="switcher" aria-haspopup="dialog" aria-label="${esc(w.name)}, switch workspace"><span>${esc(w.name)}</span>${icon('chevron')}</button><span class="workspace-tag">${icon('branch')}${esc(w.branch)}</span></h1><p>${esc(p.path)}</p></div><div class="actions">${btn('Memory', 'memory', 'box')}${w.path === p.path ? '' : btn('Delete workspace', 'workspace-delete', 'trash')}${p.folder ? '' : btn('New workspace', 'workspace', 'branch')}${btn('New agent', 'chat', 'plus', 'primary')}</div></section>${setupBanner(w)}<div class="tabs">${shownTabs(
							p
						)
							.map(
								([id, ico, label]) =>
									`<button class="${tab === id ? 'active' : ''}" data-tab="${id}">${icon(ico)}${label}${id === 'agents' && chats.length ? `<span class="count">${chats.length}</span>` : ''}</button>`
							)
							.join(
								''
							)}</div><div class="content">${tab === 'overview' ? overview(chats) : tab === 'agents' ? agentView(chats) : tab === 'changes' ? changes() : tab === 'files' ? filesView() : tab === 'tasks' ? tasksView() : tab === 'automations' ? automationsView() : tab === 'reviews' ? reviewsView() : tab === 'run' ? runView() : runtimeView()}</div>`
			}<footer><span><i class="live-dot"></i> Corpus / developer workbench</span><span>${esc(state.machine?.name || 'LOCAL FIRST')} <span class="footer-divider">/</span> v0.1.0</span></footer></section>`
		);
		onSidebar?.($('#wrx-sidebar'), sidebarData());
		// The open thread counts as seen while it's on screen.
		const open = tab === 'agents' && chats.find((c) => c.id === chatId);
		if (
			open &&
			!document.hidden &&
			needsYou(open) &&
			seenPosted !== `${open.id}:${open.updatedAt}`
		) {
			seenPosted = `${open.id}:${open.updatedAt}`;
			// Acknowledge the turn end on screen, not "now", so a turn that ends meanwhile stays listed.
			void api('seen', { seen: [{ id: open.id, at: open.updatedAt }] }).catch(
				() => (seenPosted = null)
			);
		}
		// "Needs you": a sticky toast in the global stack per waiting thread, except the one on screen.
		// Clicking opens the thread; dismissing it (or Clear all) marks that turn end seen. They stay up
		// while the human is elsewhere in Corpus, but new ones only arrive while Workbench is open.
		const waiting = new Map();
		for (const c of state.chats) {
			const why = c !== open && needsYou(c);
			if (why) waiting.set(`wrx-inbox:${c.id}`, [c, why]);
		}
		for (const t of [...toasts])
			if (t.key?.startsWith('wrx-inbox:') && !waiting.has(t.key)) {
				dismiss(t.id);
				inboxToasts.delete(t.key);
			}
		for (const [key, [c, why]] of waiting) {
			if (inboxToasts.get(key) === `${c.updatedAt}:${why}`) continue;
			inboxToasts.set(key, `${c.updatedAt}:${why}`);
			const w = state.workspaces.find((x) => x.id === c.workspaceId);
			const p = state.projects.find((x) => x.id === w?.projectId);
			notify(`${c.title || 'Thread'}: ${why.toLowerCase()}`, {
				key,
				sticky: true,
				tone: why === 'Failed' ? 'error' : why === 'Finished' ? 'success' : 'info',
				body: [p?.name, w && w.path !== p?.path ? w.name : null].filter(Boolean).join(' / '),
				// A link rather than a handler, so it still works after leaving Workbench.
				href: `/workbench?workspace=${encodeURIComponent(c.workspaceId)}&chat=${encodeURIComponent(c.id)}`,
				// Not acknowledged: say so, and the next render brings the toast back.
				ondismiss: async () => {
					const error = await acknowledge(c, key, inboxToasts, (body) => api('seen', body));
					if (!error) return;
					toast(`Couldn't dismiss "${c.title || 'Thread'}": ${error.message}`, 'error');
					if (!destroyed) render();
				}
			});
		}
		// New review requests and external reviews that ended: a sticky toast each from any tab, gone
		// once dismissed or once the PR's card is open in Reviews.
		const reviewInbox = state.reviewInbox || [];
		const viewed = reviewInbox.filter((r) => tab === 'reviews' && reviewOpen.has(r.itemId));
		const unposted = viewed.filter((r) => !reviewSeenPosted.has(r.id)).map((r) => r.id);
		if (unposted.length) {
			for (const id of unposted) reviewSeenPosted.add(id);
			void api('review-seen', { ids: unposted }).catch(() => {
				for (const id of unposted) reviewSeenPosted.delete(id);
			});
		}
		const reviewsWaiting = new Map(
			reviewInbox.filter((r) => !viewed.includes(r)).map((r) => [`wrx-review:${r.id}`, r])
		);
		for (const t of [...toasts])
			if (t.key?.startsWith('wrx-review:') && !reviewsWaiting.has(t.key)) {
				dismiss(t.id);
				inboxToasts.delete(t.key);
			}
		for (const [key, r] of reviewsWaiting) {
			if (inboxToasts.get(key) === r.at) continue;
			inboxToasts.set(key, r.at);
			const requested = r.status === 'requested';
			notify(
				`Review ${requested ? 'requested' : r.status === 'failed' ? 'failed' : 'done'}: ${r.title || r.pr}`,
				{
					key,
					sticky: true,
					tone: ['failed', 'partial', 'interrupted'].includes(r.status)
						? 'error'
						: r.status === 'clean'
							? 'success'
							: 'info',
					body: requested
						? [r.pr, r.author && `by ${r.author}`].filter(Boolean).join(' · ')
						: `${r.pr} · ${r.status === 'findings' ? plural(r.findings, 'finding') : REVIEW_STATES[r.status]?.[0] || r.status}`,
					href: `/workbench?tab=reviews&review=${encodeURIComponent(r.itemId)}`,
					ondismiss: async () => {
						try {
							await api('review-seen', { ids: [r.id] });
						} catch (e) {
							inboxToasts.delete(key);
							toast(`Couldn't dismiss the review of ${r.pr}: ${e.message}`, 'error');
							if (!destroyed) render();
						}
					}
				}
			);
		}
		// Automations' notifications and failures: a sticky toast each until dismissed, and a desktop
		// notification when one arrives, since the automation was set up to tell the human.
		const automationInbox = state.automationInbox || [];
		const automationsWaiting = new Map(automationInbox.map((n) => [`wrx-automation:${n.id}`, n]));
		for (const t of [...toasts])
			if (t.key?.startsWith('wrx-automation:') && !automationsWaiting.has(t.key)) {
				dismiss(t.id);
				inboxToasts.delete(t.key);
			}
		for (const [key, n] of automationsWaiting) {
			if (inboxToasts.has(key)) continue;
			inboxToasts.set(key, n.at);
			const href = `/workbench?${new URLSearchParams({ workspace: n.workspaceId, tab: 'automations', automation: n.automationId })}`;
			notify(n.title, {
				key,
				sticky: true,
				tone: n.tone === 'error' ? 'error' : 'info',
				body: n.body,
				href,
				ondismiss: async () => {
					try {
						await api('automation-seen', { ids: [n.id] });
					} catch (e) {
						inboxToasts.delete(key);
						toast(`Couldn't dismiss "${n.title}": ${e.message}`, 'error');
						if (!destroyed) render();
					}
				}
			});
			if (
				automationNotified &&
				!automationNotified.has(n.id) &&
				typeof Notification !== 'undefined' &&
				Notification.permission === 'granted'
			) {
				const d = new Notification(n.title, { body: n.body.slice(0, 160), tag: n.id });
				d.onclick = () => {
					window.focus();
					d.close();
					if (destroyed) location.href = href;
					else applyLink(new URLSearchParams(href.split('?')[1]));
				};
			}
		}
		automationNotified = new Set(automationInbox.map((n) => n.id));
		const box = $('#message');
		if (box && box.value !== (drafts.get(chatId) || '')) box.value = drafts.get(chatId) || '';
		// Follow new output only when already at the bottom; otherwise leave the reader where they are.
		const t = $('#transcript');
		if (t) {
			const focused =
				focusMessage &&
				[...t.querySelectorAll('[data-message-id]')].find(
					(el) => el.dataset.messageId === focusMessage
				);
			if (focused && scrolledMessage !== focusMessage) {
				focused.scrollIntoView({ block: 'center' });
				focused.animate([{ backgroundColor: '#fef3c7' }, { backgroundColor: 'transparent' }], {
					duration: 1800
				});
				scrolledMessage = focusMessage;
			} else if (!focused && (stick || renderedChat !== chatId)) t.scrollTop = t.scrollHeight;
			renderedChat = chatId;
			$('.jump')?.classList.toggle('hidden', t.scrollHeight - t.scrollTop - t.clientHeight < 80);
		} else renderedChat = null;
		for (const log of $('#app').querySelectorAll('.run-output .runtime-log'))
			if (!scrolledRunLogs.has(log.id)) log.scrollTop = log.scrollHeight;
		// Another workspace's terminal isn't shown; its shell keeps running on the server.
		if (terminal.workspace && terminal.workspace !== workspaceId && terminal.workspace !== SETUP)
			disposeTerminal();
		mountTerminal();
		mountEditor();
		// On narrow screens the tab strip scrolls sideways; bring the active tab into view only when the
		// tab (or workspace) changes, so live refreshes never yank the strip around. Only scrollLeft is
		// touched, so the page itself never scrolls.
		const tabKey = w ? `${w.id}:${tab}` : null;
		if (tabKey !== renderedTab) {
			renderedTab = tabKey;
			const strip = $('#app .tabs'),
				active = strip?.querySelector('.active');
			if (strip && active && strip.scrollWidth > strip.clientWidth) {
				const left = active.offsetLeft - strip.offsetLeft,
					right = left + active.offsetWidth;
				if (left < strip.scrollLeft) strip.scrollLeft = left - 18;
				else if (right > strip.scrollLeft + strip.clientWidth)
					strip.scrollLeft = right - strip.clientWidth + 32;
			}
		}
	}
	const TABS = [
		['overview', 'grid', 'Overview'],
		['agents', 'chat', 'Agent chats'],
		['changes', 'code', 'Changes'],
		['files', 'folder', 'Files'],
		['tasks', 'check', 'Tasks'],
		['automations', 'clock', 'Automations'],
		['reviews', 'branch', 'External reviews'],
		['run', 'terminal', 'Run'],
		['runtime', 'box', 'Environment']
	];
	// A project that's a plain folder, not a Git repository, has no branches, changes or reviews.
	const FOLDER_TABS = new Set(['overview', 'agents', 'files', 'automations', 'run']);
	function shownTabs(p) {
		const shown = p?.folder ? TABS.filter(([id]) => FOLDER_TABS.has(id)) : TABS;
		// A link, a saved tab or an overview button can name a tab this project doesn't show.
		if (!shown.some(([id]) => id === tab)) tab = 'overview';
		return shown;
	}
	function welcome() {
		// The first time, with no agent ready, open setup straight away instead of waiting for a click.
		if (state.agents && !anyAgentReady() && !localStorage.getItem('wrx.agentSetupShown')) {
			localStorage.setItem('wrx.agentSetupShown', '1');
			queueMicrotask(() => !$('#dialog').open && showAgentSetup());
		}
		return `<div class="welcome"><span class="hero-icon">${icon('branch')}</span><div class="eyebrow">A PLACE TO GET WORK DONE</div><h1>Your next branch.<br>Your next breakthrough.</h1><p>Bring your repository. Give every task its own workspace,<br>the right agent, and an environment that fits.</p>${anyAgentReady() ? btn('Open a local folder', 'project', 'plus', 'primary large') : `<div class="welcome-setup">${btn('1. Set up an AI agent', 'agents', 'chat', 'primary large')}${btn('2. Open a local folder', 'project', 'plus', 'large')}</div>`}<div class="welcome-features"><div>${icon('branch')}<b>Room to experiment</b><span>Real Git worktrees. Separate branches.</span></div><div>${icon('chat')}<b>Think, build, review</b><span>Claude and Codex, with context.</span></div><div>${icon('box')}<b>Dependencies, contained</b><span>Shared runtimes or dedicated VMs.</span></div></div><small>No projects yet. Start with any folder or Git repository.</small></div>`;
	}
	function overview(chats) {
		const w = current(),
			e = env(),
			tasks = state.tasks.filter((t) => t.workspaceId === w.id);
		const active = chats.filter((c) => c.status === 'running').length;
		const folder = project()?.folder;
		return `<div class="overview-top"><div><h2>A little focus goes a long way.</h2><p>Your code, conversations, and services. One workspace.</p></div><span class="mono muted">${esc(new Date(w.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))}</span></div><div class="stats${folder ? ' stats-two' : ''}"><div>${icon('chat')}<span>Agent conversations</span><strong>${chats.length}<small>${active ? `${active} running` : 'Ready when you are'}</small></strong></div><div>${icon('branch')}<span>Working branch</span><strong class="branch-name">${esc(w.branch)}<small>${folder ? 'This folder' : 'Independent Git checkout'}</small></strong></div>${folder ? '' : `<div>${icon('box')}<span>Dependency environment</span><strong>${e ? esc(e.scope === 'shared' ? 'Shared VM' : 'Isolated VM') : 'Not attached'}<small>${e ? esc(e.name) : 'Choose the right amount of isolation'}</small></strong></div>`}</div><div class="${folder ? 'one-column' : 'two-columns'}"><section class="panel"><div class="panel-heading"><h3>${icon('chat')}Agent conversations</h3><button class="text-button" data-action="chat">New chat ${icon('plus')}</button></div>${
			chats.length
				? `<div class="chat-rows">${chats
						.slice()
						.reverse()
						.map(
							(c) =>
								`<button class="chat-row" data-chat="${c.id}"><span class="avatar-stack">${c.members.slice(0, 3).map(avatar).join('')}</span><div><b>${esc(c.title)}</b><small>${c.members.map((m) => `@${esc(m.handle)}`).join(' ')}</small></div>${badge(c.status, c.status === 'running' ? 'green' : '')}${icon('chevron')}</button>`
						)
						.join('')}</div>`
				: `<div class="empty compact">${icon('chat')}<h3>A second pair of eyes.</h3><p>Spin up a team of agents — lead, designer, engineer,<br>marketing — and let them work it out together.</p>${btn('Start a conversation', 'chat')}</div>`
		}</section>${folder ? '</div>' : environmentPanel(e)}${folder ? '' : taskPanel(tasks)}<div class="workspace-location">${icon('terminal')}<span>${esc(w.path)}</span><button class="text-button" data-action="copy-path">Copy path</button></div>`;
	}
	function environmentPanel(e) {
		return `<section class="panel"><div class="panel-heading"><h3>${icon('box')}Workspace environment</h3>${badge(e?.status || 'Unconfigured', e?.status === 'running' ? 'green' : '')}</div><div class="environment-summary"><div class="environment-art">${icon('box')}<span>${e ? e.scope.toUpperCase() : 'YOUR RUNTIME'}</span></div><h3>${e ? esc(e.name) : 'Keep dependencies in their place.'}</h3><p>${e ? `${e.cpus} CPUs · ${e.memory} GB memory · ${e.disk} GB disk` : 'Reuse a shared VM for speed, or give this<br>workspace a dedicated VM for isolation.'}</p>${btn(e ? 'Manage environment' : 'Attach an environment', e ? 'runtime-view' : 'environment', 'arrow')}</div></section></div>`;
	}
	function taskPanel(tasks) {
		return `<section class="panel next-panel"><div><span class="eyebrow">MAKE PROGRESS</span><h3>${tasks.length ? `${tasks.filter((t) => t.status === 'done').length} of ${tasks.length} tasks complete` : 'Big ideas, manageable steps.'}</h3><p>Keep a lightweight task list alongside the work.</p></div>${btn('Open task list', 'tasks', 'arrow')}</section>`;
	}
	const PRESETS = [
		{
			key: 'lead',
			name: 'Lead',
			mode: 'assess',
			role: "You lead this thread. Turn the human's goal into a plan, delegate pieces to the right teammate by @mention, resolve disagreements, and summarize decisions and next steps for @you."
		},
		{
			key: 'engineer',
			name: 'Engineer',
			mode: 'implement',
			role: 'You own technical design and implementation. Inspect the codebase, propose the simplest sound approach, build it, and validate it.'
		},
		{
			key: 'designer',
			name: 'Designer',
			mode: 'assess',
			role: 'You own product, UX and visual design: user flows, layout, interaction states, copy hierarchy and accessibility. Give concrete, buildable recommendations.'
		},
		{
			key: 'marketing',
			name: 'Marketing',
			mode: 'assess',
			role: 'You own positioning, audience, messaging and launch. Tie features to user value and suggest channels, hooks and measurable goals.'
		},
		{
			key: 'comms',
			name: 'Comms',
			mode: 'assess',
			role: 'You turn decisions into clear writing: announcements, release notes, docs, emails and summaries. Match tone to the audience; be brief and precise.'
		},
		{
			key: 'reviewer',
			name: 'Reviewer',
			mode: 'review',
			role: 'You are the critical reviewer. Find bugs, risks, gaps, unclear requirements and weak arguments. Be specific and prioritize.'
		},
		{
			key: 'researcher',
			name: 'Researcher',
			mode: 'assess',
			role: 'You investigate questions in depth: read the code, compare options and report evidence-backed findings with file references.'
		},
		{ key: 'custom', name: '', mode: 'assess', role: '' }
	];
	const MODE_LABELS = { assess: 'Assess', implement: 'Implement', review: 'Review' };
	const SLASH = [
		['/add', 'Add an agent to this thread', '[role]'],
		['/new', 'Start a new thread'],
		['/stop', 'Stop running agents and clear the queue'],
		['/filter', "Show only this thread's messages that match, or close the filter", '[text|off]'],
		['/lead', 'Make an agent the thread lead', '@agent'],
		['/auto', 'Toggle auto handoffs (no pause after many agent turns)', '[on|off]'],
		[
			'/memory',
			"Toggle project memory for this thread's agents, or show whether it's on",
			'[on|off|status]'
		],
		['/mcp', "Choose which of the lead's account MCP servers it can use"],
		['/event', 'Have an agent add or change a calendar event', '<what and when>'],
		['/note', 'Have an agent write a note', '<what about>'],
		['/task', 'Have an agent find or create a task, or change its state', '<task>'],
		['/spawn', 'Have an agent start a thread in another project', '<project and work>']
	];
	const openKeys = new Set();
	// Chat id -> { text, changed }: the thread's open message filter, from its header icon or /filter.
	const threadFilters = new Map();
	let menu = null,
		mentionColors = {},
		renderedChat = null,
		renderedTab = null,
		deferred = false;
	const member = (chat, memberId) => chat?.members.find((m) => m.id === memberId);
	const avatar = (m) =>
		`<span class="avatar-chip c${m.color ?? 0}">${esc((m.name || '?')[0].toUpperCase())}</span>`;
	const time = (at) =>
		esc(new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
	const money = (usd) => (usd >= 0.01 ? `$${usd.toFixed(2)}` : usd ? `$${usd.toFixed(4)}` : '');
	const seconds = (ms) =>
		ms >= 60000
			? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`
			: `${(ms / 1000).toFixed(1)}s`;
	// A path an agent mentions, as a workspace-relative file plus optional line, or null when it
	// doesn't look like a file in this workspace. `loose` (inline code) also accepts bare names
	// like `package.json`, but only with a familiar extension so `state.chats` stays plain code.
	const FILE_EXT =
		/\.(?:[cm]?[jt]sx?|svelte|vue|astro|json5?|jsonc|md|mdx|markdown|css|scss|sass|less|html?|ya?ml|toml|ini|env|lock|sh|bash|zsh|fish|ps1|py|pyi|ipynb|rb|go|mod|sum|rs|java|kts?|gradle|swift|m|mm|c|h|cc|cpp|hpp|cs|fs|php|lua|ex|exs|erl|dart|scala|clj|sql|prisma|graphql|gql|proto|xml|plist|txt|csv|tsv|log|svg|png|jpe?g|gif|webp|ico|pdf|tf|hcl|nix|dockerfile|example|sample|conf|config|cfg|properties|gitignore|npmrc|nvmrc|editorconfig)$/i;
	const FILE_NAMES =
		/^(?:Makefile|Dockerfile|Containerfile|Procfile|Gemfile|Rakefile|Brewfile|Justfile|LICENSE|README|CHANGELOG|CODEOWNERS)$/;
	function fileRef(raw, loose) {
		let s = String(raw ?? '').trim();
		if (!s || /\s/.test(s) || s.startsWith('~')) return null;
		if (/^[a-z][\w+.-]*:\/\//i.test(s)) {
			if (!s.startsWith('file://')) return null;
			s = s.slice(7);
		}
		let line = null;
		const m = s.match(/(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?(?:-\d+)?)$/);
		if (m) {
			line = Number(m[1] || m[2]) || null;
			s = s.slice(0, m.index);
		}
		if (s.startsWith('/')) {
			const root = (current()?.path || '').replace(/\/+$/, '');
			if (!root || !s.startsWith(`${root}/`)) return null;
			s = s.slice(root.length + 1);
		}
		s = s.replace(/^(?:\.\/)+/, '');
		if (!/^[\w.@+/-]+$/.test(s)) return null;
		const parts = s.split('/');
		if (parts.some((p) => !p || p === '.' || p === '..')) return null;
		const name = parts[parts.length - 1];
		if (!FILE_EXT.test(name) && !FILE_NAMES.test(name)) return null;
		if (parts.length < 2 && !loose) return null;
		return { path: s, line };
	}
	// `@` is entity-encoded so md()'s @mention pass can't rewrite inside the attributes.
	const fileLink = (ref, label) => {
		const attr = esc(ref.path).replace(/@/g, '&#64;');
		return `<button type="button" class="file-link" data-file-link="${attr}"${ref.line ? ` data-line="${ref.line}"` : ''} title="Open ${attr}${ref.line ? `:${ref.line}` : ''} in Files">${label}</button>`;
	};
	const unesc = (s) =>
		s.replace(
			/&(amp|lt|gt|quot|#39);/g,
			(_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]
		);
	// Safe Markdown subset: everything is escaped first; only known constructs become markup.
	// With `fileLinks`, file paths (inline code, relative Markdown links, bare paths) become
	// buttons that open the file in the Files tab.
	function md(src, fileLinks = false) {
		const blocks = [];
		const text = String(src ?? '').replace(
			/```([\w+-]*)[^\n]*\n?([\s\S]*?)(?:```|$)/g,
			(_, lang, code) => {
				blocks.push(
					`<pre class="md-code">${lang ? `<span class="md-lang">${esc(lang)}</span>` : ''}<code>${esc(code.replace(/\n$/, ''))}</code></pre>`
				);
				return `\n\u0000${blocks.length - 1}\u0000\n`;
			}
		);
		const inline = (t) => {
			const codes = [];
			t = t.replace(/`([^`\n]+)`/g, (_, c) => {
				const ref = fileLinks && fileRef(c, true);
				codes.push(ref ? fileLink(ref, `<code>${esc(c)}</code>`) : `<code>${esc(c)}</code>`);
				return `\u0001${codes.length - 1}\u0001`;
			});
			let html = esc(t).replace(
				/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
				'<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
			);
			if (fileLinks)
				html = html
					.replace(/\[([^\]]+)\]\(([^\s)]+)\)/g, (all, label, target) => {
						const ref = fileRef(unesc(target), true);
						return ref ? fileLink(ref, label) : all;
					})
					.replace(
						/(^|[\s(*])((?:\.\/|\/)?[\w.@+-]+(?:\/[\w.@+-]*[\w+-])+(?::\d+(?::\d+)?|#L\d+)?)(?=$|[\s),;!?*]|[.:](?:\s|$))/g,
						(all, pre, p) => {
							const ref = fileRef(unesc(p));
							return ref ? `${pre}${fileLink(ref, p)}` : all;
						}
					);
			return html
				.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
				.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
				.replace(
					/(^|[^\w@/.`])@([a-z0-9][\w-]*)/gi,
					(_, pre, h) =>
						`${pre}<span class="mention ${mentionColors[h.toLowerCase()] || ''}">@${h}</span>`
				)
				.replace(/\u0001(\d+)\u0001/g, (_, i) => codes[i]);
		};
		const lines = text.split('\n');
		const out = [];
		let i = 0;
		const bullet = /^\s*[-*+]\s+/,
			numbered = /^\s*\d+[.)]\s+/,
			starts = (l) =>
				/^#{1,6}\s/.test(l) ||
				bullet.test(l) ||
				numbered.test(l) ||
				/^>/.test(l) ||
				/^\u0000\d+\u0000$/.test(l.trim()) ||
				/^\s*\|/.test(l);
		while (i < lines.length) {
			const line = lines[i];
			let m;
			if (!line.trim()) {
				i++;
				continue;
			}
			if ((m = line.trim().match(/^\u0000(\d+)\u0000$/))) {
				out.push(blocks[m[1]]);
				i++;
				continue;
			}
			if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
				const n = Math.min(m[1].length + 2, 6);
				out.push(`<h${n}>${inline(m[2])}</h${n}>`);
				i++;
				continue;
			}
			if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
				out.push('<hr>');
				i++;
				continue;
			}
			if (bullet.test(line) || numbered.test(line)) {
				const pattern = bullet.test(line) ? bullet : numbered;
				const items = [];
				while (
					i < lines.length &&
					(pattern.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))
				) {
					if (pattern.test(lines[i])) items.push(lines[i].replace(pattern, ''));
					else items[items.length - 1] += ` ${lines[i].trim()}`;
					i++;
				}
				const tag = pattern === bullet ? 'ul' : 'ol';
				out.push(
					`<${tag}>${items
						.map((x) => {
							const box = x.match(/^\[( |x)\]\s*/i);
							return `<li${box ? ` class="task ${box[1] === ' ' ? '' : 'checked'}"` : ''}>${inline(box ? x.slice(box[0].length) : x)}</li>`;
						})
						.join('')}</${tag}>`
				);
				continue;
			}
			if (/^>/.test(line)) {
				const q = [];
				while (i < lines.length && /^>/.test(lines[i])) q.push(lines[i++].replace(/^>\s?/, ''));
				out.push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`);
				continue;
			}
			if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
				const cells = (l) =>
					l
						.trim()
						.replace(/^\||\|$/g, '')
						.split('|')
						.map((c) => inline(c.trim()));
				const head = cells(line);
				i += 2;
				const rows = [];
				while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
				out.push(
					`<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
				);
				continue;
			}
			const para = [];
			while (i < lines.length && lines[i].trim() && (!para.length || !starts(lines[i])))
				para.push(lines[i++]);
			out.push(`<p>${para.map(inline).join('<br>')}</p>`);
		}
		return `<div class="md">${out.join('')}</div>`;
	}
	function toolView(msg, block, index) {
		const key = `${msg.id}:${index}`;
		const diff =
			block.detail &&
			/^[-+]/.test(block.detail) &&
			['Edit', 'MultiEdit', 'Write'].includes(block.name);
		return `<details class="tool ${esc(block.status)}" data-open="${key}" ${openKeys.has(key) ? 'open' : ''}><summary><i class="tool-state"></i><b>${esc(block.name)}</b><span>${esc(block.summary)}</span></summary>${
			block.detail
				? `<pre class="tool-detail">${
						diff
							? block.detail
									.split('\n')
									.map(
										(l) =>
											`<span class="${l[0] === '+' ? 'added' : l[0] === '-' ? 'removed' : ''}">${esc(l)}</span>`
									)
									.join('\n')
							: esc(block.detail)
					}</pre>`
				: ''
		}${block.result ? `<pre class="tool-result">${esc(block.result)}</pre>` : ''}${!block.detail && !block.result ? `<p class="tool-empty">${block.status === 'running' ? 'Running…' : 'No output.'}</p>` : ''}</details>`;
	}
	const imagesView = (chat, m) =>
		(m.images?.length
			? `<div class="message-images ${m.role === 'agent' ? 'generated' : ''}">${m.images.map((i) => `<a href="/api/wrx/uploads/${esc(chat.id)}/${esc(i.file)}" target="_blank" rel="noopener noreferrer" title="${esc(i.name)}"><img src="/api/wrx/uploads/${esc(chat.id)}/${esc(i.file)}" alt="${esc(i.name)}" loading="lazy"></a>`).join('')}</div>`
			: '') +
		(m.files?.length
			? `<div class="message-files">${m.files
					.map(
						(f) =>
							`<a href="/api/wrx/uploads/${esc(chat.id)}/${f.file
								.split('/')
								.map((p) => esc(encodeURIComponent(p)))
								.join(
									'/'
								)}" download title="${esc(f.name)}">${icon('file')}<span>${esc(f.name)}</span><small>${esc(bytes(f.size))}</small></a>`
					)
					.join('')}</div>`
			: '');
	// Rendered message HTML, reused across refreshes while nothing it depends on changed. A
	// streaming run refreshes several times a second; without this every message in the
	// transcript re-ran Markdown/escaping each time, so cost grew with the conversation.
	const messageCache = new Map();
	const chatSigs = new WeakMap();
	// Patches of files an agent turn changed, fetched when a file is opened: text, or { error }.
	const turnDiffs = new Map();
	// What an agent turn changed, from the checkpoints taken when it began and ended: the files are
	// listed under the message, and each opens its own diff in place.
	function turnChangesView(chat, m) {
		const c = m.changes;
		if (!c?.files?.length) return '';
		const stat = (added, removed) =>
			`<span class="diff-stat"><span class="added">+${added ?? '–'}</span> <span class="removed">−${removed ?? '–'}</span></span>`;
		const files = c.files
			.map((f) => {
				const key = `${m.id}:changes:${f.path}`;
				const open = openKeys.has(key);
				const d = turnDiffs.get(`${m.id}\0${f.path}`);
				const body = !open
					? ''
					: d == null
						? '<pre class="diff code-block review-diff">Loading…</pre>'
						: d.error
							? `<pre class="diff code-block review-diff">${esc(d.error)}</pre>`
							: `<pre class="diff code-block review-diff">${d
									.split('\n')
									.map(
										(line) =>
											`<span class="${line.startsWith('+') && !line.startsWith('+++') ? 'added' : line.startsWith('-') && !line.startsWith('---') ? 'removed' : ''}">${esc(line) || ' '}</span>`
									)
									.join('\n')}</pre>`;
				return `<details class="review-diff-file" data-open="${esc(key)}" data-turn-file="${esc(f.path)}" data-turn-chat="${esc(chat.id)}" data-turn-message="${esc(m.id)}" ${open ? 'open' : ''}><summary><code title="${esc(f.path)}">${esc(f.path)}</code>${stat(f.added, f.removed)}</summary>${body}</details>`;
			})
			.join('');
		return `<div class="turn-changes">${files}${c.more ? `<p class="muted">${plural(c.more, 'more file')} not listed.</p>` : ''}</div>`;
	}
	function messageView(chat, m) {
		let chatSig = chatSigs.get(chat);
		if (chatSig === undefined) {
			chatSig = JSON.stringify([chat.id, chat.members, mentionColors]);
			chatSigs.set(chat, chatSig);
		}
		const prefix = `${m.id}:`;
		const open = [...openKeys].filter((k) => k.startsWith(prefix)).join(',');
		const sig = `${chatSig}|${open}|${JSON.stringify(m)}`;
		const key = `${chat.id}:${m.id}`;
		const hit = messageCache.get(key);
		if (hit && hit.sig === sig) return hit.html;
		const html = renderMessage(chat, m);
		if (messageCache.size > 5000) messageCache.clear();
		messageCache.set(key, { sig, html });
		return html;
	}
	function renderMessage(chat, m) {
		if (m.role === 'system')
			return `<div data-message-id="${esc(m.id)}" class="system-note"><span>${esc(m.text)}${m.paused ? ` <button type="button" class="link-button" data-action="auto-handoff-on" title="Let agents keep handing off to each other without waiting for you">Keep going automatically</button>` : ''}</span><small>${time(m.at)}</small></div>`;
		const actions = `<div class="message-actions"><button class="ghost" data-copy-message="${esc(m.id)}" title="Copy message" aria-label="Copy message">⧉</button><button class="ghost" data-cite-message="${esc(m.id)}" title="Point an agent at this message" aria-label="Reference this message">#</button>${m.role === 'agent' && member(chat, m.memberId) ? `<button class="ghost" data-reply="${esc(member(chat, m.memberId).handle)}" title="Reply to this agent" aria-label="Reply to this agent">↩</button>` : ''}</div>`;
		if (m.role === 'user')
			return `<article data-message-id="${esc(m.id)}" class="message user"><span class="avatar-chip you">Y</span><div class="message-body"><div class="message-meta"><b>YOU</b><span>${time(m.at)}</span></div>${m.text ? md(m.text, true) : ''}${imagesView(chat, m)}</div>${actions}</article>`;
		const a = member(chat, m.memberId) || {
			name: 'Former agent',
			handle: 'agent',
			color: 7,
			provider: '',
			mode: ''
		};
		const blocks = m.blocks
			? m.blocks
					.map((b, i) =>
						b.kind === 'text'
							? md(b.text, true)
							: b.kind === 'thinking'
								? `<details class="thinking" data-open="${m.id}:${i}" ${openKeys.has(`${m.id}:${i}`) ? 'open' : ''}><summary>Thought process</summary><div>${esc(b.text)}</div></details>`
								: toolView(m, b, i)
					)
					.join('')
			: md(m.text, true);
		const footer = [
			m.status === 'cancelled' && (m.redirected ? 'Interrupted by your message' : 'Stopped'),
			m.status === 'interrupted' && 'Interrupted',
			m.status !== 'running' && m.durationMs && seconds(m.durationMs),
			money(m.costUsd),
			m.vote === 'down' && 'Rejected'
		]
			.filter(Boolean)
			.join(' · ');
		// 👍 / 👎 start a message to the agent; sending it is what records the vote (see the turn route).
		const votes =
			m.status === 'running'
				? ''
				: ['up', 'down']
						.map(
							(v) =>
								`<button class="ghost vote" data-vote="${v}" data-vote-message="${esc(m.id)}" aria-pressed="${m.vote === v}" title="${v === 'up' ? 'Keep this: tell the agent to build on it' : 'Reject this: tell the agent not to carry it out or build on it'}" aria-label="${v === 'up' ? 'Thumbs up' : 'Thumbs down'}">${icon(v === 'up' ? 'thumbsUp' : 'thumbsDown')}</button>`
						)
						.join('');
		return `<article data-message-id="${esc(m.id)}" class="message agent ${m.status === 'running' ? 'live' : ''}${m.vote === 'down' ? ' rejected' : ''}">${avatar(a)}<div class="message-body"><div class="message-meta"><b class="name c${a.color ?? 0}">${esc(a.name)}</b><span class="handle">@${esc(a.handle)}</span>${a.provider ? `<span class="tag">${esc(a.agentName || a.provider)} · ${esc(MODE_LABELS[a.mode] || a.mode)}</span>` : ''}<span>${time(m.at)}</span>${m.by && m.by !== 'you' ? `<span class="via">${m.by === 'background' ? 'woken by a background task' : `via @${esc(m.by)}`}</span>` : ''}</div>${blocks}${turnChangesView(chat, m)}${imagesView(chat, m)}${m.status === 'running' && !m.blocks?.length ? '<div class="typing"><i></i><i></i><i></i></div>' : ''}${m.error ? `<pre class="error">${esc(m.error)}</pre>` : ''}${m.diagnostics && m.status === 'failed' ? `<details class="thinking"><summary>Provider diagnostics</summary><div>${esc(m.diagnostics)}</div></details>` : ''}${footer || votes ? `<div class="message-footer">${footer ? `<span>${esc(footer)}</span>` : ''}${votes}</div>` : ''}</div>${actions}</article>`;
	}
	function recipients(chat, text) {
		const handles = [
			...String(text)
				.replace(/```[\s\S]*?```/g, ' ')
				.replace(/`[^`\n]*`/g, ' ')
				.matchAll(/(^|[^\w@/.`])@([a-z0-9][\w-]*)/gi)
		].map((x) => x[2].replace(/[-_]+$/, '').toLowerCase());
		const named = handles.some((h) => ['all', 'here', 'channel', 'everyone'].includes(h))
			? chat.members
			: chat.members.filter((m) => handles.includes(m.handle));
		if (named.length) return named;
		const working = chat.members.filter((m) => m.status === 'running');
		return working.length ? working : [member(chat, chat.leadId) || chat.members[0]];
	}
	function todoBar(chat) {
		const latest = chat.messages.findLast((m) => m.role === 'agent' && m.todos?.length);
		if (!latest || latest.todos.every((t) => t.status === 'completed')) return '';
		const done = latest.todos.filter((t) => t.status === 'completed').length;
		const a = member(chat, latest.memberId);
		return `<details class="todo-bar" data-open="todos:${latest.id}" ${openKeys.has(`todos:${latest.id}`) ? 'open' : ''}><summary>☑ ${esc(a?.name || 'Agent')} todos <span>${done}/${latest.todos.length}</span><em>${esc(latest.todos.find((t) => t.status === 'in_progress')?.activeForm || latest.todos.find((t) => t.status === 'in_progress')?.content || '')}</em></summary><ul>${latest.todos.map((t) => `<li class="${esc(t.status)}">${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◉' : '○'} ${esc(t.content)}</li>`).join('')}</ul></details>`;
	}
	function menuView() {
		if (!menu?.items.length) return '';
		return `<div class="composer-menu" role="listbox">${menu.items.map((item, i) => `<button type="button" class="${i === menu.index ? 'active' : ''}" data-menu="${i}" role="option" aria-selected="${i === menu.index}">${item.chip || ''}<b>${esc(item.label)}</b>${item.hint ? `<i>${esc(item.hint)}</i>` : ''}<span>${esc(item.description)}</span></button>`).join('')}</div>`;
	}
	// ─── Attachments: drop onto the conversation, paste, or pick ────────────────
	// PNG/JPEG/GIF/WebP go to agents as images; any other file is saved and handed over by path.
	const IMAGE_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
	const MAX_ATTACHMENTS = 10;
	const MAX_IMAGES = 6;
	const MAX_FILE_BYTES = 20 * 1024 * 1024;
	const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
	const attachmentsView = (id) =>
		(attachments.get(id) || [])
			.map(
				(a, i) =>
					`<span class="attachment${a.url ? '' : ' file'}" title="${esc(a.name)}">${a.url ? `<img src="${a.url}" alt="">` : `<i class="file-icon">${icon('file')}</i>`}<span>${esc(a.name)}</span><button type="button" class="ghost" data-remove-attachment="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`
			)
			.join('');
	function showAttachments() {
		const el = $('#attachments');
		if (el) {
			el.innerHTML = attachmentsView(chatId);
			el.hidden = !attachments.get(chatId)?.length;
		}
	}
	async function addFiles(files) {
		const id = chatId;
		if (!id) return;
		const list = attachments.get(id) || [];
		for (const file of files) {
			const image = IMAGE_MIME.includes(file.type);
			if (list.length >= MAX_ATTACHMENTS) {
				toast(`Attach up to ${MAX_ATTACHMENTS} files per message`);
				break;
			}
			if (image && list.filter((a) => a.url).length >= MAX_IMAGES) {
				toast(`Attach up to ${MAX_IMAGES} images per message`);
				continue;
			}
			if (image && file.size > 5 * 1024 * 1024) {
				toast(`${file.name} is larger than 5 MB`);
				continue;
			}
			if (file.size > MAX_FILE_BYTES) {
				toast(`${file.name} is larger than 20 MB`);
				continue;
			}
			if (list.reduce((n, a) => n + a.size, 0) + file.size > MAX_TOTAL_BYTES) {
				toast('Attachments must total under 32 MB');
				continue;
			}
			// Folders dropped from Finder arrive as empty, typeless File objects that fail to read.
			let url;
			try {
				url = await new Promise((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => resolve(reader.result);
					reader.onerror = () => reject(reader.error);
					reader.readAsDataURL(file);
				});
			} catch {
				toast(`${file.name || 'That item'} can't be attached — folders aren't supported`);
				continue;
			}
			list.push({
				name:
					file.name ||
					(image
						? `pasted-image-${list.length + 1}.${file.type.split('/')[1]}`
						: `pasted-file-${list.length + 1}`),
				type: file.type,
				size: file.size,
				data: url.slice(url.indexOf(',') + 1),
				url: image ? url : null
			});
		}
		attachments.set(id, list);
		showAttachments();
		$('#message')?.focus();
	}

	// ─── Voice input (ported from Corpus) ───────────────────────────────────────
	// sherpa-onnx streaming Zipformer in a worker (public/asr-worker.js), fed from the mic through an
	// AudioWorklet. Runs offline in any modern browser on any OS; the model comes from `npm run models`
	// and is kept in the Cache API after the first load. Keep ASR_VERSION in sync with that script.
	const voice = { session: null, status: 'idle', partial: '', progress: 0 };
	const micTitle = () =>
		({
			idle: 'Voice input (⌥M)',
			loading: 'Loading speech model… click to cancel',
			listening: 'Stop voice input (⌥M or Esc)',
			stopping: 'Finishing…'
		})[voice.status];
	const dictationText = () =>
		voice.status === 'loading'
			? `Loading speech model${voice.progress ? ` · ${Math.round(voice.progress * 100)}%` : '…'}${voice.progress && voice.progress < 1 ? ' (first use only)' : ''}`
			: voice.status === 'stopping'
				? 'Finishing…'
				: voice.partial || 'Listening… speak naturally';
	function showDictation() {
		const mic = $('#mic');
		if (mic) {
			mic.className = `ib mic ${voice.status}`;
			mic.title = micTitle();
			mic.setAttribute('aria-pressed', String(voice.status === 'listening'));
		}
		const status = $('#dictation-status');
		if (status) {
			status.hidden = voice.status === 'idle';
			status.querySelector('span').textContent = dictationText();
			status.classList.toggle('partial', !!voice.partial);
		}
	}
	// Inserts a final phrase at the caret with sentence-aware spacing and capitalization.
	function insertSpeech(text) {
		const box = $('#message');
		if (!box || !text) return;
		const start = box.selectionStart ?? box.value.length,
			end = box.selectionEnd ?? start;
		const before = box.value.slice(0, start);
		const phrase = /(^|[.!?])$/.test(before.trimEnd())
			? text[0].toUpperCase() + text.slice(1)
			: text;
		const insert = (before && !/\s$/.test(before) ? ' ' : '') + phrase;
		box.value = before + insert + box.value.slice(end);
		box.setSelectionRange(start + insert.length, start + insert.length);
		drafts.set(chatId, box.value);
		updateMenu();
	}
	async function toggleDictation() {
		if (voice.session) return voice.session.stop();
		if (
			!navigator.mediaDevices?.getUserMedia ||
			typeof AudioWorkletNode === 'undefined' ||
			typeof WebAssembly === 'undefined'
		)
			return toast('Voice input needs a modern browser and a secure page (localhost or HTTPS).');
		const session = new Dictation({
			onstatus: (s) => {
				voice.status = s;
				if (s === 'idle' && voice.session === session) voice.session = null;
				showDictation();
			},
			onpartial: (t) => {
				voice.partial = t;
				showDictation();
			},
			onresult: insertSpeech,
			onprogress: (f) => {
				voice.progress = f;
				showDictation();
			},
			onlevel: (l) => $('#mic')?.style.setProperty('--level', l.toFixed(2)),
			onerror: (message) => toast(message, 'error')
		});
		voice.session = session;
		voice.progress = 0;
		$('#message')?.focus();
		await session.start();
	}
	const stopDictation = () => voice.session?.stop();
	// Shared by the desktop conversation column and the mobile conversations drawer.
	function conversationListHtml(chats, chat) {
		const list = chats
			.slice()
			.reverse()
			.map((c) => {
				const lives = c.members.filter((m) => m.status === 'running');
				const live = lives[0];
				const last = c.messages.findLast((m) => m.role !== 'system' && m.text);
				return `<div class="conversation-row"><button class="conversation ${chat?.id === c.id ? 'selected' : ''}" data-chat="${c.id}"><span class="conversation-title">${live ? '<i class="live-dot"></i>' : ''}${esc(c.title)}</span><span class="avatar-stack">${c.members.slice(0, 5).map(avatar).join('')}${c.members.length > 5 ? `<small>+${c.members.length - 5}</small>` : ''}</span><small>${live ? `${lives.map((m) => `@${esc(m.handle)}`).join(', ')} ${lives.length > 1 ? 'are' : 'is'} working…` : c.status === 'queued' ? 'Queued' : last ? esc(`${last.role === 'user' ? 'You' : member(c, last.memberId)?.name || 'Agent'}: ${last.text.replace(/\s+/g, ' ').slice(0, 60)}`) : `${c.members.length} agent${c.members.length === 1 ? '' : 's'} · ${esc(c.status)}`}</small></button><button class="row-delete" data-delete-chat="${c.id}" title="Delete conversation" aria-label="Delete conversation ${esc(c.title)}">${icon('trash')}</button></div>`;
			})
			.join('');
		return `<div class="panel-heading"><h3>Conversations</h3><button class="square" data-action="chat" aria-label="New conversation">${icon('plus')}</button></div>${list || '<p class="muted inset">Start a thread to begin.</p>'}`;
	}
	function conversationsHtml() {
		const w = current();
		const chats = state.chats.filter((c) => c.workspaceId === w?.id);
		return `<div class="conversation-list">${conversationListHtml(
			chats,
			chats.find((c) => c.id === chatId)
		)}</div>`;
	}
	function agentView(chats) {
		let chat = chats.find((c) => c.id === chatId);
		if (!chat && chats.length) {
			chat = chats.find((c) => c.id === lastChats[c.workspaceId]) || chats.at(-1);
			chatId = chat.id;
		}
		mentionColors = {
			you: 'you',
			all: 'all',
			here: 'all',
			channel: 'all',
			everyone: 'all',
			...Object.fromEntries((chat?.members || []).map((m) => [m.handle, `c${m.color ?? 0}`]))
		};
		// Chosen before its messages were loaded: fetch them, and show a placeholder meanwhile.
		if (chat?.partial && !loadingChat) {
			loadingChat = true;
			setTimeout(() =>
				refresh()
					.catch(() => {})
					.finally(() => (loadingChat = false))
			);
		}
		const hidden =
			chat && !chat.partial
				? (chat.messageOffset ?? (chat.messageCount ?? 0) - chat.messages.length)
				: 0;
		const working = chat?.members.filter((m) => m.status === 'running') || [];
		const running = working[0];
		const queued = chat?.members.filter((m) => m.status === 'queued') || [];
		const draft = drafts.get(chatId) || '';
		const filter = chat && threadFilters.get(chat.id);
		const query = filter?.text.trim().toLowerCase();
		// Matches the loaded messages only; "Show earlier messages" still loads more to filter.
		const shown = filter
			? chat.messages.filter(
					(m) =>
						(!filter.changed || m.changes?.files?.length) &&
						(!query ||
							[
								m.text,
								m.role === 'user' ? 'you' : member(chat, m.memberId)?.handle,
								...(m.blocks || []).map((b) => b.summary),
								...(m.changes?.files || []).map((f) => f.path)
							]
								.join('\n')
								.toLowerCase()
								.includes(query))
				)
			: chat?.messages;
		return `<div class="agent-layout"><div class="conversation-list">${conversationListHtml(chats, chat)}</div><section class="conversation-main">${
			chat
				? `<div class="chat-heading"><button class="square conversations-toggle" data-action="conversations" aria-label="Conversations" aria-haspopup="dialog">${icon('menu')}${chats.some((c) => c.id !== chat.id && c.members.some((m) => m.status === 'running')) ? '<i class="live-dot"></i>' : ''}</button><div class="chat-title"><h3>${esc(chat.title)}</h3><small>${chat.members.length} agent${chat.members.length === 1 ? '' : 's'} · ${esc(running ? 'working' : chat.status)}${chat.members.some((m) => m.costUsd) ? ` · ${money(chat.members.reduce((s, m) => s + (m.costUsd || 0), 0))}` : ''}</small></div><div class="roster"><button class="square" data-action="add-member" aria-label="Add agent" title="Add agent">${icon('plus')}</button>${chat.members.map((m) => `<button class="member ${m.status}${m.live ? ' live' : ''}" data-member="${m.id}" title="${esc(`${m.name} (@${m.handle}) · ${m.agentName || m.provider} / ${MODE_LABELS[m.mode]}${m.live ? ' · session open, background tasks can wake it' : ''}${m.role ? `\n${m.role}` : ''}`)}">${avatar(m)}<span>${esc(m.name)}</span>${m.id === chat.leadId ? '<em title="Thread lead">★</em>' : ''}<i class="member-state"></i></button>`).join('')}<span class="roster-gap"></span>${localStorage.getItem('wrx.exportThread') === '1' ? `<button class="square" data-action="export-chat" aria-label="Export thread" title="Export thread: every message, tool call and memory fact as JSON">${icon('download')}</button>` : ''}<button class="square" data-action="thread-filter" aria-label="Filter messages" aria-pressed="${!!filter}" title="Filter messages (/filter)">${icon('search')}</button><button class="square" data-action="conversation-fullscreen" aria-label="${conversationFullscreen ? 'Minimize conversation' : 'Expand conversation to full screen'}" aria-pressed="${conversationFullscreen}" title="${conversationFullscreen ? 'Return to normal view' : 'Full screen'}">${icon(conversationFullscreen ? 'minimize' : 'expand')}</button></div></div>${filter ? `<div class="thread-filter"><label class="file-find"><input id="thread-filter" type="search" placeholder="Filter messages: text, @agent or file…" value="${esc(filter.text)}" autocomplete="off" spellcheck="false" aria-label="Filter messages"></label><button type="button" class="auto-toggle" data-action="thread-filter-changed" aria-pressed="${filter.changed}" title="Only messages that changed files">Changed files</button><small>${shown.length} of ${chat.messages.length}${hidden > 0 ? ' loaded' : ''}</small></div>` : ''}<div id="transcript" class="transcript${localStorage.getItem('wrx.compactMessages') === '1' ? ' compact' : ''}">${chat.partial ? '<div class="empty"><p class="muted">Loading conversation…</p></div>' : `${hidden > 0 ? `<div class="earlier"><button class="text-button" data-action="earlier">Show earlier messages (${hidden} more)</button></div>` : ''}${!chat.messages.length ? `<div class="empty thread-welcome"><span class="logo">✻</span><h3>What should the team work on?</h3><p>Messages go to the thread lead, <b>@${esc(member(chat, chat.leadId)?.handle || '')}</b>, unless you @mention someone.<br>Agents hand work to each other with @mentions. Agents in a thread work in parallel, even when they edit files.</p><div class="tips"><span><kbd>@</kbd> mention an agent</span><span><kbd>@all</kbd> everyone</span><span><kbd>/</kbd> commands</span><span><kbd>Esc</kbd> stop</span></div></div>` : shown.length ? shown.map((m) => messageView(chat, m)).join('') : '<div class="empty"><p class="muted">No messages match this filter.</p></div>'}`}${chat.messageAfter > 0 ? `<button class="text-button" data-action="latest">Show latest messages (${chat.messageAfter} newer)</button>` : ''}${
						running
							? `<div class="working"><span class="spark">✻</span>${working.map((m) => `<b>${esc(m.name)}</b>`).join(', ')} ${working.length > 1 ? 'are' : 'is'} working…${queued.length ? ` <span>Up next: ${queued.map((m) => `@${esc(m.handle)}`).join(', ')}</span>` : ''}<span class="esc">esc to stop</span></div>`
							: queued.length
								? `<div class="working"><i class="live-dot"></i> ${
										chat.summarizing
											? 'Summarizing the thread so agents start from a fresh, smaller context'
											: queued.some((m) => m.waiting)
												? queued
														.filter((m) => m.waiting)
														.map((m) => `@${esc(m.handle)} is waiting for ${esc(m.waiting)}`)
														.join(' · ')
												: 'Waiting for the workspace'
									} · up next: ${queued.map((m) => `@${esc(m.handle)}`).join(', ')}</div>`
								: ''
					}</div><button class="jump hidden" data-action="jump" aria-label="Scroll to latest">↓</button>${todoBar(chat)}<form id="message-form" class="composer"><span class="composer-resize" data-composer-resize title="Drag to resize. Double-click for the normal size." aria-hidden="true"></span><div id="composer-menu">${menuView()}</div><div id="attachments" class="attachments" ${attachments.get(chatId)?.length ? '' : 'hidden'}>${attachmentsView(chatId)}</div><div id="dictation-status" class="dictation-status ${voice.partial ? 'partial' : ''}" ${voice.status === 'idle' ? 'hidden' : ''} aria-live="polite"><i></i><span>${esc(dictationText())}</span></div><textarea id="message" name="message" placeholder="Message ${esc(chat.title)} — @mention agents, / for commands" rows="3" aria-label="Message to agents"${composerHeight ? ` style="height:${composerHeight}px;max-height:none"` : ''}></textarea><div class="composer-bar"><div class="composer-left"><button type="button" class="ib" data-action="mention" title="Mention an agent" aria-label="Mention an agent">@</button><button type="button" class="ib" data-action="slash" title="Commands" aria-label="Commands">/</button><button type="button" class="ib" data-action="attach" title="Attach files — or drop / paste them" aria-label="Attach files">${icon('paperclip')}</button><input type="file" id="image-input" multiple hidden><button type="button" id="mic" class="ib mic ${voice.status}" data-action="dictate" title="${micTitle()}" aria-label="Voice input" aria-pressed="${voice.status === 'listening'}">${icon('mic')}</button><button type="button" class="auto-toggle" data-action="auto-handoff" aria-pressed="${!!chat.autoHandoff}" title="${chat.autoHandoff ? 'Auto handoffs on: agents keep handing off without pausing for you. Click to turn off.' : 'Auto handoffs off: pauses after several agent turns in a row. Click to let long automations run.'}">Auto</button><span id="recipients" class="recipients">${recipientsLabel(chat, draft)}</span></div><div class="composer-right"><small>${running ? 'Enter to interrupt and redirect · ⇧Enter for a new line' : 'Enter to send · ⇧Enter for a new line'}</small><button class="primary" aria-label="Send">Send ${icon('arrow')}</button></div></div></form>`
				: `<div class="empty"><h3>Your team is ready.</h3><p>Start a thread with one or more agents — a lead, designer, engineer, marketer…</p>${btn('New conversation', 'chat', 'plus', 'primary')}</div>`
		}</section></div>`;
	}
	const recipientsLabel = (chat, text) =>
		`→ ${recipients(chat, text)
			.map((m) => `<span class="mention c${m.color ?? 0}">@${esc(m.handle)}</span>`)
			.join(' ')}`;
	function updateMenu() {
		const box = $('#message');
		const chat = state.chats.find((c) => c.id === chatId);
		if (!box || !chat) return;
		const before = box.value.slice(0, box.selectionStart);
		let match;
		if ((match = before.match(/(^|\s)@([\w-]*)$/))) {
			const q = match[2].toLowerCase();
			const items = [
				...chat.members.map((m) => ({
					value: m.handle,
					label: `@${m.handle}`,
					description: `${m.name} · ${m.provider} / ${MODE_LABELS[m.mode]}`,
					chip: avatar(m)
				})),
				{ value: 'all', label: '@all', description: 'Every agent in this thread replies in turn' }
			].filter((x) => x.value.includes(q) || x.description.toLowerCase().includes(q));
			menu = {
				type: 'mention',
				start: before.length - q.length - 1,
				end: box.selectionStart,
				items: items.slice(0, 8),
				index: Math.min(menu?.type === 'mention' ? menu.index : 0, Math.max(0, items.length - 1))
			};
		} else if ((match = box.value.match(/^\/(\w*)$/))) {
			const items = SLASH.filter(([name]) => name.startsWith(`/${match[1]}`)).map(
				([name, description, hint]) => ({ value: name, label: name, description, hint })
			);
			menu = {
				type: 'slash',
				items,
				index: Math.min(menu?.type === 'slash' ? menu.index : 0, Math.max(0, items.length - 1))
			};
		} else menu = null;
		$('#composer-menu').innerHTML = menuView();
		$('#recipients').innerHTML = recipientsLabel(chat, box.value);
	}
	function applyMenu(index = menu?.index ?? 0) {
		const box = $('#message');
		const item = menu?.items[index];
		if (!box || !item) return;
		if (menu.type === 'mention') {
			box.value = `${box.value.slice(0, menu.start)}@${item.value} ${box.value.slice(menu.end)}`;
			const caret = menu.start + item.value.length + 2;
			box.setSelectionRange(caret, caret);
		} else box.value = `${item.value} `;
		drafts.set(chatId, box.value);
		box.focus();
		menu = null;
		updateMenu();
	}
	function insertText(text) {
		const box = $('#message');
		if (!box) return;
		const start = box.selectionStart ?? box.value.length;
		const prefix = start && !/\s$/.test(box.value.slice(0, start)) ? ' ' : '';
		box.value =
			box.value.slice(0, start) + prefix + text + box.value.slice(box.selectionEnd ?? start);
		const caret = start + prefix.length + text.length;
		box.focus();
		box.setSelectionRange(caret, caret);
		drafts.set(chatId, box.value);
		updateMenu();
	}
	// Commands that ask an agent (the lead, unless the text @mentions another) to use Corpus's tools.
	const TOOL_COMMANDS = {
		'/event': 'Use the corpus calendar tools for this:',
		'/note': 'Use the corpus note tools for this:',
		'/task':
			'Use the corpus Conductor tools (or the task tools if Conductor is off) for this. Look for an existing card or task first; create one only if there is none:',
		'/spawn': 'Use the corpus list_projects and start_thread tools for this:'
	};
	async function mcpDialog(chat) {
		const lead = member(chat, chat.leadId);
		toast(`Checking @${lead.handle}'s MCP servers…`);
		const { memberId, servers } = await api(`mcp-servers?chatId=${encodeURIComponent(chat.id)}`);
		const on = new Set(lead.mcp || []);
		const writes = lead.mode === 'implement' || lead.fullAccess;
		const locked = lead.status !== 'idle';
		modal(
			`MCP servers for ${esc(lead.name)}`,
			`From the ${lead.provider === 'codex' ? 'Codex' : 'Claude Code'} account on this computer. Enabled servers run without asking, including anything they can write or send.${writes ? '' : ' They apply once this agent has write access.'}${lead.fullAccess ? ' Full access already allows every server.' : ''}`,
			`${servers.length ? servers.map((s) => `<label class="check"><input type="checkbox" name="mcp" value="${esc(s.name)}" ${on.has(s.name) ? 'checked' : ''} ${locked ? 'disabled' : ''}> ${esc(s.name)} <small>${esc(s.status)}</small></label>`).join('') : '<p class="muted">No MCP servers on this account.</p>'}${locked ? '<small>Stop this agent to change its MCP servers.</small>' : ''}`,
			locked ? 'Close' : 'Save',
			(_body, form) =>
				locked ? null : api('member', { chatId: chat.id, memberId, mcp: form.getAll('mcp') })
		);
	}
	async function slashCommand(text) {
		const [name, ...rest] = text.trim().split(/\s+/);
		const arg = rest.join(' ').replace(/^@/, '').toLowerCase();
		const chat = state.chats.find((c) => c.id === chatId);
		if (name === '/add') {
			memberDialog(PRESETS.find((p) => p.key === arg || p.name.toLowerCase() === arg)?.key);
			return true;
		}
		if (name === '/new') {
			newChat();
			return true;
		}
		if (name === '/stop') {
			await api('cancel', { chatId });
			await refresh();
			return true;
		}
		if (name === '/mcp') {
			await mcpDialog(chat);
			return true;
		}
		if (name === '/filter') {
			const q = text.trim().slice(name.length).trim();
			if (q.toLowerCase() === 'off') threadFilters.delete(chatId);
			else
				threadFilters.set(chatId, {
					text: q,
					changed: threadFilters.get(chatId)?.changed ?? false
				});
			render();
			return true;
		}
		if (TOOL_COMMANDS[name]) {
			const request = text.trim().slice(name.length).trim();
			if (!request) throw new Error(`Usage: ${name} ${SLASH.find(([n]) => n === name)[2]}`);
			await api('turn', {
				chatId,
				text: `${TOOL_COMMANDS[name]}\n\n${request}`,
				attachments: (attachments.get(chatId) || []).map(({ name, type, data }) => ({
					name,
					type,
					data
				}))
			});
			attachments.delete(chatId);
			return true;
		}
		if (name === '/auto') {
			await setAutoHandoff(arg === 'on' ? true : arg === 'off' ? false : !chat.autoHandoff);
			return true;
		}
		if (name === '/memory') {
			if (arg === 'status') {
				toast(
					chat.memory === false
						? 'Project memory is off for this thread. /memory on turns it on.'
						: 'Project memory is on for this thread. /memory off turns it off.'
				);
				return true;
			}
			const on = arg === 'on' ? true : arg === 'off' ? false : chat.memory === false;
			await api('chat', { chatId, memory: on });
			await refresh();
			toast(
				on
					? 'Project memory on for this thread'
					: 'Project memory off for this thread: no facts in prompts, no memory tools. Agents already started keep facts from their first prompt.'
			);
			return true;
		}
		if (name === '/lead') {
			const m = chat.members.find((x) => x.handle === arg);
			if (!m) throw new Error('Usage: /lead @agent');
			await api('member', { chatId, memberId: m.id, lead: true });
			await refresh();
			toast(`@${m.handle} now leads this thread`);
			return true;
		}
		return false;
	}
	async function setAutoHandoff(on) {
		await api('chat', { chatId, autoHandoff: on });
		await refresh();
		toast(
			on
				? 'Auto handoffs on — agents keep going until done or stopped'
				: 'Auto handoffs off — pauses after several agent turns in a row'
		);
	}
	function presetOptions(selected) {
		return PRESETS.map(
			(p) =>
				`<option value="${p.key}" ${p.key === selected ? 'selected' : ''}>${p.key === 'custom' ? 'Custom…' : esc(p.name)}</option>`
		).join('');
	}
	const notSetUp = (id) => {
		const a = state.agents?.find((x) => x.id === id);
		return a && !agentReady(a) ? ' (not set up)' : '';
	};
	const providerOptions = (selected = 'claude') =>
		`<option value="claude" ${selected === 'claude' ? 'selected' : ''}>Claude Code${notSetUp('claude')}</option><option value="codex" ${selected === 'codex' ? 'selected' : ''}>Codex${notSetUp('codex')}</option>${(state.acpAgents || []).map((a) => `<option value="acp:${esc(a.id)}">${esc(a.name)} (ACP)</option>`).join('')}`;
	const ACP_ADVISORY =
		"Workbench can't confine ACP agents. Purpose is advisory: Workbench answers their permission requests by it, but an agent may act without asking. Locks this thread's checkouts only. Workbench can't stop this agent writing elsewhere.";
	const modeOptions = (selected) =>
		Object.entries({
			assess: 'Assess — advise and plan (read-only)',
			implement: 'Implement — edit and validate',
			review: 'Review — inspect and find issues'
		})
			.map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${l}</option>`)
			.join('');
	function memberDialog(presetKey = 'designer') {
		const chat = state.chats.find((c) => c.id === chatId);
		if (!chat) return;
		const preset = PRESETS.find((p) => p.key === presetKey) || PRESETS[2];
		modal(
			'Add an agent to the thread',
			`Each agent keeps its own session and sees the thread when it's their turn. Address them with their @handle; they can @mention each other to hand off work.`,
			`${select('Role', 'preset', presetOptions(preset.key))}${field('Name', 'name', 'e.g. Designer', preset.name)}${select('Agent', 'provider', providerOptions(member(chat, chat.leadId)?.provider))}${select('Purpose', 'mode', modeOptions(preset.mode))}<small id="acp-advisory" hidden>${ACP_ADVISORY} Set its MCP servers in the agent's own config.</small><label class="check"><input type="checkbox" name="fullAccess"> Full access — skip all permission prompts</label><small>Runs shell commands, network and MCP tools without asking (Claude: bypassPermissions · Codex: danger-full-access). Use only in workspaces you trust.</small><label>Model <small>optional — defaults to your CLI setting. Suggestions come from the agent itself.</small><input name="model" list="model-suggestions" placeholder="Leave empty for the agent's default"><datalist id="model-suggestions"></datalist></label><label>Instructions<textarea name="role" rows="4" placeholder="What this agent is good at and how it should behave">${esc(preset.role)}</textarea></label>`,
			'Add agent',
			(body) => api('members', { ...body, chatId })
		);
		const fillModels = (catalog) => {
			const list = $('#model-suggestions');
			if (!list) return;
			const provider = $('#modal-form').elements.provider.value;
			list.innerHTML = (catalog[provider] || [])
				.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
				.join('');
		};
		let catalog = {};
		api('models')
			.then((c) => fillModels((catalog = c)))
			.catch(() => {});
		$('#modal-form').elements.provider.onchange = (event) => {
			$('#acp-advisory').hidden = !event.target.value.startsWith('acp:');
			fillModels(catalog);
		};
		$('#modal-form').elements.fullAccess.onchange = (event) => {
			if (event.target.checked) $('#modal-form').elements.mode.value = 'implement';
		};
		$('#modal-form [name=preset]').onchange = (event) => {
			const p = PRESETS.find((x) => x.key === event.target.value);
			const form = $('#modal-form');
			form.elements.name.value = p.name;
			form.elements.mode.value = p.mode;
			form.elements.role.value = p.role;
			form.elements.name.focus();
		};
	}
	async function editMember(memberId) {
		const chat = state.chats.find((c) => c.id === chatId);
		const m = member(chat, memberId);
		if (!m) return;
		let catalog = {};
		try {
			catalog = await api('models');
		} catch {}
		const requireModel = (value) => {
			if (!value?.trim()) throw new Error('Enter a custom model ID');
			return value.trim();
		};
		const models = catalog[m.provider === 'acp' ? `acp:${m.agentId}` : m.provider] || [];
		const customModel = !!m.model && !models.some((option) => option.value === m.model);
		const modelOptions = [
			{ value: '', label: 'CLI default' },
			...models,
			{ value: '__custom__', label: 'Custom model…' }
		]
			.map(
				(option) =>
					`<option value="${esc(option.value)}" ${option.value === (customModel ? '__custom__' : m.model || '') ? 'selected' : ''}>${esc(option.label)}</option>`
			)
			.join('');
		modal(
			`${esc(m.name)} <span class="muted">@${esc(m.handle)}</span>`,
			`${esc(m.provider === 'acp' ? `${m.agentName} via ACP · Corpus tools ${m.corpusTools || 'not started yet'}` : m.provider === 'codex' ? 'Codex' : 'Claude Code')}${m.provider === 'acp' ? `<br><small>${ACP_ADVISORY}</small>` : ''} · ${m.sessionId ? `session ${esc(m.sessionId.slice(0, 8))}` : 'not started yet'}${m.costUsd ? ` · ${money(m.costUsd)} so far` : ''}${m.activeModel ? ` · ${esc(m.activeModel)}` : ''}`,
			`${select('Purpose', 'mode', modeOptions(m.mode))}<label class="check"><input type="checkbox" id="member-write" ${m.mode === 'implement' ? 'checked' : ''} ${m.status !== 'idle' ? 'disabled' : ''}> Allow workspace writes</label><small>${m.status !== 'idle' ? 'Stop this agent to change permissions.' : 'Write access selects Implement; read-only selects Assess. Also decides whether Corpus tools (calendar, notes, tasks, threads) can change things. Changes start a fresh session with thread context.'}</small><label class="check"><input type="checkbox" id="member-full" name="fullAccess" ${m.fullAccess ? 'checked' : ''} ${m.status !== 'idle' ? 'disabled' : ''}> Full access — skip all permission prompts</label><small>Runs shell commands, network and MCP tools without asking (Claude: bypassPermissions · Codex: danger-full-access). Use only in workspaces you trust.</small>${select('Model', 'model', modelOptions)}<label id="custom-model-label" ${customModel ? '' : 'hidden'}>Custom model<input name="customModel" value="${esc(customModel ? m.model : '')}" placeholder="Model ID"></label><small>${m.status !== 'idle' ? 'Stop this agent to change models.' : 'Model changes apply on the next turn with a fresh session and thread context.'}</small><label>Instructions<textarea name="role" rows="5">${esc(m.role)}</textarea></label><label class="check"><input type="checkbox" name="lead" ${m.id === chat.leadId ? 'checked disabled' : ''}> Thread lead — receives messages that don't @mention anyone</label>${chat.members.length > 1 ? `<button type="button" class="danger-link" id="remove-member">Remove ${esc(m.name)} from thread</button>` : ''}`,
			'Save',
			(body) =>
				api('member', {
					chatId,
					memberId,
					mode: body.mode ?? m.mode,
					fullAccess: m.status !== 'idle' ? !!m.fullAccess : body.fullAccess === 'on',
					model:
						m.status !== 'idle'
							? m.model
							: body.model === '__custom__'
								? requireModel(body.customModel)
								: body.model,
					role: body.role,
					lead: body.lead === 'on'
				})
		);
		const modelSelect = $('#modal-form').elements.model;
		modelSelect.disabled = m.status !== 'idle';
		$('#modal-form').elements.customModel.disabled = m.status !== 'idle';
		modelSelect.onchange = () => {
			$('#custom-model-label').hidden = modelSelect.value !== '__custom__';
		};
		const purpose = $('#modal-form').elements.mode;
		const write = $('#member-write');
		purpose.disabled = m.status !== 'idle';
		purpose.onchange = () => {
			write.checked = purpose.value === 'implement';
			// Full access writes whatever the purpose says, so a read-only purpose turns it off.
			if (!write.checked) full.checked = false;
		};
		const full = $('#member-full');
		write.onchange = () => {
			purpose.value = write.checked ? 'implement' : m.mode === 'review' ? 'review' : 'assess';
			if (!write.checked) full.checked = false;
		};
		full.onchange = () => {
			if (!full.checked) return;
			write.checked = true;
			purpose.value = 'implement';
		};
		if ($('#remove-member'))
			$('#remove-member').onclick = async () => {
				try {
					await api('member-remove', { chatId, memberId });
					$('#dialog').close();
					await refresh();
				} catch (e) {
					$('#modal-error').textContent = e.message;
				}
			};
	}
	const teamRow = (presetKey, provider) => {
		const p = PRESETS.find((x) => x.key === presetKey) || PRESETS[0];
		return `<div class="team-row"><select name="team-preset" aria-label="Role">${presetOptions(p.key)}</select><input name="team-name" aria-label="Name" value="${esc(p.name)}" placeholder="Name" required maxlength="40"><select name="team-provider" aria-label="Agent">${providerOptions(provider)}</select><button type="button" class="square" data-remove-row aria-label="Remove agent">×</button></div>`;
	};
	function newChat() {
		// Only agents that are set up join by default; with just one, it's a one-agent team.
		const ready = ['claude', 'codex'].filter((id) => !notSetUp(id));
		modal(
			'Start a team thread',
			'Mix Claude and Codex, and repeat roles as often as you like. The first agent leads: messages go to it unless you @mention someone. Agents hand off to each other with @mentions.',
			`${field('Conversation title', 'title', 'e.g. Plan the onboarding launch')}<fieldset class="team-picker"><legend>Team</legend><div id="team-rows">${ready.length > 1 ? `${teamRow('lead', 'claude')}${teamRow('engineer', 'codex')}` : teamRow('lead', ready[0] || 'claude')}</div><div class="team-add"><button type="button" data-add-row="claude">${icon('plus')}Claude</button><button type="button" data-add-row="codex">${icon('plus')}Codex</button></div></fieldset>`,
			'Create conversation',
			async (body, form) => {
				const presets = form.getAll('team-preset'),
					names = form.getAll('team-name'),
					providers = form.getAll('team-provider');
				const members = presets.map((key, i) => {
					const p = PRESETS.find((x) => x.key === key);
					return { name: names[i], role: p.role, mode: p.mode, provider: providers[i] };
				});
				if (!members.length) throw new Error('Add at least one agent');
				const c = await api('chats', { workspaceId, title: body.title, members });
				chatId = c.id;
				tab = 'agents';
			}
		);
		const rows = $('#team-rows');
		rows.onchange = (event) => {
			if (event.target.name === 'team-preset') {
				const p = PRESETS.find((x) => x.key === event.target.value);
				const name = event.target.parentElement.querySelector('[name=team-name]');
				name.value = p.name;
				name.focus();
			}
		};
		$('#modal-form').addEventListener('click', (event) => {
			const add = event.target.closest('[data-add-row]');
			if (add) {
				const used = new Set(form().getAll('team-preset'));
				rows.insertAdjacentHTML(
					'beforeend',
					teamRow(
						PRESETS.find((p) => p.key !== 'custom' && !used.has(p.key))?.key || 'engineer',
						add.dataset.addRow
					)
				);
				rows.lastElementChild.querySelector('[name=team-name]').select();
			}
			const remove = event.target.closest('[data-remove-row]');
			if (remove && rows.children.length > 1) remove.parentElement.remove();
		});
		const form = () => new FormData($('#modal-form'));
	}
	function confirmDanger(title, description, submit, handler) {
		modal(title, description, '', submit, handler);
		const button = $('#modal-form button.primary');
		button.classList.replace('primary', 'danger');
		button.focus();
	}
	function deleteChat(id) {
		const c = state.chats.find((x) => x.id === id);
		if (!c) return;
		confirmDanger(
			'Delete conversation?',
			`<b>${esc(c.title)}</b> and its ${c.messageCount ?? c.messages.length} message${(c.messageCount ?? c.messages.length) === 1 ? '' : 's'} will be removed from Workbench. This can't be undone. Workspace files are not affected.`,
			'Delete conversation',
			async () => {
				await api('chat-delete', { chatId: id });
				drafts.delete(id);
				if (chatId === id) chatId = null;
			}
		);
	}
	function deleteProject(id) {
		const p = state.projects.find((x) => x.id === id);
		if (!p) return;
		const spaces = state.workspaces.filter((w) => w.projectId === id);
		confirmDanger(
			'Remove project?',
			`<b>${esc(p.name)}</b> will be removed from Workbench with its ${spaces.length} workspace${spaces.length === 1 ? '' : 's'}, conversations and tasks. Your repository at <code>${esc(p.path)}</code> is not touched.${spaces.length > 1 ? ' Worktrees Workbench created are deleted from disk with their databases, but their branches stay in the repository. Workspaces with uncommitted changes block removal.' : ''}${state.environments.some((e) => e.scope === 'isolated' && spaces.some((w) => w.environmentId === e.id)) ? " Dedicated VMs are deleted with their data, even if they're running." : ''}`,
			'Remove project',
			async () => {
				const { warnings } = await api('project-delete', { projectId: id });
				for (const warning of warnings) toast(warning, 'error');
				if (spaces.some((w) => w.id === workspaceId)) {
					workspaceId = null;
					chatId = null;
					localStorage.removeItem('wrx.workspace');
				}
			}
		);
	}
	// ─── Files: workspace tree + viewer ─────────────────────────────────────────
	const files = {
		workspace: null,
		dirs: new Map(),
		pending: new Set(),
		open: new Set(),
		selected: null,
		preview: null,
		query: '',
		results: null,
		source: false,
		line: null,
		// Which checkout is shown: '' is the workspace itself. `pick` is what the user chose in the
		// picker: { thread } follows that thread's checkout (the one it last edited a file in),
		// { root } pins a checkout, null follows the open conversation.
		root: '',
		pick: null,
		rootMenu: false,
		// { path, hash, dirty, saving } while a file is open in the editor.
		edit: null,
		// { anchor, start, end }: lines picked in the code view for a comment.
		comment: null,
		roots: null,
		threads: null,
		rootsKey: null,
		rootsWorkspace: null
	};
	// Files requests and state are scoped to a workspace and one of its checkouts.
	const fileScope = () => `${workspaceId}|${files.root}`;
	const fileQuery = () =>
		`workspaceId=${encodeURIComponent(workspaceId)}${files.root ? `&root=${encodeURIComponent(files.root)}` : ''}`;
	// A path as an agent can use it: relative inside the workspace, absolute in another checkout.
	const agentPath = (file) => (files.root ? `${files.root}/${file}` : file);
	const bytes = (n) =>
		n == null
			? ''
			: n < 1024
				? `${n} B`
				: n < 1048576
					? `${(n / 1024).toFixed(1)} KB`
					: `${(n / 1048576).toFixed(1)} MB`;
	const rawUrl = (file) =>
		`/api/wrx/workspace-file/${encodeURIComponent(workspaceId)}?path=${encodeURIComponent(file)}${files.root ? `&root=${encodeURIComponent(files.root)}` : ''}`;
	const kindIcon = (kind) =>
		({ image: 'image', audio: 'music', video: 'film', pdf: 'file' })[kind] || 'file';
	async function loadDir(dir) {
		if (files.pending.has(dir)) return;
		files.pending.add(dir);
		const wid = fileScope();
		try {
			const listing = await api(`files?${fileQuery()}&path=${encodeURIComponent(dir)}`);
			if (files.workspace === wid) files.dirs.set(dir, listing);
		} catch (e) {
			if (files.workspace === wid)
				files.dirs.set(dir, { path: dir, entries: [], error: e.message });
		} finally {
			files.pending.delete(dir);
			if (tab === 'files') render();
		}
	}
	// Files state belongs to one checkout of one workspace; switching either starts it fresh.
	function syncFiles() {
		if (files.rootsWorkspace !== workspaceId)
			Object.assign(files, {
				rootsWorkspace: workspaceId,
				root: '',
				pick: null,
				roots: null,
				threads: null,
				rootsKey: null
			});
		if (files.rootsKey !== workspaceId) void loadRoots();
		// After this render: switching checkouts renders again.
		else queueMicrotask(followThread);
		if (files.workspace !== fileScope()) {
			stopEdit();
			files.comment = null;
		}
		if (files.workspace !== fileScope())
			Object.assign(files, {
				workspace: fileScope(),
				dirs: new Map(),
				pending: new Set(),
				open: new Set(),
				selected: null,
				preview: null,
				query: '',
				results: null,
				line: null
			});
	}
	// The checkouts Files can show, and the threads of the workspace with the checkout each works in.
	async function loadRoots() {
		const key = workspaceId;
		files.rootsKey = key;
		try {
			const r = await api(`file-roots?workspaceId=${encodeURIComponent(key)}`);
			if (files.rootsKey !== key) return;
			files.roots = r.roots;
			files.threads = r.threads;
			if (!followThread() && (tab === 'files' || tab === 'changes')) render();
		} catch {
			// Leaves the picker hidden; the workspace still browses.
		}
	}
	// The thread Files is showing: the one picked, else the open conversation.
	const filesThread = () => (files.pick?.root != null ? null : files.pick?.thread || chatId);
	// Moves to the followed thread's checkout; true when that changed what's shown.
	function followThread() {
		const id = filesThread();
		// Never switch checkouts under open edits.
		if (!id || !files.roots || files.edit) return false;
		const active = files.threads?.find((t) => t.id === id)?.active;
		const root = !active || active === files.roots[0]?.path ? '' : active;
		if (root === files.root) return false;
		setRoot(root);
		return true;
	}
	function setRoot(root) {
		const keep = files.selected;
		files.root = root;
		syncFiles();
		if (tab === 'changes') {
			changeComment = null;
			void actions.diff().catch((e) => toast(e.message, 'error'));
		}
		if (tab !== 'files') return;
		// The same file usually exists in the other checkout too.
		if (keep) void openFile(keep);
		else render();
	}
	// Resolves true when the file loaded. A `line` shows text as source, highlighted and centred.
	async function openFile(file, line = null) {
		if (files.edit && !leaveEdit()) return false;
		files.comment = null;
		const wid = fileScope();
		files.selected = file;
		files.preview = { path: file, loading: true };
		files.source = !!line;
		files.line = line;
		render();
		for (let i = file.indexOf('/'); i > 0; i = file.indexOf('/', i + 1)) {
			const dir = file.slice(0, i);
			if (!files.open.has(dir)) {
				files.open.add(dir);
				if (!files.dirs.has(dir)) loadDir(dir);
			}
		}
		// Fetch the file's grammar alongside the file itself (the parse of ' ' is just the warm-up).
		void highlightLines(file, ' ');
		let ok = false;
		try {
			const preview = await api(`file?${fileQuery()}&path=${encodeURIComponent(file)}`);
			// Colour before the first draw so code doesn't flash plain. Past 300 ms (cold grammar on a
			// slow link, a big file) show plain text and let previewView colour it when ready.
			// Markdown opens as a preview, so it only needs colours when shown as source.
			if (preview.kind === 'text' && (line || !/\.(md|markdown|mdx)$/i.test(file))) {
				const hl = await Promise.race([
					highlightLines(preview.name ?? file, preview.text),
					new Promise((r) => setTimeout(r, 300, undefined))
				]);
				if (hl !== undefined) preview.hl = hl;
			}
			if (files.workspace === wid && files.selected === file) files.preview = preview;
			ok = true;
		} catch (e) {
			if (files.selected === file) files.preview = { path: file, error: e.message };
		}
		render();
		if (ok && line && files.selected === file)
			root.querySelector('.code-view .hl')?.scrollIntoView({ block: 'center' });
		return ok;
	}
	// A file an agent mentioned. Agents often name files by basename or relative to a subfolder,
	// so anything that doesn't open as given falls back to the file search: a single match opens,
	// several are listed in the Files sidebar.
	async function openFileLink(file, line) {
		if (!workspaceId) return;
		syncFiles();
		tab = 'files';
		files.query = '';
		files.results = null;
		// Agents run in the workspace folder, so a relative link like `feather-wt/src/a.ts` can name
		// another checkout inside it. Read from the workspace, it would be doubled once Files follows
		// the thread into that checkout, so make it absolute when it lands in one.
		const ws = files.roots?.[0]?.path;
		if (
			ws &&
			!file.startsWith('/') &&
			files.roots.some((r) => r !== files.roots[0] && `${ws}/${file}`.startsWith(`${r.path}/`))
		)
			file = `${ws}/${file}`;
		// An absolute path into one of the workspace's checkouts opens in that checkout.
		if (file.startsWith('/')) {
			const hit = (files.roots || [])
				.filter((r) => file.startsWith(`${r.path}/`))
				.sort((a, b) => b.path.length - a.path.length)[0];
			if (hit) {
				const next = hit === files.roots[0] ? '' : hit.path;
				if (next !== files.root) {
					files.pick = { root: next };
					files.root = next;
					syncFiles();
				}
				file = file.slice(hit.path.length + 1);
			}
		}
		if (file.includes('/') && (await openFile(file, line))) return;
		if (!file.includes('/')) render();
		const wid = fileScope();
		const results = await api(`file-search?${fileQuery()}&q=${encodeURIComponent(file)}`);
		if (fileScope() !== wid || tab !== 'files') return;
		const matches = results.filter((r) => r.path === file || r.path.endsWith(`/${file}`));
		if (matches.length === 1) return void (await openFile(matches[0].path, line));
		if (!matches.length) {
			if (!file.includes('/')) toast(`Couldn't find ${file} in this workspace`, 'error');
			return;
		}
		files.query = file;
		files.results = matches;
		render();
	}
	function treeView(dir) {
		const listing = files.dirs.get(dir);
		if (!listing) {
			loadDir(dir);
			return '<p class="tree-note">Loading…</p>';
		}
		if (listing.error) return `<p class="tree-note error">${esc(listing.error)}</p>`;
		return (
			listing.entries
				.map((e) => {
					const cls = `${e.ignored ? 'ignored' : ''}`;
					if (e.type === 'dir') {
						const open = files.open.has(e.path);
						return `<button class="tree-row dir ${open ? 'open' : ''} ${cls}" data-dir="${esc(e.path)}" role="treeitem" aria-expanded="${open}" title="${esc(e.path)}">${icon('chevron', 'twisty')}${icon('folder')}<span>${esc(e.name)}</span></button>${open ? `<div class="tree-group" role="group">${treeView(e.path)}</div>` : ''}`;
					}
					return `<button class="tree-row file ${files.selected === e.path ? 'selected' : ''} ${cls}" data-file="${esc(e.path)}" role="treeitem" title="${esc(e.path)}">${icon(kindIcon(e.kind))}<span>${esc(e.name)}</span></button>`;
				})
				.join('') +
				(listing.truncated ? '<p class="tree-note">Showing the first 3000 entries</p>' : '') ||
			'<p class="tree-note">Empty folder</p>'
		);
	}
	// ─── Files: inline editing (CodeMirror, loaded on first use) ──────────────────
	// The editor's DOM lives outside the rendered HTML, in `editor.host`, and is moved into
	// #editor-slot after each render (a data-keep element), like the terminal.
	let editor = { view: null, host: null };
	const editable = (p) => p?.kind === 'text' && !p.truncated && !!p.hash;
	async function startEdit() {
		const p = files.preview;
		if (!editable(p)) return;
		const e = { path: p.path, hash: p.hash, dirty: false, saving: false };
		files.edit = e;
		files.comment = null;
		render();
		const [cm, { keymap }, { Compartment }, { languages }, language, { classHighlighter }] =
			await Promise.all([
				import('codemirror'),
				import('@codemirror/view'),
				import('@codemirror/state'),
				import('@codemirror/language-data'),
				import('@codemirror/language'),
				import('@lezer/highlight')
			]);
		if (files.edit !== e) return;
		const { EditorView, basicSetup } = cm;
		const dark = document.documentElement.classList.contains('dark');
		const lang = new Compartment();
		const host = document.createElement('div');
		host.className = 'editor-host';
		const view = new EditorView({
			parent: host,
			doc: p.text,
			extensions: [
				// Ahead of basicSetup, so ⌘S saves instead of the browser's "Save page".
				keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (void saveEdit(), true) }]),
				basicSetup,
				lang.of([]),
				// tok-* classes, coloured in wrx.css for light and dark, the same as the file viewer.
				language.syntaxHighlighting(classHighlighter),
				EditorView.theme(
					{
						'&': { height: '100%', fontSize: '12px', backgroundColor: 'transparent' },
						'&.cm-focused': { outline: 'none' },
						'.cm-scroller': { fontFamily: "'SFMono-Regular', Menlo, monospace", lineHeight: '1.6' },
						'.cm-gutters': {
							backgroundColor: 'transparent',
							color: 'var(--muted)',
							border: 'none'
						},
						'.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)' },
						'.cm-content': { caretColor: 'var(--foreground)' },
						'.cm-cursor': { borderLeftColor: 'var(--foreground)' },
						'&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
							backgroundColor: 'var(--accent-dim)'
						}
					},
					{ dark }
				),
				EditorView.updateListener.of((u) => {
					if (!u.docChanged || e.dirty) return;
					e.dirty = true;
					render();
				})
			]
		});
		editor = { view, host };
		mountEditor();
		view.focus();
		(
			language.LanguageDescription.matchFilename(languages, p.name) ??
			(/\.svelte$/i.test(p.name)
				? language.LanguageDescription.matchLanguageName(languages, 'html')
				: null)
		)
			?.load()
			.then((support) => {
				if (editor.view === view) view.dispatch({ effects: lang.reconfigure(support) });
			})
			.catch(() => {});
	}
	// Syntax colours for the read-only viewer: the editor's grammar (by file name) and tok-* classes,
	// as one HTML string per line. Tokens that span lines (block comments, template strings) are
	// closed at each line end and reopened. Null for unknown languages and very large files.
	async function highlightLines(name, text) {
		if (!text || text.length > 200_000) return null;
		try {
			const [{ languages }, { LanguageDescription }, { classHighlighter, highlightCode }] =
				await Promise.all([
					import('@codemirror/language-data'),
					import('@codemirror/language'),
					import('@lezer/highlight')
				]);
			// Svelte has no grammar of its own here; HTML colours its markup and <script>.
			const support = await (
				LanguageDescription.matchFilename(languages, name) ??
				(/\.svelte$/i.test(name) ? LanguageDescription.matchLanguageName(languages, 'html') : null)
			)?.load();
			if (!support) return null;
			const lines = [''];
			highlightCode(
				text,
				support.language.parser.parse(text),
				classHighlighter,
				(chunk, classes) => {
					lines[lines.length - 1] += classes
						? `<span class="${classes}">${esc(chunk)}</span>`
						: esc(chunk);
				},
				() => lines.push('')
			);
			return lines;
		} catch {
			return null;
		}
	}
	function mountEditor() {
		const slot = $('#editor-slot');
		if (slot && editor.host && editor.host.parentNode !== slot) slot.replaceChildren(editor.host);
	}
	function stopEdit() {
		editor.view?.destroy();
		editor.host?.remove();
		editor = { view: null, host: null };
		files.edit = null;
	}
	// True when it's fine to drop the editor: no edits, or the user agreed to discard them.
	function leaveEdit() {
		if (files.edit?.dirty && !confirm('Discard your unsaved edits?')) return false;
		stopEdit();
		return true;
	}
	async function saveEdit() {
		const e = files.edit;
		if (!e || e.saving || !editor.view) return;
		e.saving = true;
		render();
		try {
			const preview = await api('file-save', {
				workspaceId,
				root: files.root || undefined,
				path: e.path,
				content: editor.view.state.doc.toString(),
				hash: e.hash
			});
			if (files.edit !== e) return;
			e.hash = preview.hash;
			e.dirty = false;
			files.preview = preview;
			toast('Saved');
		} catch (err) {
			toast(err.message, 'error');
		} finally {
			e.saving = false;
			render();
		}
	}
	// ─── Files: line comments, collected into the thread's message ─────────────
	const pickRange = (c, n, extend) =>
		extend && c
			? { anchor: c.anchor, start: Math.min(c.anchor, n), end: Math.max(c.anchor, n) }
			: { anchor: n, start: n, end: n };
	function pickLine(n, extend) {
		files.comment = pickRange(files.comment, n, extend);
		render();
		$('#file-comment-text')?.focus();
	}
	// A diff row in the Changes tab. A range stays within one file; picking in another starts over.
	function pickChangeRow(i, extend) {
		const rows = diffRows(diff?.diff || '');
		const c = changeComment;
		const sameFile = c && rows[c.anchor]?.file === rows[i]?.file;
		changeComment = pickRange(c, i, extend && sameFile);
		render();
		$('#file-comment-text')?.focus();
	}
	const clearComments = () => {
		files.comment = null;
		changeComment = null;
	};
	// `path:lines` for what's picked: the file view's lines, or in a diff the new lines (removed-only
	// picks name the old lines, which no longer exist in the file).
	function commentRef() {
		const span = (a, b) => `${a}${b > a ? `-${b}` : ''}`;
		if (tab !== 'changes') {
			const c = files.comment;
			return c && files.preview ? `${agentPath(files.preview.path)}:${span(c.start, c.end)}` : null;
		}
		const c = changeComment;
		if (!c) return null;
		const picked = diffRows(diff?.diff || '').slice(c.start, c.end + 1);
		const file = picked.find((r) => r.file)?.file;
		if (!file) return null;
		const nums = (key) => picked.map((r) => r[key]).filter(Boolean);
		const now = nums('n');
		if (now.length) return `${agentPath(file)}:${span(Math.min(...now), Math.max(...now))}`;
		const old = nums('o');
		return old.length
			? `${agentPath(file)} (removed lines ${span(Math.min(...old), Math.max(...old))} of HEAD)`
			: null;
	}
	function addComment() {
		const ref = commentRef();
		const text = $('#file-comment-text')?.value.trim();
		if (!ref) return;
		if (!text) return toast('Write a comment first');
		const chats = state.chats.filter((x) => x.workspaceId === workspaceId);
		const target = chats.find((x) => x.id === filesThread()) || chats.find((x) => x.id === chatId);
		if (!target) return toast('Start a conversation to send comments to', 'error');
		const draft = drafts.get(target.id) || '';
		drafts.set(
			target.id,
			`${draft}${draft && !draft.endsWith('\n') ? '\n' : ''}- \`${ref}\`: ${text}\n`
		);
		clearComments();
		render();
		toast(`Added to your message in “${target.title}”. Send it from the chat when you're done.`);
	}
	function commentBar(c = files.comment, label = null) {
		if (!c) return '';
		const lines = label || (c.end > c.start ? `lines ${c.start}–${c.end}` : `line ${c.start}`);
		return `<div class="file-comment"><div class="file-comment-head"><b>Comment on ${esc(lines)}</b><small>Shift-click a line number to select a range</small></div><textarea id="file-comment-text" rows="3" placeholder="What should the agent change here?" aria-label="Comment"></textarea><div class="file-comment-actions"><small>⌘Enter to add</small><button type="button" class="text-button" data-action="comment-cancel">Cancel</button><button type="button" class="primary" data-action="comment-add">Add to message</button></div></div>`;
	}
	function previewView() {
		const p = files.preview;
		if (!p)
			return `<div class="empty">${icon('folder')}<h3>Browse the workspace.</h3><p>Pick a file to read it. Images, audio, video and PDFs open right here.</p></div>`;
		const crumbs = p.path.split('/').map(esc).join(`<i>/</i>`);
		const isMarkdown = /\.(md|markdown|mdx)$/i.test(p.path) && p.kind === 'text';
		const e = files.edit?.path === p.path ? files.edit : null;
		const agentsRunning = state.chats.some(
			(c) => c.workspaceId === workspaceId && c.members.some((m) => m.status === 'running')
		);
		if (e)
			return `<div class="viewer-head"><div class="viewer-path" title="${esc(p.path)}">${crumbs}</div><div class="viewer-meta">${agentsRunning ? '<span class="edit-warn" title="If an agent changes this file before you save, the save is refused so neither of you loses work.">Agents are working</span>' : ''}${e.dirty ? '<span class="edit-dirty">Unsaved</span>' : ''}<button class="text-button" data-action="file-cancel">${e.dirty ? 'Discard' : 'Done'}</button><button class="primary" data-action="file-save" ${e.saving || !e.dirty ? 'disabled' : ''} title="Save (⌘S)">${e.saving ? 'Saving…' : 'Save'}</button></div></div><div class="viewer-body"><div id="editor-slot" class="editor-slot" data-keep></div></div>`;
		const head = `<div class="viewer-head"><div class="viewer-path" title="${esc(p.path)}">${crumbs}</div><div class="viewer-meta">${editable(p) ? '<button class="text-button" data-action="file-edit" title="Edit this file">Edit</button>' : ''}${p.size != null ? `<span>${bytes(p.size)}</span>` : ''}${isMarkdown ? `<button class="text-button" data-action="md-mode">${files.source ? 'Preview' : 'Source'}</button>` : ''}${state.chats.some((c) => c.workspaceId === workspaceId) ? `<button class="text-button" data-action="mention-file" title="Reference this file in the current conversation">Mention in chat</button>` : ''}<button class="text-button" data-action="copy-file-path">Copy path</button><a class="text-button" href="${rawUrl(p.path)}" target="_blank" rel="noopener noreferrer">Open raw</a></div></div>`;
		if (p.loading) return `${head}<div class="viewer-body"><p class="tree-note">Loading…</p></div>`;
		if (p.error)
			return `${head}<div class="viewer-body"><pre class="error">${esc(p.error)}</pre></div>`;
		const src = rawUrl(p.path);
		if (p.kind === 'text' && p.hl === undefined && (!isMarkdown || files.source)) {
			p.hl = null; // pending; plain text shows until it's ready
			highlightLines(p.name ?? p.path, p.text).then((hl) => {
				p.hl = hl;
				if (hl && files.preview === p && !files.edit) render();
			});
		}
		const body =
			p.kind === 'image'
				? `<div class="media-stage checker"><img src="${src}" alt="${esc(p.name)}"></div>`
				: p.kind === 'audio'
					? `<div class="media-stage"><div class="audio-card">${icon('music')}<b>${esc(p.name)}</b><audio controls preload="metadata" src="${src}"></audio></div></div>`
					: p.kind === 'video'
						? `<div class="media-stage"><video controls playsinline preload="metadata" src="${src}"></video></div>`
						: p.kind === 'pdf'
							? `<iframe class="pdf-frame" src="${src}" title="${esc(p.name)}"></iframe>`
							: p.kind === 'binary'
								? `<div class="empty">${icon('file')}<h3>Binary file</h3><p>${bytes(p.size)} · no preview available.</p><a class="button-link" href="${src}" download>Download</a></div>`
								: isMarkdown && !files.source
									? `<div class="markdown-view">${md(p.text)}</div>`
									: `<pre class="code-view"><code>${p.text
											.split('\n')
											.map((line, i) => {
												const n = i + 1;
												const c = files.comment;
												const cls = `${files.line === n ? 'hl' : ''}${c && n >= c.start && n <= c.end ? ' sel' : ''}`;
												return `<span${cls ? ` class="${cls.trim()}"` : ''}><i class="ln" data-ln-pick="${n}" title="Comment on line ${n}">${n}</i>${p.hl?.[i] || esc(line) || ' '}</span>`;
											})
											.join('')}</code></pre>`;
		return `${head}<div class="viewer-body">${p.truncated ? '<p class="viewer-note">Showing the first 1 MB of this file.</p>' : ''}${body}${commentBar()}</div>`;
	}
	// The tree panel, shown beside the viewer on wide screens and in the ☰ drawer (#files-drawer) on
	// narrow ones. Each copy gets its own search box id.
	function fileTreeHtml(queryId) {
		const list = files.results
			? files.results.length
				? files.results
						.map(
							(r) =>
								`<button class="tree-row file result ${files.selected === r.path ? 'selected' : ''}" data-file="${esc(r.path)}" title="${esc(r.path)}">${icon(kindIcon(r.kind))}<span>${esc(r.name)}<small>${esc(r.path.slice(0, -r.name.length).replace(/\/$/, ''))}</small></span></button>`
						)
						.join('')
				: '<p class="tree-note">No matching files</p>'
			: treeView('');
		return `<div class="file-tree"><div class="panel-heading"><h3>${icon('folder')}Files</h3><div class="file-tree-actions"><button class="square files-fullscreen-toggle" data-action="files-fullscreen" aria-label="${filesFullscreen ? 'Minimize file browser' : 'Expand file browser to full screen'}" aria-pressed="${filesFullscreen}" title="${filesFullscreen ? 'Return to normal view' : 'Full screen'}">${icon(filesFullscreen ? 'minimize' : 'expand')}</button><button class="square" data-action="files-refresh" aria-label="Refresh files" title="Refresh">${icon('refresh')}</button></div></div><label class="file-find">${icon('search')}<input id="${queryId}" class="file-query" type="search" placeholder="Go to file…" value="${esc(files.query)}" autocomplete="off" spellcheck="false" aria-label="Go to file"></label><div class="tree" role="tree" aria-label="Workspace files">${list}</div>${rootBar()}</div>`;
	}
	// Always at the bottom of the explorer: the folder being browsed, styled like the workspace path
	// in the header. Clicking it opens a picker of the workspace's threads (each with the checkout it
	// works in) and its checkouts, to pin one.
	function rootBar() {
		const { roots, threads } = files;
		const w = current();
		const here = files.root || w?.path || '';
		const label = (p) => {
			const x = roots?.find((y) => y.path === p);
			return `${(!project()?.folder && x?.branch) || p.split('/').pop()}${x?.workspace ? ' · workspace' : x?.extra ? ' · extra repo' : ''}`;
		};
		const followed = filesThread();
		const menu = !files.rootMenu
			? ''
			: `<div class="file-root-menu" role="menu">${
					threads?.length
						? `<div class="file-root-group">Thread</div>${threads
								.map(
									(t) =>
										`<button type="button" role="menuitemradio" aria-checked="${t.id === followed}" data-file-root="t:${esc(t.id)}" title="${esc(t.active)}"><span>${esc(t.title)}${t.id === chatId ? ' <em>open</em>' : ''}</span><small>${esc(label(t.active))}</small></button>`
								)
								.join('')}`
						: ''
				}${
					roots?.length > 1
						? `<div class="file-root-group">Checkout</div>${roots
								.map(
									(x, i) =>
										`<button type="button" role="menuitemradio" aria-checked="${!followed && x.path === here}" data-file-root="r:${esc(i ? x.path : '')}" title="${esc(x.path)}"><span>${esc(label(x.path))}</span><small>${esc(x.path)}</small></button>`
								)
								.join('')}`
						: ''
				}</div>`;
		const thread = threads?.find((t) => t.id === followed);
		return `<div class="file-root">${menu}<button type="button" class="file-root-path" data-root-menu aria-haspopup="menu" aria-expanded="${!!files.rootMenu}" title="${esc(`${here}${thread ? `\nFollowing: ${thread.title}` : ''}\nClick to change`)}"><code>&lrm;${esc(here)}&lrm;</code>${icon('chevron')}</button></div>`;
	}
	function filesView() {
		syncFiles();
		const name = files.selected?.split('/').pop();
		const bar = `<div class="files-bar"><button class="square files-toggle" data-action="files-drawer" aria-label="Browse files" aria-haspopup="dialog">${icon('menu')}</button><div class="files-bar-title">${icon(name ? kindIcon(files.preview?.kind) : 'folder')}<span>${esc(name || 'Files')}</span></div><button class="square" data-action="files-fullscreen" aria-label="${filesFullscreen ? 'Minimize file browser' : 'Expand file browser to full screen'}" aria-pressed="${filesFullscreen}" title="${filesFullscreen ? 'Return to normal view' : 'Full screen'}">${icon(filesFullscreen ? 'minimize' : 'expand')}</button></div>`;
		return `<div class="files-layout">${fileTreeHtml('file-query')}<section class="file-viewer">${bar}${previewView()}</section></div>`;
	}
	let fileSearchTimer;
	function searchWorkspaceFiles(q) {
		files.query = q;
		clearTimeout(fileSearchTimer);
		if (!q.trim()) {
			files.results = null;
			return render();
		}
		const wid = fileScope();
		const query = fileQuery();
		fileSearchTimer = setTimeout(async () => {
			try {
				const results = await api(`file-search?${query}&q=${encodeURIComponent(q)}`);
				if (files.workspace === wid && files.query === q) {
					files.results = results;
					render();
				}
			} catch (e) {
				toast(e.message, 'error');
			}
		}, 120);
	}
	const DIFF_LINE_LIMIT = 5000;
	/**
	 * A unified diff as coloured lines. `marks` maps "path:line" (new side) to notes shown on that
	 * line, so review findings can be found in the diff.
	 */
	// Each row of a unified diff with its file and line numbers: `n` on the new side (added and
	// unchanged lines), `o` on the old side (removed and unchanged). Header rows have neither.
	const diffRowCache = new Map();
	function diffRows(text) {
		const hit = diffRowCache.get(text);
		if (hit) return hit;
		let file = null,
			n = 0,
			o = 0;
		const rows = text
			.split('\n')
			.slice(0, DIFF_LINE_LIMIT)
			.map((line) => {
				if (line.startsWith('diff --git ')) {
					file = /^diff --git a\/.+ b\/(.+)$/.exec(line)?.[1] ?? null;
					n = o = 0;
					return { file: null };
				}
				const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
				if (hunk) {
					o = Number(hunk[1]);
					n = Number(hunk[2]);
					return { file: null };
				}
				if (!n && !o) {
					// Headers before the first hunk name the file more reliably than the diff --git line.
					const named = /^\+\+\+ b\/(.+)$/.exec(line) || /^--- a\/(.+)$/.exec(line);
					if (named) file = named[1];
					return { file: null };
				}
				if (line.startsWith('+')) return { file, n: n++ };
				if (line.startsWith('-')) return { file, o: o++ };
				if (line.startsWith(' ')) return { file, n: n++, o: o++ };
				return { file: null };
			});
		diffRowCache.clear(); // one diff is shown at a time
		diffRowCache.set(text, rows);
		return rows;
	}
	// The working diff with a clickable line number on each changed or unchanged line, for comments.
	function changesDiffHtml(text) {
		const rows = diffRows(text);
		const c = changeComment;
		const lines = text.split('\n');
		const out = rows.map((r, i) => {
			const line = lines[i];
			const kind = !r.file
				? 'meta'
				: line.startsWith('+')
					? 'added'
					: line.startsWith('-')
						? 'removed'
						: '';
			const sel = c && i >= c.start && i <= c.end && r.file ? ' sel' : '';
			const num = r.n ?? r.o;
			const gutter = r.file
				? `<i class="ln" data-dl-pick="${i}" title="Comment on this line">${num}</i>`
				: '<i class="ln"></i>';
			return `<span class="${kind}${sel}">${gutter}${esc(line) || ' '}</span>`;
		});
		if (lines.length > DIFF_LINE_LIMIT)
			out.push(
				`<span class="removed"><i class="ln"></i>… ${lines.length - DIFF_LINE_LIMIT} more lines not shown</span>`
			);
		return out.join('');
	}
	function changes() {
		syncFiles();
		const onWorkspace = !diff?.root;
		const label = (() => {
			const c = changeComment;
			if (!c || !diff) return null;
			const ref = commentRef();
			return ref ? ref.replace(/^.*\//, '') : null;
		})();
		return `<div class="section-title"><div><h2>Working changes</h2><p>Changes against HEAD, new files included. Click a line number to comment; shift-click for a range.</p></div><div class="actions">${btn('Refresh changes', 'diff', 'code')}${onWorkspace && diff?.status?.trim() ? `<button class="primary" data-action="commit" ${committing ? 'disabled' : ''}>${icon('check')}${committing ? 'Checking…' : 'Commit & push'}</button>` : ''}</div></div><div class="changes-root">${rootBar()}</div>${
			diff
				? `<div class="two-columns diff-columns"><section class="panel"><div class="panel-heading"><h3>Git status</h3></div><pre class="code-block">${esc(diff.status || 'Working tree is clean.')}</pre><div class="panel-heading"><h3>Recent commits</h3></div><pre class="code-block">${esc(diff.log || 'No commits yet.')}</pre>${onWorkspace ? '' : '<p class="muted inset">Commit & push works on the workspace itself. Ask the agent working here to commit this checkout.</p>'}</section><section class="panel changes-diff"><div class="panel-heading"><h3>Diff / HEAD</h3></div>${diff.diff ? `<pre class="diff code-block diff-pick">${changesDiffHtml(diff.diff)}</pre>${commentBar(changeComment, label)}` : '<pre class="diff code-block">No changes.</pre>'}</section></div>`
				: '<div class="empty">Loading working tree…</div>'
		}`;
	}
	// Tasks: every task goes through the same steps. Start hands it to agents, who move it along.
	const TASK_STEPS = [
		['todo', 'To do'],
		['plan', 'Plan'],
		['build', 'Build'],
		['review', 'Review'],
		['pr', 'PR'],
		['done', 'Done']
	];
	// The repositories this workspace's tasks can run in, from /api/workbench-tasks.
	const taskRuns = { for: null, repos: [], defaults: { readyWhen: 'draft_pr', preReview: true } };
	// The task whose step menu is open.
	let taskStepMenu = null;
	async function tasksApi(body) {
		const res = await fetch(
			body
				? '/api/workbench-tasks'
				: `/api/workbench-tasks?workspaceId=${encodeURIComponent(workspaceId)}`,
			body
				? {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(body)
					}
				: {}
		);
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.message || data.error || 'Request failed');
		return data;
	}
	function taskCard(t) {
		const run = t.run;
		const prs = (run?.repos ?? []).filter((r) => r.pr);
		const active = run && !['todo', 'done'].includes(t.step);
		const state = !run
			? ''
			: run.blocked
				? `<small class="task-state blocked">${esc(run.blocked)}</small>`
				: run.waiting === 'plan'
					? '<small class="task-state waiting">Plan ready for your OK</small>'
					: active
						? `<small class="task-state">${t.step === 'pr' ? (prs.length ? 'Waiting for CI' : 'Opening the PR…') : 'Agents working'}</small>`
						: '';
		const actions = [
			(!run && t.step !== 'done') || run?.blocked?.startsWith('The agent thread was deleted')
				? `<button class="text-button" data-task-start="${t.id}">${icon('arrow')}${run ? 'Restart' : 'Start'}</button>`
				: '',
			run?.waiting === 'plan'
				? `<button class="text-button" data-task-approve="${t.id}">${icon('check')}Approve plan</button>`
				: '',
			run ? `<button class="text-button" data-task-back="${t.id}">Send back</button>` : '',
			run
				? `<a class="text-button" href="/workbench?${new URLSearchParams({ workspace: run.workspaceId, tab: 'agents', chat: run.chatId })}">Thread</a>`
				: '',
			...prs.map(
				(r) =>
					`<a class="text-button" href="${esc(r.pr.url)}" target="_blank" rel="noreferrer">${esc(r.pr.repo)}#${r.pr.number}</a>`
			)
		].join('');
		const label = TASK_STEPS.find(([value]) => value === t.step)?.[1] ?? t.step;
		const menu =
			taskStepMenu === t.id
				? `<div class="task-step-menu" role="menu">${TASK_STEPS.map(([value, name]) => `<button type="button" role="menuitemradio" aria-checked="${t.step === value}" data-task-step="${t.id}" data-step="${value}"><i class="task-dot ${value}"></i>${name}</button>`).join('')}</div>`
				: '';
		return `<article class="task-card${run?.blocked ? ' blocked' : ''}"><p>${t.linear?.ref ? `<a class="task-ref" href="${esc(t.linear.url)}" target="_blank" rel="noreferrer">${esc(t.linear.ref)}</a> ` : ''}${esc(t.title)}</p>${state}<div class="task-actions">${actions}</div><div class="task-foot"><div class="task-step"><button type="button" class="task-pill" data-task-step-menu="${t.id}" aria-haspopup="menu" aria-expanded="${taskStepMenu === t.id}" aria-label="Task step: ${esc(label)}"><i class="task-dot ${t.step}"></i>${esc(label)}${icon('chevron')}</button>${menu}</div><button type="button" class="square task-delete" data-task-delete="${t.id}" aria-label="Delete task" title="Delete task">×</button></div></article>`;
	}
	function tasksView() {
		if (taskRuns.for !== workspaceId) {
			taskRuns.for = workspaceId;
			const id = workspaceId;
			tasksApi()
				.then((r) => {
					if (taskRuns.for !== id) return;
					taskRuns.repos = r.repos;
					taskRuns.defaults = r.defaults ?? taskRuns.defaults;
				})
				.catch(() => {});
		}
		const tasks = state.tasks.filter((t) => t.workspaceId === workspaceId);
		return `<div class="section-title"><div><h2>A clear path forward.</h2><p>Add a task or pick one from Linear. Start hands it to agents: they plan, wait for your OK, build, get it reviewed and open a PR.</p></div>${btn('Add task', 'task', 'plus', 'primary')}</div><div class="task-board">${TASK_STEPS.map(
			([step, title]) =>
				`<section class="task-column"><h3><i class="task-dot ${step}"></i>${title}<span>${tasks.filter((t) => t.step === step).length}</span></h3>${
					tasks
						.filter((t) => t.step === step)
						.map(taskCard)
						.join('') || '<div class="task-empty">Nothing here.</div>'
				}</section>`
		).join('')}</div>`;
	}
	// Automations: a scheduled check in this workspace and what to do when its condition holds or not.
	// The open automation's run log is fetched on demand, and again whenever its last run changes.
	const AUTOMATION_SCHEDULES = [
		['*/5 * * * *', 'Every 5 minutes'],
		['*/15 * * * *', 'Every 15 minutes'],
		['*/30 * * * *', 'Every 30 minutes'],
		['0 * * * *', 'Every hour'],
		['0 9 * * *', 'Every day at 9:00'],
		['0 9 * * 1-5', 'Weekdays at 9:00'],
		['0 9 * * 1', 'Mondays at 9:00']
	];
	const AUTOMATION_CONDITIONS = [
		['exit0', 'The command succeeds (exit code 0)', 'command'],
		['failed', 'The command fails (any other exit code)', 'command'],
		['contains', 'The output contains…', 'command'],
		['matches', 'The output matches a regular expression…', 'command'],
		['notEmpty', 'There is any output', 'command'],
		['empty', 'There is no output', 'command'],
		['yes', 'The AI answers yes', 'ai'],
		['no', 'The AI answers no', 'ai']
	];
	// startedAt: when Run now was last clicked. Stop takes its place, so a double-click would stop the run.
	const automations = { opened: null, runs: null, loadedFor: null, selected: null, startedAt: 0 };
	const scheduleLabel = (cron) =>
		AUTOMATION_SCHEDULES.find(([value]) => value === cron)?.[1] ?? `Cron ${cron}`;
	const when = (at) =>
		new Date(at).toLocaleString([], {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});
	function automationsView() {
		const list = (state.automations || []).filter((a) => a.workspaceId === workspaceId);
		const open = list.find((a) => a.id === automations.opened);
		const key = open && `${open.id}:${open.last?.at}:${open.running}`;
		if (open && automations.loadedFor !== key) {
			automations.loadedFor = key;
			api(`automation-runs?id=${encodeURIComponent(open.id)}`)
				.then((r) => {
					if (automations.loadedFor !== key) return;
					automations.runs = r.runs;
					if (tab === 'automations') render();
				})
				.catch((e) => toast(e.message, 'error'));
		}
		const status = (a) =>
			a.running
				? badge('Running', 'green')
				: !a.enabled
					? badge('Off')
					: a.last?.status === 'failed'
						? badge('Failed', 'red')
						: a.last?.status === 'stopped'
							? badge('Stopped')
							: a.last
								? badge(a.last.branch === 'then' ? 'Condition met' : 'Condition not met')
								: '';
		const runsView = (a) => {
			const runs =
				automations.runs && automations.loadedFor?.startsWith(`${a.id}:`) ? automations.runs : null;
			if (!runs) return '<div class="run-output"><pre class="runtime-log">Loading…</pre></div>';
			if (!runs.length)
				return '<div class="run-output"><pre class="runtime-log">No runs yet.</pre></div>';
			const shown = runs.find((r) => r.id === automations.selected) || runs[0];
			// A running run's Stop sits right after its chip.
			const chips = runs
				.map(
					(r) =>
						`<button class="${r.id === shown.id ? 'active' : ''}" data-automation-select="${esc(r.id)}"><span>${esc(when(r.at))}</span>${badge(r.status === 'running' ? 'Running' : r.status === 'failed' ? 'Failed' : r.status === 'stopped' ? 'Stopped' : r.branch === 'then' ? 'Then' : 'Else', r.status === 'running' ? 'green' : r.status === 'failed' ? 'red' : '')}</button>${r.status === 'running' ? `<button data-automation-stop="${esc(a.id)}">Stop</button>` : ''}`
				)
				.join('');
			const log = shown.steps
				.map(
					(s) =>
						`▸ ${s.label}${s.command ? `: $ ${s.command}` : ''}${s.error ? ` (${s.error})` : s.command ? ` (exit ${s.code})` : ''}\n${s.output?.trim() ? `${s.output.trim()}\n` : ''}`
				)
				.join('\n');
			const threads = shown.threads.length
				? `<div class="task-actions">${shown.threads.map((t) => `<a class="text-button" href="/workbench?${new URLSearchParams({ workspace: t.workspaceId, tab: 'agents', chat: t.chatId })}">${icon('chat')}${esc(t.title)}</a>`).join('')}</div>`
				: '';
			const trigger =
				shown.trigger === 'schedule'
					? 'On schedule'
					: shown.trigger === 'manual'
						? 'Run by you'
						: `Run by “${shown.trigger}”`;
			return `<div class="run-output"><div class="run-output-bar"><div class="run-history"><small>${esc(trigger)}${shown.branch ? ` · took ${shown.branch === 'then' ? 'Then' : 'Else'}` : ''}</small>${chips}</div><div class="run-title-actions">${shown.status === 'running' ? '' : `<button data-automation-run-delete="${esc(shown.id)}" data-automation="${esc(a.id)}">Delete run</button>`}${runs.some((r) => r.status !== 'running') && runs.length > 1 ? `<button data-automation-run-clear="${esc(a.id)}">Clear finished</button>` : ''}</div></div>${shown.error ? `<p class="error run-error">${esc(shown.error)}</p>` : ''}${threads}<pre class="runtime-log">${esc(log || (shown.status === 'running' ? 'Running…' : 'Nothing to show.'))}</pre></div>`;
		};
		const row = (a) => {
			const opened = a.id === automations.opened;
			const check = a.check.kind === 'ai' ? `Ask AI: ${a.check.prompt}` : a.check.command;
			const times = [
				scheduleLabel(a.schedule),
				a.enabled && a.nextAt ? `next ${when(a.nextAt)}` : '',
				a.last ? `last ${when(a.last.at)}` : '',
				a.createdBy ? `added by ${a.createdBy}` : ''
			]
				.filter(Boolean)
				.join(' · ');
			return `<div class="run-item"><div class="run-task"><div class="run-task-text"><b>${esc(a.name)}</b><code class="automation-check">${esc(check)}</code><small>${esc(times)}</small></div><div class="run-task-actions">${status(a)}<button data-automation-open="${esc(a.id)}">${opened ? 'Hide runs' : 'Show runs'}</button><button data-automation-edit="${esc(a.id)}">Edit</button><button data-automation-delete="${esc(a.id)}">Remove</button><button data-automation-toggle="${esc(a.id)}">${a.enabled ? 'Turn off' : 'Turn on'}</button>${a.running ? `<button data-automation-stop="${esc(a.id)}">Stop</button>` : `<button data-automation-run="${esc(a.id)}">${icon('arrow')}Run now</button>`}</div></div>${opened ? runsView(a) : ''}</div>`;
		};
		const body = list.length
			? `<section class="panel run-source"><div class="panel-heading"><h3>${icon('clock')}Automations</h3></div>${list.map(row).join('')}</section>`
			: `<div class="empty panel">${icon('clock')}<h3>No automations yet.</h3><p>Check something on a schedule, like a command's output or a question for AI, then notify yourself, run a command or hand it to an agent.</p><button data-automation-add>${icon('plus')}Add automation</button></div>`;
		return `<div class="section-title"><div><h2>Keep watch.</h2><p>Scheduled checks in this checkout, and what to do when they find something. They run on this computer as you, in your login shell, while Corpus is running. A run missed while it was off happens once when it's back. One that fails 3 times in a row turns itself off.</p></div><div class="run-title-actions"><button data-automation-add>${icon('plus')}Add automation</button></div></div>${body}`;
	}
	function automationDialog(a) {
		const chats = state.chats.filter((c) => c.workspaceId === workspaceId);
		const others = (state.automations || []).filter(
			(x) => x.workspaceId === workspaceId && x.id !== a?.id
		);
		const preset = !a || AUTOMATION_SCHEDULES.some(([value]) => value === a.schedule);
		const option = (value, label, selected) =>
			`<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(label)}</option>`;
		const ai = a?.check.kind === 'ai';
		const branch = (name, title, hint) => {
			const acts = a?.[name] || [];
			const has = (kind) => acts.find((x) => x.kind === kind);
			const box = (kind, label, fields) =>
				`<label class="check"><input type="checkbox" name="${name}-${kind}" ${has(kind) ? 'checked' : ''}> ${label}</label><div data-action-fields="${name}-${kind}" ${has(kind) ? '' : 'hidden'}>${fields}</div>`;
			return `<fieldset class="task-done"><legend>${title}</legend><small>${hint}</small>${box(
				'notify',
				'Notify me',
				`<label>Message <small>optional</small><input name="${name}-notify-text" value="${esc(has('notify')?.text)}" placeholder="e.g. Alerts are firing: {output}"></label>`
			)}${box(
				'command',
				'Run a command',
				`<label>Command <small>the check's output is in $CHECK_OUTPUT</small><input name="${name}-command-command" value="${esc(has('command')?.command)}" placeholder="e.g. ./scripts/restart-worker.sh"></label>`
			)}${box(
				'thread',
				'Start an agent thread',
				`<label>Prompt<textarea name="${name}-thread-prompt" rows="3" placeholder="e.g. Investigate these alerts and propose a fix: {output}">${esc(has('thread')?.prompt)}</textarea></label>${select(
					'Agent mode',
					`${name}-thread-mode`,
					Object.entries(MODE_LABELS)
						.map(([value, label]) =>
							option(value, label, (has('thread')?.mode || 'assess') === value)
						)
						.join('')
				)}<label class="check"><input type="checkbox" name="${name}-thread-reuse" ${has('thread')?.reuse ? 'checked' : ''}> Use one thread for every run <small>the agent sees earlier runs, so it can say what's new</small></label>`
			)}${
				chats.length
					? box(
							'message',
							'Message a thread',
							`${select('Thread', `${name}-message-chat`, chats.map((c) => option(c.id, c.title || 'Thread', has('message')?.chatId === c.id)).join(''))}<label>Message<textarea name="${name}-message-text" rows="2" placeholder="e.g. New alerts came in: {output}">${esc(has('message')?.text)}</textarea></label>`
						)
					: ''
			}${
				others.length
					? box(
							'automation',
							'Run another automation',
							select(
								'Automation',
								`${name}-automation-id`,
								others
									.map((x) => option(x.id, x.name, has('automation')?.automationId === x.id))
									.join('')
							)
						)
					: ''
			}</fieldset>`;
		};
		modal(
			a ? `Edit ${esc(a.name)}` : 'Add an automation',
			'Runs in this checkout on a schedule. Write <code>{output}</code> in a message or prompt to include what the check printed.',
			`${field('Name', 'name', 'e.g. Firing alerts', a?.name)}<label class="check"><input type="checkbox" name="enabled" ${a?.enabled === false ? '' : 'checked'}> On</label>${select(
				'When',
				'preset',
				AUTOMATION_SCHEDULES.map(([value, label]) =>
					option(value, label, a ? a.schedule === value : value === '*/15 * * * *')
				).join('') + option('custom', 'Custom cron schedule…', !preset)
			)}<label data-automation-custom ${preset ? 'hidden' : ''}>Cron schedule <small>minute hour day month weekday, in this computer's time</small><input name="cron" value="${esc(preset ? '' : a.schedule)}" placeholder="e.g. 0 */2 * * 1-5"></label><fieldset class="task-done"><legend>Check</legend><label class="check"><input type="radio" name="checkKind" value="command" ${ai ? '' : 'checked'}> Run a command</label><label class="check"><input type="radio" name="checkKind" value="ai" ${ai ? 'checked' : ''}> Ask AI <small>Claude runs commands to find out, then answers yes or no</small></label><label>Command <small data-automation-ai ${ai ? '' : 'hidden'}>optional: the AI reads its output</small><input name="checkCommand" value="${esc(a?.check.command)}" placeholder="e.g. gcx alerts list | grep -i firing"></label><label data-automation-ai ${ai ? '' : 'hidden'}>Question<textarea name="checkPrompt" rows="3" placeholder="e.g. Do any of these alerts need a human now?">${esc(a?.check.prompt)}</textarea></label><label>Timeout <small>minutes, for the check and each command after it, up to 60</small><input name="timeoutMinutes" type="number" min="1" max="60" step="1" required value="${esc(a?.timeoutMinutes || (ai ? 5 : 2))}"></label>${select(
				'If',
				'condition',
				AUTOMATION_CONDITIONS.map(([value, label]) =>
					option(value, label, (a?.condition.kind || 'exit0') === value)
				).join('')
			)}<label data-automation-value ${['contains', 'matches'].includes(a?.condition.kind) ? '' : 'hidden'}>Text or pattern<input name="conditionValue" value="${esc(a?.condition.value)}" placeholder="e.g. firing"></label></fieldset>${branch('then', 'Then', 'When the condition holds.')}${branch('else', 'Else', "When it doesn't. Leave empty to do nothing.")}`,
			a ? 'Save automation' : 'Add automation',
			(body, form) => {
				const actions = (name) =>
					[
						form.has(`${name}-notify`) && { kind: 'notify', text: body[`${name}-notify-text`] },
						form.has(`${name}-command`) && {
							kind: 'command',
							command: body[`${name}-command-command`]
						},
						form.has(`${name}-thread`) && {
							kind: 'thread',
							prompt: body[`${name}-thread-prompt`],
							mode: body[`${name}-thread-mode`],
							reuse: form.has(`${name}-thread-reuse`)
						},
						form.has(`${name}-message`) && {
							kind: 'message',
							chatId: body[`${name}-message-chat`],
							text: body[`${name}-message-text`]
						},
						form.has(`${name}-automation`) && {
							kind: 'automation',
							automationId: body[`${name}-automation-id`]
						}
					].filter(Boolean);
				return api('automation', {
					workspaceId,
					automationId: a?.id,
					name: body.name,
					enabled: form.has('enabled'),
					schedule: body.preset === 'custom' ? body.cron : body.preset,
					check: { kind: body.checkKind, command: body.checkCommand, prompt: body.checkPrompt },
					timeoutMinutes: Number(body.timeoutMinutes),
					condition: { kind: body.condition, value: body.conditionValue },
					then: actions('then'),
					else: actions('else')
				});
			}
		);
		const form = $('#modal-form');
		// Shows the fields that apply: AI ones, the custom schedule, the condition's text, each action's.
		let wasAi = ai;
		const sync = () => {
			const isAi = form.elements.checkKind.value === 'ai';
			// Switching the check's kind moves an untouched timeout to that kind's default (2 or 5 minutes).
			const timeout = form.elements.timeoutMinutes;
			if (isAi !== wasAi && timeout.value === (isAi ? '2' : '5')) timeout.value = isAi ? '5' : '2';
			wasAi = isAi;
			form.querySelectorAll('[data-automation-ai]').forEach((x) => (x.hidden = !isAi));
			const condition = form.elements.condition;
			for (const o of condition.options)
				o.hidden =
					AUTOMATION_CONDITIONS.find(([value]) => value === o.value)[2] !==
					(isAi ? 'ai' : 'command');
			if (condition.selectedOptions[0]?.hidden)
				condition.value = [...condition.options].find((o) => !o.hidden).value;
			form.querySelector('[data-automation-value]').hidden = !['contains', 'matches'].includes(
				condition.value
			);
			form.querySelector('[data-automation-custom]').hidden =
				form.elements.preset.value !== 'custom';
			form
				.querySelectorAll('[data-action-fields]')
				.forEach((x) => (x.hidden = !form.elements[x.dataset.actionFields].checked));
		};
		form.onchange = sync;
		sync();
	}
	// External reviews: other people's PRs. Everything shown here passes through esc(), because PR text
	// and reviewer output are untrusted.
	let externalReviews = null;
	let externalReviewsError = '';
	let externalReviewsLoading = false;
	let externalReviewsTimer = null;
	let reviewPreview = null;
	// Cards start collapsed so the list stays scannable; these survive re-renders and polls.
	const reviewOpen = new Set();
	// Lines picked in a review diff for a GitHub comment: { itemId, path, anchor, start, end } as row
	// indexes in that file's diff. reviewReply is the conversation being replied to: { itemId, commentId }.
	let reviewPick = null;
	let reviewReply = null;
	let reviewPosting = false;
	// The item whose review card fills the window, like a fullscreen conversation.
	let reviewFullscreen = null;
	const reviewTab = new Map();
	// itemId -> { headSha, patch, partial } | { headSha, loading } | { headSha, error }
	const reviewDiffs = new Map();
	async function loadReviewDiff(itemId, headSha) {
		const have = reviewDiffs.get(itemId);
		if (have && have.headSha === headSha && !have.error) return;
		reviewDiffs.set(itemId, { headSha, loading: true });
		try {
			const d = await api('external-reviews', { action: 'diff', itemId });
			reviewDiffs.set(itemId, { headSha, ...d });
		} catch (e) {
			reviewDiffs.set(itemId, { headSha, error: e.message });
		}
		if (tab === 'reviews') render();
	}
	function toggleReviewCard(itemId) {
		// Collapsing a fullscreen card leaves fullscreen too.
		if (reviewFullscreen === itemId) reviewFullscreen = null;
		reviewOpen.has(itemId) ? reviewOpen.delete(itemId) : reviewOpen.add(itemId);
		render();
	}
	async function loadExternalReviews() {
		if (externalReviewsLoading) return;
		externalReviewsLoading = true;
		clearTimeout(externalReviewsTimer);
		try {
			externalReviews = await api('external-reviews');
			externalReviewsError = '';
		} catch (error) {
			externalReviews ??= [];
			externalReviewsError = error.message;
		}
		externalReviewsLoading = false;
		if (tab === 'reviews') render();
		if (tab === 'reviews' && externalReviews.some((r) => r.review?.status === 'running'))
			externalReviewsTimer = setTimeout(loadExternalReviews, 5000);
	}
	async function reviewAction(body) {
		await api('external-reviews', body);
		await loadExternalReviews();
	}
	// "No issues" and "couldn't finish" must never look alike.
	const REVIEW_STATES = {
		running: ['Reviewing…', ''],
		clean: ['No issues found', 'green'],
		findings: ['Findings', 'amber'],
		partial: ['Incomplete review', 'red'],
		failed: ['Review failed', 'red'],
		interrupted: ['Interrupted', 'red'],
		stale: ['New commits since review', 'red'],
		cancelled: ['Stopped', '']
	};
	const SEVERITY_ORDER = { blocker: 0, major: 1, minor: 2 };
	const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
	// Counted, not written by a model, so it can't drift from the findings below it.
	function reviewVerdict(r, open) {
		const count = (sev) => open.filter((f) => f.severity === sev).length;
		const [blockers, majors, minors] = ['blocker', 'major', 'minor'].map(count);
		const parts = [
			blockers && plural(blockers, 'blocker'),
			majors && plural(majors, 'major'),
			minors && `${minors} minor`
		].filter(Boolean);
		const verdict = !open.length
			? r.status === 'clean'
				? 'No issues found.'
				: 'Nothing open.'
			: `${parts.join(', ')}. ${blockers ? "Don't merge yet." : majors ? 'Fix before or soon after merge.' : 'Fine to merge.'}`;
		return r.status === 'partial' ? `${verdict} Some files weren't reviewed.` : verdict;
	}
	function reviewSummary(r, open) {
		const prev = r.previous || [];
		const fixed = prev.filter((p) => p.status === 'fixed').length;
		const since = prev.length
			? `<span>${fixed} of ${prev.length} earlier finding${prev.length === 1 ? '' : 's'} fixed.</span>`
			: '';
		return `<div class="review-summary">${r.summary ? `<p>${esc(r.summary)}</p>` : ''}<p class="review-verdict"><b>${esc(reviewVerdict(r, open))}</b>${since}</p></div>`;
	}
	const PREVIOUS_LABELS = { fixed: 'Fixed', open: 'Still open', unknown: 'Not checked' };
	function reviewPrevious(r) {
		const prev = r.previous || [];
		if (!prev.length) return '';
		const order = { open: 0, unknown: 1, fixed: 2 };
		const rows = [...prev]
			.sort((a, b) => order[a.status] - order[b.status])
			.map(
				(p) =>
					`<li class="${esc(p.status)}"><span>${esc(PREVIOUS_LABELS[p.status] ?? p.status)}</span><span class="severity">${esc(p.severity)}</span>${esc(p.title)}</li>`
			)
			.join('');
		return `<details class="review-previous" ${prev.some((p) => p.status !== 'fixed') ? 'open' : ''}><summary>Since last review</summary><ul>${rows}</ul></details>`;
	}
	function reviewFinding(r, f) {
		const dismissed = f.outcome === 'dismissed';
		const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
		const ids = `data-review="${esc(r.id)}" data-finding="${esc(f.id)}"`;
		const actions =
			f.dropped || r.postedUrl
				? ''
				: `${dismissed ? '' : `<button class="text-button" data-review-comment ${ids}>${f.custom ? 'Edit comment' : 'Write own comment'}</button>`}<button class="text-button" data-review-dismiss ${ids}>${dismissed ? 'Restore' : 'Dismiss'}</button>`;
		return `<article class="review-finding ${esc(f.severity)}${dismissed ? ' dismissed' : ''}"><header><span class="severity">${esc(f.severity)}</span>${f.disputed ? '<span class="severity disputed">disputed</span>' : ''}${f.outcome === 'posted' ? '<span class="severity disputed">posted</span>' : ''}<strong>${esc(f.title)}</strong>${actions}</header>${where ? `<code>${esc(where)}</code>` : ''}${f.custom ? `<p class="review-custom"><b>Your comment, posted instead</b> ${esc(f.custom)}</p>` : ''}${f.voiced ? `<p><b>In your voice</b> ${esc(f.voiced)}</p>` : ''}${f.trigger ? `<p><b>Trigger</b> ${esc(f.trigger)}</p>` : ''}${f.impact ? `<p><b>Impact</b> ${esc(f.impact)}</p>` : ''}${f.fix ? `<p><b>Fix</b> ${esc(f.fix)}</p>` : ''}${f.evidence?.length ? `<ul>${f.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}</ul>` : ''}${f.dropped ? `<p><b>Refuted by the other reviewer</b></p><ul>${f.dropped.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}</ul>` : ''}<small>Found by ${esc(f.reviewer)}</small></article>`;
	}
	// Starts from whatever would post now, so a small tweak doesn't mean retyping the finding.
	function reviewCommentDialog(reviewId, findingId) {
		const f = externalReviews
			?.find((x) => x.review?.id === reviewId)
			?.review.findings.find((x) => x.id === findingId);
		if (!f) return;
		const draft =
			f.custom ||
			f.voiced ||
			[
				f.title,
				f.trigger && `Trigger: ${f.trigger}`,
				f.impact && `Impact: ${f.impact}`,
				f.fix && `Fix: ${f.fix}`
			]
				.filter(Boolean)
				.join('\n\n');
		modal(
			'Your comment',
			`Posted to GitHub as written, in place of this finding${f.file ? ` on <code>${esc(f.file)}${f.line ? `:${esc(f.line)}` : ''}</code>` : ''}. Leave it blank to post the finding again.`,
			`<label>Comment<textarea name="text" rows="10">${esc(draft)}</textarea></label>`,
			'Save comment',
			async ({ text }) => {
				await reviewAction({ action: 'comment', reviewId, findingId, text });
				reviewPreview = null;
			}
		);
	}
	function reviewPreviewPanel(r) {
		const reviewId = r.id;
		if (reviewPreview?.reviewId !== reviewId) return '';
		return `<section class="review-preview"><h4>Preview: this posts to GitHub as your account, comment-only</h4>${reviewPreview.headMoved ? '<p class="review-warning">New commits landed since this review. Re-review before posting.</p>' : ''}${reviewPreview.body ? `<pre>${esc(reviewPreview.body)}</pre>` : ''}${reviewPreview.comments.map((c) => `<code>${esc(c.path)}:${esc(c.line)}</code><pre>${esc(c.body)}</pre>`).join('')}<div class="actions"><button data-review-preview-close>Cancel</button>${reviewPreview.headMoved ? '' : `<button data-review-approve="${esc(r.itemId)}">Approve with these comments</button><button class="primary" data-review-post="${esc(reviewId)}">Post to GitHub</button>`}</div></section>`;
	}
	const REVIEW_STAGES = [
		['preparing', 'Get the code'],
		['reviewing', 'Two reviewers read it'],
		['crosschecking', 'Test blockers'],
		['voicing', 'Reword in your voice']
	];
	const REVIEWER_STATES = {
		waiting: 'Waiting',
		working: 'Reading',
		retrying: 'Retrying after a failed attempt',
		checking: 'Testing the other reviewer’s blockers',
		done: 'Done',
		failed: 'Failed'
	};
	const REVIEWER_QUIET_WARNING_SECONDS = 180;
	function reviewDuration(seconds) {
		if (seconds < 60) return `${seconds}s`;
		return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
	}
	// Seconds per shown step; downloading is part of "Get the code".
	const stepOf = (stage) => (stage === 'downloading' ? 'preparing' : stage);
	function reviewProgress(r) {
		const p = r.progress;
		const stop = `<button class="text-button" data-review-cancel="${esc(r.id)}">Stop review</button>`;
		if (!p) return `<p class="review-note">Starting the review… ${stop}</p>`;
		const current = REVIEW_STAGES.findIndex(([stage]) => stage === stepOf(p.stage));
		// Most reviews have no voice pass, so that step only shows while it's happening.
		const shown = REVIEW_STAGES.filter(([stage]) => stage !== 'voicing' || p.stage === 'voicing');
		const steps = shown
			.map(([stage, label], i) => {
				const state = i < current ? 'done' : i === current ? 'current' : '';
				const seconds = (p.timings || [])
					.filter((t) => stepOf(t.stage) === stage)
					.reduce((n, t) => n + t.seconds, 0);
				const took = state ? ` <small>${esc(reviewDuration(seconds))}</small>` : '';
				const detail =
					stage === 'preparing' && p.stage === 'downloading' ? ' <small>downloading</small>' : '';
				return `<li class="${state}">${esc(label)}${i === 2 && !state ? ' <small>if any</small>' : ''}${detail}${took}</li>`;
			})
			.join('');
		const reviewers = p.reviewers
			.map((r) => {
				const active = ['working', 'retrying', 'checking'].includes(r.state);
				const quiet = active && r.quietSeconds >= REVIEWER_QUIET_WARNING_SECONDS;
				const detail = active
					? `${r.actions} action${r.actions === 1 ? '' : 's'} · last activity ${reviewDuration(r.quietSeconds)} ago`
					: '';
				return `<div class="review-reviewer ${esc(r.state)}"><i></i><div><strong>${esc(r.role)}</strong> <span>${esc(REVIEWER_STATES[r.state] ?? r.state)}</span>${detail ? `<small>${esc(detail)}</small>` : ''}${active && r.lastAction ? `<code>${esc(r.lastAction)}</code>` : ''}${quiet ? `<p class="review-warning">Quiet for ${esc(reviewDuration(r.quietSeconds))}. It may just be thinking. Each run stops by itself at 20 minutes.</p>` : ''}</div></div>`;
			})
			.join('');
		return `<div class="review-progress"><div class="review-progress-head"><ol>${steps}</ol><span>${esc(reviewDuration(p.elapsedSeconds))} ${stop}</span></div>${reviewers}</div>`;
	}
	const APPROVABLE = ['clean', 'findings', 'partial'];
	// PRs approved this session with no review on that commit to record it: item id → approved head.
	const approvedHeads = new Map();
	function reviewApproveDialog(itemId) {
		const entry = externalReviews?.find((x) => x.id === itemId);
		if (!entry) return;
		const r = entry.review;
		const live = entry.headSha ?? r?.headSha;
		// Findings ride along only from a finished review of the commit being approved.
		const withFindings = r && APPROVABLE.includes(r.status) && r.headSha === live;
		const open = withFindings ? openFindings(r) : [];
		const blockers = open.filter((f) => f.severity === 'blocker').length;
		const why = !r
			? 'No review has run, so nothing else goes with it.'
			: r.status === 'running'
				? 'The review is still running, so its findings don’t go with it.'
				: !withFindings
					? r.headSha !== live
						? 'New commits landed since the review, so its findings don’t go with it.'
						: 'The review didn’t finish, so nothing else goes with it.'
					: '';
		modal(
			'Approve on GitHub?',
			[
				'Posts an approving review of the latest commit as your account.',
				why,
				open.length ? `${esc(plural(open.length, 'open finding'))} go with it as comments.` : '',
				blockers ? `<b>${esc(plural(blockers, 'blocker'))} still open.</b>` : ''
			]
				.filter(Boolean)
				.join(' '),
			'',
			'Approve',
			async () => {
				await api('external-reviews', { action: 'approve', itemId });
				reviewPreview = null;
				if (live) approvedHeads.set(itemId, live);
				await loadExternalReviews();
				toast('Approved on GitHub');
			}
		);
	}
	const openFindings = (r) =>
		r.findings.filter((f) => !f.dropped && f.outcome !== 'dismissed' && f.outcome !== 'posted');
	/** Approve, post and where it went: the same whichever tab is showing. */
	function reviewFooter(itemId, liveHead, r, headMoved, liveApproval) {
		const done = r && r.status !== 'running';
		const canPost = done && !r.postedUrl && !headMoved && openFindings(r).length > 0;
		// Approving works at any point; it's hidden only once this commit is approved.
		const approvedLink = liveApproval || (!headMoved && r?.approvedUrl);
		const approved = approvedLink || (liveHead && approvedHeads.get(itemId) === liveHead);
		const links = [
			approvedLink &&
				`<a href="${esc(approvedLink)}" target="_blank" rel="noreferrer">Approved on GitHub</a>`,
			done &&
				r.postedUrl &&
				r.postedUrl !== r.approvedUrl &&
				`<a href="${esc(r.postedUrl)}" target="_blank" rel="noreferrer">Posted to GitHub</a>`,
			canPost &&
				`<button class="text-button" data-review-preview="${esc(r.id)}">Preview and post</button>`,
			done &&
				r.approval != null &&
				`<span class="review-approval ${r.approval >= 7 ? 'yay' : r.approval >= 4 ? 'maybe' : 'nay'}" title="How strongly the reviewers would approve this commit, averaged">${esc(r.approval)}/10 to approve</span>`,
			!approved && `<button data-review-approve="${esc(itemId)}">Approve</button>`
		]
			.filter(Boolean)
			.join('');
		return `<footer class="review-footer">${done ? reviewPreviewPanel(r) : ''}<div class="review-meta"><span>${done ? `${esc(r.headSha.slice(0, 10))} · $${Number(r.costUsd).toFixed(2)}` : ''}</span><div class="review-meta-actions">${links}</div></div></footer>`;
	}
	const STEP_NAMES = {
		preparing: 'setup',
		downloading: 'download',
		reviewing: 'review',
		crosschecking: 'cross-check',
		voicing: 'rewording'
	};
	/** What was reviewed and how much of it: stays with the result so "no issues" is never read alone. */
	function reviewCoverage(r) {
		const st = r.stats;
		const commit = `Reviewed <code>${esc(r.headSha.slice(0, 7))}</code>${r.treeSha && r.treeSha !== r.headSha ? ' as merged into the base branch' : ''}`;
		const gaps = [
			st?.diffPartial && 'GitHub cut the diff, so parts of the change were not visible',
			st && !st.hasTree && 'the repository was too large, so reviewers had the diff only',
			r.notReviewed.length && `${plural(r.notReviewed.length, 'file')} not reviewed (listed below)`,
			r.status === 'cancelled' && 'stopped before it finished',
			['failed', 'interrupted'].includes(r.status) && 'the run did not finish'
		].filter(Boolean);
		const files = st?.files ? ` · ${plural(st.files, 'file')} in the diff` : '';
		const coverage = gaps.length
			? `<b class="coverage-partial">Partial coverage:</b> ${esc(gaps.join('; '))}.`
			: st
				? '<b class="coverage-full">Full coverage.</b>'
				: '';
		const total = (st?.timings || []).reduce((n, t) => n + t.seconds, 0);
		const timings = total
			? `<small>Took ${esc(reviewDuration(total))}: ${esc(
					st.timings
						.filter((t) => t.seconds)
						.map((t) => `${STEP_NAMES[t.stage] ?? t.stage} ${reviewDuration(t.seconds)}`)
						.join(' · ')
				)}</small>`
			: '';
		return `<div class="review-coverage"><p>${commit}${files}. ${coverage}</p>${timings}</div>`;
	}
	function reviewBody(r, headMoved) {
		if (r.status === 'running') return reviewProgress(r);
		const sorted = [...r.findings].sort(
			(a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
		);
		// Dismissed means gone: it never posts, so it has no reason to stay on screen.
		const live = sorted.filter((f) => !f.dropped && f.outcome !== 'dismissed');
		const dropped = sorted.filter((f) => f.dropped);
		const open = openFindings(r);
		return [
			APPROVABLE.includes(r.status) || r.status === 'stale' ? reviewSummary(r, open) : '',
			reviewCoverage(r),
			headMoved
				? '<p class="review-warning">New commits since this review. Re-review to check the fixes.</p>'
				: '',
			r.error ? `<p class="review-warning">${esc(r.error)}</p>` : '',
			...r.notices.map((n) => `<p class="review-note">${esc(n)}</p>`),
			r.notReviewed.length
				? `<p class="review-warning">Not reviewed: ${r.notReviewed.map((n) => `${esc(n.path)}${n.reason ? ` (${esc(n.reason)})` : ''}`).join(', ')}</p>`
				: '',
			reviewPrevious(r),
			live.map((f) => reviewFinding(r, f)).join(''),
			r.questions.length
				? `<div class="review-note"><b>Questions</b><ul>${r.questions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></div>`
				: '',
			dropped.length
				? `<details class="review-dropped"><summary>${dropped.length} refuted finding${dropped.length === 1 ? '' : 's'}</summary>${dropped.map((f) => reviewFinding(r, f)).join('')}</details>`
				: ''
		].join('');
	}
	// Keys of diff files already shown once, so auto-opening happens only the first time.
	const reviewDiffSeen = new Set();
	// Split once per fetched diff; rendered HTML is cached per file and marks.
	const diffFileCache = new WeakMap();
	function diffFiles(d) {
		const cached = diffFileCache.get(d);
		if (cached) return cached.list;
		// A full diff starts each file with "diff --git"; GitHub's per-file fallback with "--- a/".
		const full = /^diff --git /m.test(d.patch);
		const list = [];
		let cur = null;
		for (const line of d.patch.split('\n')) {
			if (full ? line.startsWith('diff --git ') : line.startsWith('--- a/')) {
				cur = {
					path: full ? line.split(' b/').pop() : line.slice(6),
					lines: [],
					added: 0,
					removed: 0
				};
				list.push(cur);
			}
			if (!cur) continue;
			cur.lines.push(line);
			const target = /^\+\+\+ b\/(.+)$/.exec(line);
			if (target) cur.path = target[1];
			else if (line.startsWith('+') && !line.startsWith('+++ ')) cur.added++;
			else if (line.startsWith('-') && !line.startsWith('--- ')) cur.removed++;
		}
		diffFileCache.set(d, { list });
		return list;
	}
	// GitHub line comments grouped into conversations, per file: anchored by `SIDE:line` on the
	// current diff, or outdated when the code they were on has changed since.
	const threadCache = new WeakMap();
	function reviewThreads(d) {
		if (threadCache.has(d)) return threadCache.get(d);
		const byFile = new Map();
		const replies = new Map();
		for (const c of d.comments ?? [])
			if (c.replyTo) replies.set(c.replyTo, [...(replies.get(c.replyTo) ?? []), c]);
		for (const c of d.comments ?? []) {
			if (c.replyTo) continue;
			if (!byFile.has(c.path)) byFile.set(c.path, { anchored: new Map(), outdated: [], count: 0 });
			const file = byFile.get(c.path);
			const thread = [c, ...(replies.get(c.id) ?? [])];
			file.count++;
			if (c.line == null) file.outdated.push(thread);
			else {
				const key = `${c.side}:${c.line}`;
				file.anchored.set(key, [...(file.anchored.get(key) ?? []), thread]);
			}
		}
		threadCache.set(d, byFile);
		return byFile;
	}
	function reviewThreadHtml(itemId, thread, where = '') {
		const root = thread[0];
		const replying = reviewReply?.itemId === itemId && reviewReply.commentId === root.id;
		const comments = thread
			.map(
				(c) =>
					`<div class="diff-comment"><header><b>${esc(c.author)}</b><small>${esc(new Date(c.createdAt).toLocaleString())}</small><a href="${esc(c.url)}" target="_blank" rel="noreferrer">GitHub</a></header><div class="md">${md(c.body)}</div></div>`
			)
			.join('');
		const reply = replying
			? `<div class="file-comment review-line-comment"><textarea id="review-reply-text" rows="3" placeholder="Reply on GitHub" aria-label="Reply"></textarea><div class="file-comment-actions"><small>Posts to GitHub as you · ⌘Enter</small><button type="button" class="text-button" data-action="review-comment-cancel">Cancel</button><button type="button" class="primary" data-action="review-reply-post" ${reviewPosting ? 'disabled' : ''}>Reply</button></div></div>`
			: `<div class="diff-thread-actions"><button type="button" class="text-button" data-review-reply="${root.id}" data-item="${esc(itemId)}">Reply</button></div>`;
		return `<div class="diff-thread">${where ? `<p class="diff-thread-where">${esc(where)}</p>` : ''}${comments}${reply}</div>`;
	}
	// One file of a review's diff: clickable line numbers, GitHub conversations under their lines,
	// findings under theirs, and the comment box under the picked lines.
	function reviewFileHtml(itemId, d, f, marks) {
		const text = f.lines.join('\n');
		const rows = diffRows(text);
		const lines = text.split('\n');
		const threads = reviewThreads(d).get(f.path);
		const pick = reviewPick?.itemId === itemId && reviewPick.path === f.path ? reviewPick : null;
		const target = pick && reviewPickTarget(pick, rows);
		const box = target
			? `<div class="file-comment review-line-comment"><div class="file-comment-head"><b>Comment on ${esc(`${target.side === 'LEFT' ? 'removed ' : ''}${target.line > target.startLine ? `lines ${target.startLine}–${target.line}` : `line ${target.line}`}`)}</b><small>Shift-click a line number to select a range</small></div><textarea id="review-comment-text" rows="3" placeholder="Leave a comment" aria-label="Comment"></textarea><div class="file-comment-actions"><small>Posts to GitHub as you · ⌘Enter</small><button type="button" class="text-button" data-action="review-comment-cancel">Cancel</button><button type="button" class="primary" data-action="review-comment-post" ${reviewPosting ? 'disabled' : ''}>Comment</button></div></div>`
			: '';
		const out = rows.map((r, i) => {
			const line = lines[i];
			const kind = !r.file
				? 'meta'
				: line.startsWith('+')
					? 'added'
					: line.startsWith('-')
						? 'removed'
						: '';
			const found = r.n ? marks.get(`${f.path}:${r.n}`) : null;
			const sel = pick && i >= pick.start && i <= pick.end && r.file ? ' sel' : '';
			const gutter = r.file
				? `<i class="ln" data-rl-pick="${i}" data-path="${esc(f.path)}" data-item="${esc(itemId)}" title="Comment on this line">${r.n ?? r.o}</i>`
				: '<i class="ln"></i>';
			const here = [
				...(r.n ? (threads?.anchored.get(`RIGHT:${r.n}`) ?? []) : []),
				...(r.o ? (threads?.anchored.get(`LEFT:${r.o}`) ?? []) : [])
			];
			const notes = [
				found
					? `<div class="diff-finding">${found.map((t) => `<p>${esc(t)}</p>`).join('')}</div>`
					: '',
				...here.map((t) => reviewThreadHtml(itemId, t)),
				pick && i === pick.end ? box : ''
			].join('');
			return `<span class="${kind}${sel}${found ? ' finding' : ''}">${gutter}${esc(line) || ' '}</span>${notes}`;
		});
		if (lines.length > DIFF_LINE_LIMIT)
			out.push(
				`<span class="removed"><i class="ln"></i>… ${lines.length - DIFF_LINE_LIMIT} more lines not shown</span>`
			);
		const outdated = (threads?.outdated ?? [])
			.map((t) =>
				reviewThreadHtml(
					itemId,
					t,
					`On older code${t[0].originalLine ? `, line ${t[0].originalLine}` : ''}`
				)
			)
			.join('');
		return `${outdated}${out.join('')}`;
	}
	// The picked lines as GitHub wants them: new-side numbers when any are picked, else the removed ones.
	function reviewPickTarget(pick, rows) {
		const picked = rows.slice(pick.start, pick.end + 1).filter((r) => r.file);
		const news = picked.map((r) => r.n).filter(Boolean);
		const nums = news.length ? news : picked.map((r) => r.o).filter(Boolean);
		if (!nums.length) return null;
		return {
			side: news.length ? 'RIGHT' : 'LEFT',
			startLine: Math.min(...nums),
			line: Math.max(...nums)
		};
	}
	// Posts the picked lines' comment or the open reply, then refetches the conversations.
	async function reviewSendComment(reply) {
		const at = reply ? reviewReply : reviewPick;
		const box = $(reply ? '#review-reply-text' : '#review-comment-text');
		const text = box?.value.trim();
		if (!at || reviewPosting) return;
		if (!text) return toast('Write a comment first');
		const d = reviewDiffs.get(at.itemId);
		let body;
		if (reply) body = { action: 'reply', itemId: at.itemId, commentId: at.commentId, body: text };
		else {
			const f = d && diffFiles(d).find((x) => x.path === at.path);
			const t = f && reviewPickTarget(at, diffRows(f.lines.join('\n')));
			if (!t) return;
			body = {
				action: 'line-comment',
				itemId: at.itemId,
				path: at.path,
				commitSha: d.commitSha,
				body: text,
				...t
			};
		}
		reviewPosting = true;
		render();
		try {
			await api('external-reviews', body);
			reviewPick = null;
			reviewReply = null;
			const fresh = await api('external-reviews', { action: 'diff', itemId: at.itemId });
			reviewDiffs.set(at.itemId, { ...fresh, headSha: d.headSha });
			toast(reply ? 'Reply posted to GitHub' : 'Comment posted to GitHub');
		} catch (e) {
			toast(e.message, 'error');
		} finally {
			reviewPosting = false;
			render();
		}
		// A failed post keeps the box; put the text back if the re-render emptied it.
		const again = $(reply ? '#review-reply-text' : '#review-comment-text');
		if (again && !again.value) again.value = text;
	}
	function reviewDiffView(itemId, r) {
		const d = reviewDiffs.get(itemId);
		if (!d || d.loading) return '<p class="review-note">Loading the diff…</p>';
		if (d.error) return `<p class="review-warning">${esc(d.error)}</p>`;
		// Findings on the live head only: after a push their line numbers point at old code.
		const marks = new Map();
		if (r && r.headSha === d.headSha)
			for (const f of r.findings)
				if (!f.dropped && f.outcome !== 'dismissed' && f.file && f.line) {
					const key = `${f.file}:${f.line}`;
					marks.set(key, [...(marks.get(key) ?? []), `${f.severity}: ${f.title}`]);
				}
		if (!d.patch) return '<p class="review-note">No changes.</p>';
		const importers = r?.stats?.importers;
		const threads = reviewThreads(d);
		// Riskiest first once the review has counted importers; GitHub's order until then.
		const files = diffFiles(d)
			.map((f) => {
				// Rough blast radius: how many files import this one, counted during the review run.
				const n = importers?.[f.path];
				const churn = f.added + f.removed;
				const level = n >= 10 ? 'high' : n >= 3 || churn >= 200 ? 'medium' : 'low';
				return { f, risk: n == null ? null : { n, level } };
			})
			.sort((a, b) =>
				a.risk && b.risk
					? b.risk.n - a.risk.n || b.f.added + b.f.removed - (a.f.added + a.f.removed)
					: 0
			);
		const marked = (f) => [...marks.keys()].filter((k) => k.startsWith(`${f.path}:`)).length;
		// One collapsible block per file, rendered only while open: a large PR stays a short list,
		// and the 5-second poll during a run doesn't rebuild thousands of diff lines.
		const list = files
			.map(({ f, risk }, i) => {
				const key = `rdiff:${itemId}:${d.headSha}:${f.path}`;
				const n = marked(f);
				const talk = threads.get(f.path)?.count ?? 0;
				// Files with findings or conversations start open once; after that the user's choice sticks.
				if (!reviewDiffSeen.has(key)) {
					reviewDiffSeen.add(key);
					if ((n || talk) && i < 20) openKeys.add(key);
				}
				const open = openKeys.has(key);
				const pill = risk
					? `<span class="risk-pill ${risk.level}" title="${esc(`${plural(risk.n, 'file')} in the repository import this one, so a mistake here reaches further. Counted from import lines, so treat it as a rough guide.`)}">${risk.level === 'high' ? 'High' : risk.level === 'medium' ? 'Medium' : 'Low'} risk · ${risk.n} importer${risk.n === 1 ? '' : 's'}</span>`
					: '';
				return `<details class="review-diff-file" data-open="${esc(key)}" ${open ? 'open' : ''}><summary><code>${esc(f.path)}</code>${pill}<span class="diff-stat"><span class="added">+${f.added}</span> <span class="removed">−${f.removed}</span></span>${n ? `<span class="badge amber">${n} finding${n === 1 ? '' : 's'}</span>` : ''}${talk ? `<span class="badge">${plural(talk, 'comment')}</span>` : ''}</summary>${open ? `<pre class="diff code-block review-diff diff-pick">${reviewFileHtml(itemId, d, f, marks)}</pre>` : ''}</details>`;
			})
			.join('');
		const sorted = files.some((x) => x.risk)
			? ' Riskiest files first, by how many files import them.'
			: '';
		return `${d.partial ? '<p class="review-warning">GitHub only gave per-file patches, so parts of this diff may be cut.</p>' : ''}<p class="review-note">${plural(files.length, 'file')} changed.${sorted} Click a line number to comment; it posts to GitHub as you right away.</p>${list}`;
	}
	function reviewsView() {
		if (externalReviews === null) {
			queueMicrotask(loadExternalReviews);
			return '<div class="section-title"><div><h2>External reviews</h2><p>Loading…</p></div></div>';
		}
		// The server runs up to 3 reviews at once (pr-review/service.ts MAX_CONCURRENT).
		const full = externalReviews.filter((x) => x.review?.status === 'running').length >= 3;
		const cards = externalReviews
			.map(
				({
					id: itemId,
					title,
					subtitle,
					url,
					author,
					requestCleared,
					headSha,
					approvedUrl,
					review: r
				}) => {
					// The PR's live head against the reviewed one: a push means fixes may be waiting.
					const headMoved = !!(
						r &&
						headSha &&
						[...APPROVABLE, 'stale'].includes(r.status) &&
						r.headSha !== headSha
					);
					// Your approval of the live head, read from GitHub, beats a review left on an older commit.
					const [label, color] = approvedUrl
						? ['Approved', 'green']
						: !r
							? ['Not reviewed', '']
							: headMoved
								? ['New commits', 'amber']
								: r.approvedUrl
									? ['Approved', 'green']
									: (REVIEW_STATES[r.status] ?? [r.status, 'red']);
					const start =
						r?.status === 'running'
							? `<button data-review-cancel="${esc(r.id)}">Stop</button>`
							: `<button ${full ? 'disabled title="3 reviews are running. Start another when one finishes."' : ''} ${headMoved && !approvedUrl ? 'class="primary"' : ''} data-review-start="${esc(itemId)}">${r ? 'Re-review' : 'Review'}</button>`;
					const maxed = reviewFullscreen === itemId;
					const expanded = reviewOpen.has(itemId) || maxed;
					const current = reviewTab.get(itemId) ?? 'reviews';
					if (expanded && current === 'changes') {
						const want = headSha ?? r?.headSha ?? '';
						const have = reviewDiffs.get(itemId);
						if (!have || (have.headSha !== want && !have.loading))
							queueMicrotask(() => loadReviewDiff(itemId, want));
					}
					const tabs = [
						['reviews', 'Reviews'],
						['changes', 'Changes']
					]
						.map(
							([id, name]) =>
								`<button class="${current === id ? 'active' : ''}" data-review-tab="${id}" data-item="${esc(itemId)}">${name}</button>`
						)
						.join('');
					const content =
						current === 'changes'
							? reviewDiffView(itemId, r)
							: r
								? reviewBody(r, headMoved)
								: '<p class="review-note">Not reviewed yet. Hit Review to start one.</p>';
					const body = expanded
						? `<div class="review-card-body"><div class="tabs review-tabs">${tabs}</div><div class="review-tab-content">${content}</div>${reviewFooter(itemId, headSha, r, headMoved, approvedUrl)}</div>`
						: '';
					return `<section class="panel review-card ${expanded ? 'open' : ''}${maxed ? ' fullscreen' : ''}"><div class="review-card-head" data-review-head="${esc(itemId)}" tabindex="0" aria-expanded="${expanded}"><div><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(title)}</a><small>${esc(subtitle || '')}${author ? ` · ${esc(author)}` : ''}${requestCleared ? ' · review request cleared' : ''}</small></div><div class="review-card-actions">${badge(label, color)}${start}<button class="square" data-review-fullscreen="${esc(itemId)}" aria-label="${maxed ? 'Minimize review' : 'Expand review to full screen'}" aria-pressed="${maxed}" title="${maxed ? 'Return to normal view' : 'Full screen'}">${icon(maxed ? 'minimize' : 'expand')}</button></div></div>${body}</section>`;
				}
			)
			.join('');
		return `<div class="section-title"><div><h2>External reviews</h2><p>A first pass on other people's pull requests, private until you post it. It doesn't replace your review.</p></div><button data-action="review-settings">Reviewers</button></div>${externalReviewsError ? `<p class="review-warning">${esc(externalReviewsError)}</p>` : ''}${cards || `<div class="empty">${icon('branch')}<h3>Nothing waiting on you.</h3><p>Open pull requests that request your review appear here. Connect GitHub under Integrations if you haven't.</p></div>`}`;
	}
	function setupBanner(w) {
		const p = w.provision;
		if (p?.status === 'running')
			return `<div class="workspace-location">${icon('terminal')}<span>Setting up this workspace: ${esc(p.step)}. Agents start when it's ready.</span><button class="text-button" data-tab="runtime">View log</button></div>`;
		if (p?.status === 'failed')
			return `<div class="workspace-location">${icon('terminal')}<span>Setup failed: ${esc(p.error || p.step)}</span><button class="text-button" data-action="setup-retry">Retry</button><button class="text-button" data-tab="runtime">View log</button></div>`;
		return '';
	}
	function setupPanel(w) {
		const p = w?.provision;
		if (!p) return '';
		const db = w.database;
		const blocked = p.status === 'running' || db?.busy;
		const tone = p.status === 'ready' ? 'green' : '';
		const label = db?.busy ? 'Database working…' : p.status === 'running' ? p.step : p.status;
		const ports = Object.entries(p.ports);
		return `<section class="panel runtime-panel"><div class="panel-heading"><h3>${icon('terminal')}Workspace setup</h3>${badge(label, tone)}</div><div class="runtime-details"><div><span>Checkout</span><code>${esc(w.path)}</code></div>${ports.length ? `<div><span>Ports</span><code>${esc(ports.map(([name, port]) => `${name} ${port}`).join(' · '))}</code></div>` : ''}${db ? `<div><span>Database</span><code>${esc(db.name)}</code></div>` : ''}${p.config.envFile ? `<div><span>Env file</span><code>${esc(p.config.envFile)}</code></div>` : ''}</div><div class="runtime-actions">${p.status === 'failed' ? `<button data-action="setup-retry">${icon('arrow')}Retry setup</button>` : ''}${
			db
				? `<button data-action="db-snapshot" ${blocked ? 'disabled' : ''}>${icon('box')}Snapshot database</button><button data-action="db-reset" ${blocked ? 'disabled' : ''}>${icon('terminal')}Reset database</button><button data-action="db-refresh-base" ${blocked ? 'disabled' : ''}>${icon('arrow')}Refresh base</button>${db.snapshots.map((s) => `<button data-restore="${esc(s.name)}" ${blocked ? 'disabled' : ''}>${icon('arrow')}Restore ${esc(new Date(s.createdAt).toLocaleString())}</button>`).join('')}`
				: ''
		}</div>${db?.error ? `<p class="error">${esc(db.error)}</p>` : ''}<pre class="runtime-log">${esc(p.log || 'No output yet.')}</pre></section>`;
	}
	function runtimeView() {
		const e = env();
		return `${setupPanel(current())}<div class="section-title"><div><h2>Dependencies with a home.</h2><p>VMs isolate services and databases. Agents run on the host checkout.</p></div>${btn(e ? 'Change environment' : 'Attach environment', 'environment', 'box')}</div>${e ? `<section class="panel runtime-panel"><div class="panel-heading"><h3>${icon('box')}${esc(e.name)}</h3>${badge(e.busy ? 'Working…' : e.status, e.status === 'running' ? 'green' : '')}</div><div class="runtime-details"><div><span>Isolation</span><b>${esc(e.scope)} Colima VM</b></div><div><span>Resources</span><b>${e.cpus} CPU / ${e.memory} GB RAM / ${e.disk} GB disk</b></div><div><span>Profile</span><code>${esc(e.profile)}</code></div><div><span>Docker endpoint</span><code>~/.colima/${esc(e.profile)}/docker.sock</code></div></div><div class="runtime-actions">${['start', 'stop', 'up', 'down', 'ps'].map((action) => `<button data-runtime="${action}" ${e.busy ? 'disabled' : ''}>${icon(action === 'start' ? 'arrow' : 'terminal')}${{ start: 'Start VM', stop: 'Stop VM', up: 'Compose up', down: 'Compose down', ps: 'Service status' }[action]}</button>`).join('')}</div><p class="runtime-note">Compose uses this workspace’s root Compose file and its own project namespace. Down preserves database volumes. Starting a VM may download its base image.</p><pre class="runtime-log">${esc(e.log || 'No runtime operations yet.')}</pre></section>` : `<div class="empty panel">${icon('box')}<h3>Shared when it helps. Isolated when it matters.</h3><p>Attach a shared VM or provision a dedicated dependency VM for this workspace.</p>${btn('Choose environment', 'environment', 'plus', 'primary')}</div>`}`;
	}
	// Run tab. Each command shows its output below it, so several can be watched at once. Output isn't
	// part of state, so the logs on screen are polled while their runs are going.
	const runner = {
		workspace: null,
		tasks: null,
		tasksFor: null,
		error: '',
		opened: new Set(),
		selected: new Map(),
		logs: new Map(),
		loading: new Set(),
		polling: [],
		timer: null
	};
	// Entering the tab reads the checkout again and restarts polling, which stops when the tab is left.
	function reloadRunner() {
		runner.tasksFor = null;
		runner.logs.clear();
		clearTimeout(runner.timer);
		runner.timer = null;
	}
	async function loadRunTasks() {
		const id = workspaceId;
		runner.tasksFor = id;
		try {
			const tasks = await api(`run-tasks?workspaceId=${encodeURIComponent(id)}`);
			if (runner.tasksFor !== id) return;
			runner.tasks = tasks;
			runner.error = '';
		} catch (error) {
			if (runner.tasksFor !== id) return;
			runner.tasks = [];
			runner.error = error.message;
		}
		if (tab === 'run') render();
	}
	async function loadRunLog(id) {
		if (runner.loading.has(id)) return;
		runner.loading.add(id);
		try {
			runner.logs.set(id, await api(`run-log?runId=${encodeURIComponent(id)}`));
		} catch {
			runner.logs.set(id, { log: 'Could not load this output.', status: 'error' });
		}
		runner.loading.delete(id);
		if (tab === 'run') render();
	}
	// Each finished load renders, which comes back here, so polling continues while a shown run is going.
	function syncRunLogs(shown) {
		for (const r of shown) {
			const cached = runner.logs.get(r.id);
			// The status check picks up the last output of a run that ended between polls.
			if (!cached || (cached.status === 'running' && r.status !== 'running')) void loadRunLog(r.id);
		}
		runner.polling = shown.filter((r) => r.status === 'running').map((r) => r.id);
		if (!runner.polling.length || runner.timer) return;
		runner.timer = setTimeout(() => {
			runner.timer = null;
			if (destroyed || tab !== 'run') return;
			for (const id of runner.polling) void loadRunLog(id);
		}, 1000);
	}
	const RUN_BADGES = {
		running: ['Running', 'green'],
		exited: ['Finished', ''],
		failed: ['Failed', ''],
		stopped: ['Stopped', ''],
		interrupted: ['Interrupted', '']
	};
	const runBadge = (r) => {
		const [label, color] = RUN_BADGES[r.status] || [r.status, ''];
		return badge(label, color);
	};
	function runOutput(t, own, shown) {
		const log = runner.logs.get(shown.id)?.log;
		const chips =
			own.length > 1
				? own
						.map((r) => {
							const started = new Date(r.startedAt).toLocaleTimeString([], {
								hour: 'numeric',
								minute: '2-digit',
								second: '2-digit'
							});
							return `<button class="${r.id === shown.id ? 'active' : ''}" data-run-select="${esc(r.id)}" data-run-task="${esc(t.id)}"><span>${esc(started)}</span>${runBadge(r)}</button>`;
						})
						.join('')
				: '';
		const remove =
			shown.status === 'running'
				? ''
				: `<button data-run-delete="${esc(shown.id)}">Delete run</button>`;
		return `<div class="run-output">${chips || remove ? `<div class="run-output-bar"><div class="run-history">${chips}</div>${remove}</div>` : ''}${shown.error ? `<p class="error run-error">${esc(shown.error)}</p>` : ''}<pre class="runtime-log" id="run-log-${esc(shown.id)}">${esc(log || (log === undefined ? 'Loading…' : 'No output yet.'))}</pre></div>`;
	}
	function variantDialog(task, variant) {
		const managed = Object.keys(current().provision?.env || {});
		modal(
			variant ? `Edit ${esc(variant.name)}` : `Add a variant of ${esc(task.name)}`,
			`Runs <code>${esc(task.line)}</code> with these additions. Flags don't go through a shell, so <code>&amp;&amp;</code> and <code>$FOO</code> stay literal. Env values are saved unencrypted on this computer, so keep secrets in <code>.env</code>.${managed.length ? ` Values here override this workspace's ${esc(managed.join(', '))}.` : ''}`,
			`${field('Name', 'name', 'e.g. local', variant?.name)}<label>Flags<input name="flags" placeholder="-c local" value="${esc(variant?.flags)}"></label><label>Env values, one per line<textarea name="env" rows="4" placeholder="FOO=example">${esc(
				Object.entries(variant?.env || {})
					.map(([name, value]) => `${name}=${value}`)
					.join('\n')
			)}</textarea></label>`,
			variant ? 'Save variant' : 'Add variant',
			async (body) => {
				await api('run-variant', {
					workspaceId,
					taskId: task.id,
					variantId: variant?.id,
					...body
				});
				await loadRunTasks();
			}
		);
	}
	function commandDialog(task) {
		modal(
			task ? `Edit ${esc(task.name)}` : 'Add a command',
			`Saved for every workspace in this project. It runs in the worktree with the workspace's ports and env values, but not in a shell, so <code>&amp;&amp;</code> and <code>$FOO</code> stay literal. To use a shell, write <code>sh -c "…"</code>.`,
			`${field('Name', 'name', 'e.g. Dev server', task?.name)}${field('Command', 'line', 'e.g. bin/dev --port 3000', task?.text)}<label>Folder, if not the checkout's root<input name="cwd" placeholder="e.g. services/api" value="${esc(task?.cwd)}"></label>`,
			task ? 'Save command' : 'Add command',
			async (body) => {
				await api('run-command', { workspaceId, commandId: task?.custom, ...body });
				await loadRunTasks();
			}
		);
	}
	function runView() {
		const runs = (state.commandRuns || []).filter((r) => r.workspaceId === workspaceId).reverse();
		if (runner.workspace !== workspaceId) {
			runner.workspace = workspaceId;
			runner.tasks = null;
			runner.tasksFor = null;
			runner.selected = new Map();
			runner.opened = new Set(runs.filter((r) => r.status === 'running').map((r) => r.taskId));
		}
		if (runner.tasksFor !== workspaceId) void loadRunTasks();
		const byTask = new Map();
		for (const r of runs) byTask.set(r.taskId, [...(byTask.get(r.taskId) || []), r]);
		const tasks = [...(runner.tasks || [])];
		// A run can outlast its command, after a branch switch for one, and it must still be stoppable.
		if (runner.tasks)
			for (const [taskId, own] of byTask)
				if (!runner.tasks.some((t) => t.id === taskId || t.variants.some((v) => v.key === taskId)))
					tasks.push({
						id: taskId,
						name: own[0].name,
						line: own[0].line,
						source: 'No longer available',
						gone: true
					});
		const sources = new Map();
		for (const t of tasks) sources.set(t.source, [...(sources.get(t.source) || []), t]);
		const e = env();
		const setup = current().provision?.status;
		const notes = [
			e && e.status !== 'running'
				? `The VM "${e.name}" isn't running, so Docker commands here will fail until it's started on the Environment tab.`
				: '',
			setup === 'failed'
				? "This workspace's setup failed, so its ports and env values may be missing. Retry it on the Environment tab."
				: ''
		].filter(Boolean);
		const shownRuns = [];
		const taskRow = (t) => {
			const own = byTask.get(t.id) || [];
			const active = own.find((r) => r.status === 'running');
			const open = own.length && runner.opened.has(t.id);
			const shown = own.find((r) => r.id === runner.selected.get(t.id)) || own[0];
			if (open) shownRuns.push(shown);
			const toggle = own.length
				? `<button data-run-toggle="${esc(t.id)}">${open ? 'Hide output' : 'Show output'}</button>`
				: '';
			const action = active
				? `<button data-run-stop="${esc(active.id)}">Stop</button>`
				: t.gone
					? ''
					: `<button data-run-start="${esc(t.parent?.id || t.id)}" ${t.variant ? `data-run-variant="${esc(t.variant.id)}"` : ''} ${setup === 'running' ? 'disabled' : ''}>${icon('arrow')}Run</button>`;
			const manage = t.gone
				? ''
				: t.variant
					? `<button data-run-variant-edit="${esc(t.variant.id)}" data-run-task="${esc(t.parent.id)}">Edit</button><button data-run-variant-delete="${esc(t.variant.id)}">Remove</button>`
					: `${t.custom ? `<button data-run-command-edit="${esc(t.id)}">Edit</button><button data-run-command-delete="${esc(t.custom)}">Remove</button>` : ''}<button data-run-variant-add="${esc(t.id)}">${icon('plus')}Variant</button>`;
			return `<div class="run-item ${t.variant ? 'run-variant' : ''}"><div class="run-task"><div class="run-task-text"><b>${esc(t.name)}</b><code>${esc(t.line)}</code>${t.detail ? `<small>${esc(t.detail)}</small>` : ''}</div><div class="run-task-actions">${own.length ? runBadge(own[0]) : ''}${toggle}${manage}${action}</div></div>${open ? runOutput(t, own, shown) : ''}</div>`;
		};
		const taskList = !runner.tasks
			? '<div class="empty compact panel"><p>Looking for commands…</p></div>'
			: !tasks.length && !runner.error
				? `<div class="empty panel">${icon('terminal')}<h3>No commands found.</h3><p>Workbench looks in this checkout's root for common project files, and in the workspaces they list. Add a command to run something else.</p><button data-run-command-add>${icon('plus')}Add command</button></div>`
				: [...sources]
						.map(
							([source, list]) =>
								`<section class="panel run-source"><div class="panel-heading"><h3>${icon('terminal')}${esc(source)}</h3></div>${list
									.flatMap((t) => [
										taskRow(t),
										...(t.variants || []).map((v) =>
											taskRow({
												id: v.key,
												name: v.name,
												line: v.line,
												detail: Object.keys(v.env).length
													? `Env values set: ${Object.keys(v.env).join(', ')}`
													: '',
												variant: v,
												parent: t
											})
										)
									])
									.join('')}</section>`
						)
						.join('');
		syncRunLogs(shownRuns);
		const clear = runs.some((r) => r.status !== 'running')
			? '<button data-run-clear>Clear finished</button>'
			: '';
		return `<div class="section-title"><div><h2>Run this checkout.</h2><p>Commands this branch declares and ones you've added, run in its worktree with its ports, env values and Docker target. They run on this computer as you.</p></div><div class="run-title-actions">${clear}<button data-run-command-add>${icon('plus')}Add command</button><button data-run-refresh>${icon('refresh')}Refresh</button></div></div>${notes.map((n) => `<p class="runtime-note run-warning">${esc(n)}</p>`).join('')}${runner.error ? `<p class="error">${esc(runner.error)}</p>` : ''}${terminalView()}${taskList}`;
	}
	// Run tab terminal: xterm.js on a server-side pseudo-terminal (see server/wrx/terminal.js). The
	// xterm element lives outside the rendered HTML, in `terminal.host`, and is moved into
	// #terminal-slot after each render, since patch() leaves a data-keep element's children alone.
	// The agent setup dialog's terminal (server/wrx/agent-setup.js), which runs one command and exits.
	const SETUP = 'agent-setup';
	const terminal = {
		workspace: null,
		status: 'closed', // closed | opening | open | exited
		error: '',
		xterm: null,
		fit: null,
		host: null,
		source: null,
		observer: null,
		queue: '',
		sending: false
	};
	// Follows Corpus's light/dark switch (the `dark` class on <html>). The light palette darkens the
	// ANSI colours that are written for dark backgrounds, so yellow and white output stay readable.
	const TERMINAL_THEMES = {
		dark: { background: '#16181d', foreground: '#e6e6e6', cursor: '#e6e6e6' },
		light: {
			background: '#fbfbfc',
			foreground: '#1f2328',
			cursor: '#1f2328',
			cursorAccent: '#fbfbfc',
			selectionBackground: '#cfe1fb',
			black: '#24292f',
			red: '#cf222e',
			green: '#116329',
			yellow: '#7d4e00',
			blue: '#0969da',
			magenta: '#8250df',
			cyan: '#1b7c83',
			white: '#6e7781',
			brightBlack: '#57606a',
			brightRed: '#a40e26',
			brightGreen: '#1a7f37',
			brightYellow: '#633c01',
			brightBlue: '#218bff',
			brightMagenta: '#a475f9',
			brightCyan: '#3192aa',
			brightWhite: '#8c959f'
		}
	};
	const terminalTheme = () => {
		const dark = document.documentElement.classList.contains('dark');
		return {
			theme: TERMINAL_THEMES[dark ? 'dark' : 'light'],
			// Last resort for colours a program picks itself (24-bit escapes the palette can't remap).
			minimumContrastRatio: dark ? 1 : 4.5
		};
	};
	function terminalView() {
		const mine = terminal.workspace === workspaceId;
		const status = mine ? terminal.status : 'closed';
		const actions =
			status === 'open'
				? `<button data-terminal-close>Close</button>`
				: status === 'exited'
					? `<button data-terminal-hide>Hide</button><button data-terminal-open>${icon('refresh')}Restart</button>`
					: status === 'opening'
						? '<button disabled>Opening…</button>'
						: `<button data-terminal-open>${icon('terminal')}Open terminal</button>`;
		const body =
			status === 'closed'
				? `<p class="runtime-note">Your shell, in this checkout, with its ports and env values. It keeps running when you leave this tab; open it again to pick up where you were.</p>${mine && terminal.error ? `<p class="error run-error">${esc(terminal.error)}</p>` : ''}`
				: '<div id="terminal-slot" class="terminal-slot" data-keep></div>';
		return `<section class="panel run-terminal"><div class="panel-heading"><h3>${icon('terminal')}Terminal</h3><div class="run-task-actions">${actions}</div></div>${body}</section>`;
	}
	function mountTerminal() {
		const setup = terminal.workspace === SETUP;
		const slot = $(setup ? '#setup-terminal-slot' : '#terminal-slot');
		if (!slot || !terminal.host || (!setup && terminal.workspace !== workspaceId)) return;
		if (terminal.host.parentNode !== slot) {
			slot.replaceChildren(terminal.host);
			requestAnimationFrame(fitTerminal);
		}
	}
	function fitTerminal() {
		if (!terminal.fit || !terminal.host?.isConnected || !terminal.host.offsetWidth) return;
		try {
			terminal.fit.fit();
		} catch {}
	}
	// Drops this browser's view. The shell keeps running on the server unless `kill` is set.
	function disposeTerminal() {
		terminal.source?.close();
		terminal.observer?.disconnect();
		terminal.themeObserver?.disconnect();
		terminal.xterm?.dispose();
		terminal.host?.remove();
		Object.assign(terminal, {
			workspace: null,
			status: 'closed',
			xterm: null,
			fit: null,
			host: null,
			source: null,
			observer: null,
			themeObserver: null,
			queue: '',
			sending: false
		});
	}
	// Keystrokes go one request at a time, so they can't arrive out of order.
	async function sendTerminalInput(data) {
		terminal.queue += data;
		if (terminal.sending) return;
		terminal.sending = true;
		const id = terminal.workspace;
		while (terminal.queue && terminal.workspace === id) {
			const chunk = terminal.queue;
			terminal.queue = '';
			try {
				await api('terminal-input', { workspaceId: id, data: chunk });
			} catch (error) {
				terminal.queue = '';
				toast(error.message, 'error');
			}
		}
		if (terminal.workspace === id) terminal.sending = false;
	}
	// `setup` ({ agent, step, done }) runs that agent's install or sign-in in the setup dialog instead,
	// and calls `done(exitCode)` when it ends.
	async function openTerminal(setup = null) {
		const id = setup ? SETUP : workspaceId;
		if (setup || terminal.workspace !== id || terminal.status === 'exited') disposeTerminal();
		Object.assign(terminal, { workspace: id, status: 'opening', error: '' });
		if (!setup) render();
		try {
			const [{ Terminal }, { FitAddon }] = await Promise.all([
				import('@xterm/xterm'),
				import('@xterm/addon-fit'),
				import('@xterm/xterm/css/xterm.css')
			]);
			if (terminal.workspace !== id) return;
			const host = document.createElement('div');
			host.className = 'terminal-host';
			const xterm = new Terminal({
				cursorBlink: true,
				fontFamily: "'SFMono-Regular', Menlo, Consolas, monospace",
				fontSize: 12,
				scrollback: 5000,
				...terminalTheme()
			});
			const fit = new FitAddon();
			xterm.loadAddon(fit);
			Object.assign(terminal, { xterm, fit, host });
			mountTerminal();
			xterm.open(host);
			fitTerminal();
			xterm.onData(sendTerminalInput);
			xterm.onResize(({ cols, rows }) => {
				if (terminal.status === 'open')
					api('terminal-resize', { workspaceId: id, cols, rows }).catch(() => {});
			});
			terminal.observer = new ResizeObserver(() => fitTerminal());
			terminal.observer.observe(host);
			terminal.themeObserver = new MutationObserver(() =>
				Object.assign(xterm.options, terminalTheme())
			);
			terminal.themeObserver.observe(document.documentElement, {
				attributes: true,
				attributeFilter: ['class']
			});
			await api('terminal-open', {
				workspaceId: id,
				cols: xterm.cols,
				rows: xterm.rows,
				...(setup ? { agent: setup.agent, step: setup.step } : {})
			});
			if (terminal.workspace !== id) return;
			const source = new EventSource(
				`/api/wrx/terminal-stream?workspaceId=${encodeURIComponent(id)}`
			);
			terminal.source = source;
			// Sent on every (re)connect, before the screen so far is replayed.
			source.addEventListener('reset', () => xterm.reset());
			source.addEventListener('data', (event) => xterm.write(JSON.parse(event.data)));
			source.addEventListener('exit', (event) => {
				source.close();
				if (terminal.source !== source) return;
				const code = JSON.parse(event.data || '{}').exitCode;
				xterm.write(
					setup
						? `\r\n\x1b[2m[${code ? `Stopped with exit code ${code}` : 'Finished'}]\x1b[0m\r\n`
						: '\r\n\x1b[2m[Shell exited]\x1b[0m\r\n'
				);
				terminal.status = 'exited';
				if (setup) setup.done(code);
				else if (tab === 'run') render();
			});
			terminal.status = 'open';
			if (!setup) render();
			xterm.focus();
		} catch (error) {
			if (terminal.workspace !== id) return;
			disposeTerminal();
			terminal.workspace = id;
			terminal.error = error.message;
			if (setup) setup.done(null, error.message);
			else render();
		}
	}
	async function closeTerminal() {
		const id = terminal.workspace;
		disposeTerminal();
		render();
		if (id) await api('terminal-close', { workspaceId: id });
	}
	// First-run agent setup: a card per agent (server/wrx/agent-setup.js) that walks install → sign in →
	// test, running each command in a terminal inside the dialog.
	const listedAcp = (a) => (state.acpAgents || []).some((x) => x.id === a.id);
	// Ready enough to start a thread with: installed, not known to be signed out, and ACP ones listed.
	const agentReady = (a) => a.installed && a.loggedIn !== false && (!a.acp || listedAcp(a));
	const anyAgentReady = () =>
		(state.agents || []).some(agentReady) ||
		(state.acpAgents || []).some((x) => !(state.agents || []).some((a) => a.id === x.id));
	function showAgentSetup() {
		const d = $('#dialog');
		let busy = null; // the agent whose command or test is running
		let note = '';
		const card = (a) => {
			const status = !a.installed
				? badge('Not installed')
				: a.loggedIn === false
					? badge('Sign in needed', 'amber')
					: a.test && !a.test.ok
						? badge('Test failed', 'red')
						: a.test?.ok
							? badge('Ready', 'green')
							: badge(a.loggedIn ? 'Signed in' : 'Installed', 'green');
			const off = busy ? 'disabled' : '';
			const buttons = !a.installed
				? `<button class="primary" data-setup="install" data-agent="${a.id}" ${off}>${icon('plus')}Install</button>`
				: `${a.loggedIn === false ? '' : `<button data-setup="test" data-agent="${a.id}" ${off}>${busy === a.id ? 'Testing…' : 'Test'}</button>`}<button class="${a.loggedIn === false ? 'primary' : ''}" data-setup="login" data-agent="${a.id}" ${off}>${a.loggedIn === false ? 'Sign in' : 'Sign in again'}</button>${a.acp && !listedAcp(a) ? `<button class="primary" data-setup="add" data-agent="${a.id}" ${off}>${icon('plus')}Use in threads</button>` : ''}`;
			const detail = a.test
				? `${a.test.ok ? 'Test passed' : 'Test failed'}: ${a.test.message}`
				: a.installed
					? a.version
					: a.acp
						? `Joins threads over ACP (${a.acp})`
						: '';
			return `<div class="connection-row agent-setup-row"><div><b>${esc(a.name)}</b> <small class="agent-by">${esc(a.by)}</small><small>${esc(detail)}</small></div><div class="agent-setup-actions">${status}${buttons}</div></div>`;
		};
		const draw = () => {
			d.querySelector('#agent-cards').innerHTML = (state.agents || []).map(card).join('');
			d.querySelector('#agent-setup-note').textContent = note;
		};
		const reload = async () => {
			try {
				state.agents = await api('agents');
			} catch (e) {
				toast(e.message, 'error');
			}
			draw();
		};
		const addAcp = async (a) => {
			if (listedAcp(a)) return;
			const lines = (state.acpAgents || []).map((x) => `${x.name}: ${x.command}`);
			state.acpAgents = (
				await api('acp-agents', { agents: [...lines, `${a.name}: ${a.acp}`].join('\n') })
			).agents;
		};
		const test = async (a) => {
			busy = a.id;
			note = `Testing ${a.name}. This can take up to a minute.`;
			draw();
			try {
				const result = await api('agent-test', { agent: a.id });
				if (result.ok && a.acp) await addAcp(a);
				note = result.ok
					? `${a.name} works. Open a folder and start a thread with it.`
					: `${a.name} didn't work: ${result.message}`;
			} catch (e) {
				note = e.message;
			}
			busy = null;
			await reload();
		};
		// Install runs sign-in next, and sign-in runs the test, so one click walks through all three.
		const run = (a, step) => {
			busy = a.id;
			note = step === 'install' ? `Installing ${a.name}…` : a.loginNote;
			d.querySelector('#setup-terminal').hidden = false;
			d.querySelector('#setup-terminal-title').textContent =
				`${step === 'install' ? 'Installing' : 'Signing in to'} ${a.name}`;
			draw();
			openTerminal({
				agent: a.id,
				step,
				done: async (code, error) => {
					busy = null;
					if (error) note = error;
					await reload();
					const now = state.agents.find((x) => x.id === a.id);
					if (!now?.installed) {
						note = `${a.name} didn't install. The terminal above shows why.`;
						draw();
					} else if (step === 'install') {
						if (a.acp) await addAcp(now);
						if (now.loggedIn === true) await test(now);
						else run(now, 'login');
					} else if (now.loggedIn === false) {
						note = `${a.name} still isn't signed in. Try Sign in again.`;
						draw();
					} else await test(now);
				}
			});
		};
		d.innerHTML = `<div class="modal-title"><h2>Set up AI agents</h2><button class="square" data-close aria-label="Close">×</button></div><p>Workbench works with the AI agents installed on this computer. Pick one or more and press <b>Install</b>: Workbench installs it, opens its sign-in, then checks it answers. You need an account with the company that makes it.</p><div id="agent-cards"></div><p id="agent-setup-note" class="agent-setup-note" role="status"></p><section id="setup-terminal" class="panel run-terminal" hidden><div class="panel-heading"><h3>${icon('terminal')}<span id="setup-terminal-title"></span></h3></div><div id="setup-terminal-slot" class="terminal-slot"></div></section><div class="modal-footer"><button type="button" data-close>Done</button></div>`;
		draw();
		// Settings opens this in the same dialog, already open.
		if (!d.open) d.showModal();
		reload();
		d.addEventListener(
			'close',
			() => {
				d.onclick = null;
				if (terminal.workspace === SETUP) disposeTerminal();
			},
			{ once: true }
		);
		d.onclick = async (event) => {
			const b = event.target.closest('[data-setup], [data-close]');
			if (!b) return;
			if (b.dataset.close !== undefined) return d.close();
			const a = state.agents.find((x) => x.id === b.dataset.agent);
			if (!a || busy) return;
			if (b.dataset.setup === 'test') return test(a);
			if (b.dataset.setup === 'add') {
				try {
					await addAcp(a);
					note = `${a.name} can now join threads.`;
				} catch (e) {
					note = e.message;
				}
				return draw();
			}
			run(a, b.dataset.setup);
		};
	}
	async function createWorkspace(input) {
		const w = await api('workspaces', input);
		workspaceId = w.id;
		chatId = null;
		tab = 'overview';
		localStorage.setItem('wrx.workspace', w.id);
	}
	function approveConfig(input, config) {
		modal(
			'Allow this repository to run commands?',
			"This repository's <code>.workbench.json</code> runs these on this computer as your user. You'll be asked again whenever it changes. Approve only if you trust this repository.",
			`<pre class="runtime-log">${esc(config.commands.map(([label, text]) => `${label}:\n  ${text}`).join('\n\n') || 'No commands. It only copies files and sets env values.')}</pre>`,
			'Approve and create',
			() => createWorkspace({ ...input, trustConfigHash: config.hash })
		);
	}
	async function databaseAction(action, snapshot) {
		await api('workspace-database', { workspaceId, action, snapshot });
		await refresh();
	}
	async function commitAndPush(wid, message) {
		const result = await api('commit', { workspaceId: wid, message });
		toast(
			result.pushed
				? `Committed and pushed: ${message.split('\n')[0]}`
				: `Committed, but not pushed: ${result.reason}`,
			result.pushed ? 'success' : 'error'
		);
		if (wid === workspaceId) await actions.diff();
		else render();
	}
	const KEEP_OPEN = Symbol('keep dialog open');
	function modal(title, description, fields, submit, handler) {
		const d = $('#dialog');
		d.innerHTML = `<form id="modal-form"><div class="modal-title"><h2>${title}</h2><button type="button" class="square" data-close aria-label="Close">×</button></div><p>${description}</p>${fields}<div id="modal-error" class="error" role="alert"></div><div class="modal-footer"><button type="button" data-close>Cancel</button><button class="primary">${submit}${icon('arrow')}</button></div></form>`;
		if (!d.open) d.showModal();
		$('#modal-form').onsubmit = async (event) => {
			event.preventDefault();
			const button = event.submitter;
			button.disabled = true;
			try {
				const form = new FormData(event.target);
				if ((await handler(Object.fromEntries(form), form)) === KEEP_OPEN) return;
				d.close();
				await refresh();
			} catch (e) {
				$('#modal-error').textContent = e.message;
			} finally {
				button.disabled = false;
			}
		};
	}
	const field = (label, name, placeholder = '', value = '') =>
		`<label>${label}<input name="${name}" placeholder="${placeholder}" value="${esc(value)}" required></label>`;
	const select = (label, name, options) =>
		`<label>${label}<select name="${name}">${options}</select></label>`;
	async function reviewerSettingsDialog() {
		const [{ reviewers, voice }, catalog] = await Promise.all([
			api('external-reviews', { action: 'settings' }),
			api('models').catch(() => ({}))
		]);
		const models = catalog.claude || [];
		const modelFields = (role, model) => {
			const custom = !!model && !models.some((option) => option.value === model);
			const options = [
				{ value: '', label: 'CLI default' },
				...models,
				{ value: '__custom__', label: 'Custom model…' }
			]
				.map(
					(option) =>
						`<option value="${esc(option.value)}" ${option.value === (custom ? '__custom__' : model) ? 'selected' : ''}>${esc(option.label)}</option>`
				)
				.join('');
			return `${select('Model', `${role}Model`, options)}<label data-custom-model="${esc(role)}" ${custom ? '' : 'hidden'}>Custom model<input name="${esc(role)}CustomModel" value="${esc(custom ? model : '')}" placeholder="Model ID, such as a Bedrock inference profile"></label>`;
		};
		const reviewerFields = reviewers
			.map(
				({ role, model, persona }) =>
					`<fieldset class="reviewer-settings"><legend>${esc(role)}</legend>${modelFields(role, model)}<label>Persona<textarea name="${esc(role)}Persona" rows="8">${esc(persona)}</textarea></label><button type="button" class="text-button" data-persona-default="${esc(role)}">Restore default persona</button></fieldset>`
			)
			.join('');
		const voiceField = `<fieldset class="reviewer-settings"><legend>Your voice</legend>${modelFields('voice', voice.model)}<label>How you write<textarea name="voicePersona" rows="8" placeholder="Describe how you write reviews, or paste a few of your own comments. Leave blank to post the reviewers' wording.">${esc(voice.persona)}</textarea></label></fieldset>`;
		modal(
			'Reviewers',
			'Changes apply from the next review. The review method, safety rules and output format stay fixed, so results can still be read. Your voice rewords what both reviewers found before you post it.',
			reviewerFields + voiceField,
			'Save',
			async (body) => {
				const saved = {};
				for (const { role } of [...reviewers, { role: 'voice' }]) {
					const custom = body[`${role}Model`] === '__custom__';
					const model = custom ? body[`${role}CustomModel`]?.trim() : body[`${role}Model`];
					if (custom && !model) throw new Error(`Enter a custom model ID for the ${role}`);
					saved[role] = { model, persona: body[`${role}Persona`] };
				}
				await api('external-reviews', { action: 'save-settings', reviewers: saved });
			}
		);
		const form = $('#modal-form');
		for (const { role, defaultPersona } of [...reviewers, { role: 'voice' }]) {
			form.elements[`${role}Model`].onchange = (event) => {
				form.querySelector(`[data-custom-model="${role}"]`).hidden =
					event.target.value !== '__custom__';
			};
			if (!defaultPersona) continue;
			form.querySelector(`[data-persona-default="${role}"]`).onclick = () => {
				form.elements[`${role}Persona`].value = defaultPersona;
			};
		}
	}
	// Project memory for the current workspace: its own facts and the project-wide ones. The human
	// deletes, pins, and sets scope here; agents only add facts (and delete with write access).
	async function memoryDialog() {
		const w = current();
		if (!w) return;
		const d = $('#dialog');
		const draw = (facts, error = '') => {
			const row = (f) => {
				const flags = [
					f.pinned ? 'pinned' : '',
					f.replacedBy ? `replaced by #${f.replacedBy}` : '',
					f.replaces ? `replaces #${f.replaces}` : '',
					f.conflictsWith ? `conflicts with #${f.conflictsWith}` : '',
					f.possiblyStale ? `possibly stale: ${f.possiblyStale.join(', ')} changed` : ''
				].filter(Boolean);
				return `<li class="memory-fact${f.replacedBy ? ' replaced' : ''}"><div class="memory-meta">#${f.id} · ${esc(f.type)} · ${esc(f.confidence)} · ${f.scope === 'project' ? 'project-wide' : 'this worktree'} · ${esc(new Date(f.createdAt).toLocaleDateString())}${f.source.by ? ` · @${esc(f.source.by)}` : ''}${f.source.thread ? ` in “${esc(f.source.thread)}”` : ''}</div><p>${esc(f.text)}</p>${f.files.length ? `<div class="memory-files">${f.files.map((x) => `<code>${esc(x)}</code>`).join(' ')}</div>` : ''}${flags.length ? `<div class="memory-flags">${flags.map(esc).join(' · ')}</div>` : ''}<div class="memory-actions"><button type="button" class="text-button" data-memory="pin" data-id="${f.id}" data-value="${f.pinned ? '' : '1'}">${f.pinned ? 'Unpin' : 'Pin'}</button><button type="button" class="text-button" data-memory="scope" data-id="${f.id}" data-value="${f.scope === 'project' ? 'worktree' : 'project'}">${f.scope === 'project' ? 'Limit to this worktree' : 'Make project-wide'}</button><button type="button" class="text-button memory-delete" data-memory="delete" data-id="${f.id}">Delete</button></div></li>`;
			};
			d.innerHTML = `<form id="memory-form" class="memory-dialog"><div class="modal-title"><h2>Project memory</h2><button type="button" class="square" data-close aria-label="Close">×</button></div><p>Facts agents saved for later threads in <b>${esc(w.name)}</b>, plus project-wide ones. Facts you stated (instruction) are shown to agents as your standing instructions; the rest as context to check. Delete anything wrong or out of date.</p><fieldset class="task-done memory-add"><legend>Add a fact</legend><label>Fact <small>saved as your standing instruction</small><textarea name="text" rows="2" maxlength="500" placeholder="e.g. Never commit .env files; secrets live in 1Password."></textarea></label>${select(
				'Type',
				'type',
				[
					['convention', 'Convention'],
					['decision', 'Decision'],
					['preference', 'Preference'],
					['gotcha', 'Gotcha']
				]
					.map(([value, label]) => `<option value="${value}">${label}</option>`)
					.join('')
			)}<label class="check"><input type="checkbox" name="projectWide" checked> Project-wide <small>every worktree of this project sees it</small></label><div class="actions"><button type="button" data-memory="add">${icon('plus')}Add fact</button></div></fieldset>${facts.length ? `<ul class="memory-list">${facts.map(row).join('')}</ul>` : '<p class="memory-empty">Nothing remembered yet. Add a fact above, or ask an agent to remember something.</p>'}<div class="error" role="alert">${esc(error)}</div><div class="modal-footer">${facts.length ? '<button type="button" class="danger" data-memory="delete-all">Delete all…</button>' : ''}<button type="button" data-close>Close</button></div></form>`;
			if (!d.open) d.showModal();
			$('#memory-form').onsubmit = (event) => event.preventDefault();
			$('#memory-form').onclick = async (event) => {
				const b = event.target.closest('[data-memory]');
				if (!b) return;
				const action = b.dataset.memory;
				if (action === 'add') {
					const form = new FormData($('#memory-form'));
					b.disabled = true;
					try {
						await api('memory', {
							workspaceId: w.id,
							action,
							value: {
								text: form.get('text'),
								type: form.get('type'),
								projectWide: form.has('projectWide')
							}
						});
						draw((await api(`memory?workspaceId=${encodeURIComponent(w.id)}`)).facts);
					} catch (e) {
						// Keep what was typed: show the error without redrawing the form.
						$('#memory-form .error').textContent = e.message;
						b.disabled = false;
					}
					return;
				}
				if (action === 'delete-all') {
					const shared = facts.filter((f) => f.scope === 'project').length;
					confirmDanger(
						'Delete all memory?',
						`All ${facts.length} fact${facts.length === 1 ? '' : 's'} shown for <b>${esc(w.name)}</b> will be deleted${shared ? `, including ${shared} project-wide fact${shared === 1 ? '' : 's'} other worktrees also see` : ''}. This can't be undone.`,
						'Delete all',
						() => api('memory', { workspaceId: w.id, action })
					);
					return;
				}
				// One click arms Delete, a second within a few seconds deletes.
				if (action === 'delete' && !b.dataset.armed) {
					b.dataset.armed = '1';
					b.textContent = 'Confirm delete';
					setTimeout(() => {
						if (b.isConnected) {
							delete b.dataset.armed;
							b.textContent = 'Delete';
						}
					}, 4000);
					return;
				}
				b.disabled = true;
				try {
					await api('memory', {
						workspaceId: w.id,
						action,
						factId: Number(b.dataset.id),
						value: b.dataset.value
					});
					draw((await api(`memory?workspaceId=${encodeURIComponent(w.id)}`)).facts);
				} catch (e) {
					draw(facts, e.message);
				}
			};
		};
		try {
			draw((await api(`memory?workspaceId=${encodeURIComponent(w.id)}`)).facts);
		} catch (e) {
			toast(e.message, 'error');
		}
	}
	const actions = {
		memory: memoryDialog,
		'review-settings': reviewerSettingsDialog,
		'export-chat': () => {
			const a = document.createElement('a');
			a.href = `/api/wrx/chat-export?chat=${encodeURIComponent(chatId)}`;
			a.download = '';
			a.click();
		},
		'thread-filter': () => {
			if (threadFilters.has(chatId)) threadFilters.delete(chatId);
			else threadFilters.set(chatId, { text: '', changed: false });
			render();
			$('#thread-filter')?.focus();
		},
		'thread-filter-changed': () => {
			const f = threadFilters.get(chatId);
			f.changed = !f.changed;
			render();
		},
		'conversation-fullscreen': () => {
			const transcript = $('#transcript');
			const top = transcript?.scrollTop ?? 0;
			const atBottom = transcript && transcript.scrollHeight - top - transcript.clientHeight < 24;
			conversationFullscreen = !conversationFullscreen;
			render();
			const resized = $('#transcript');
			if (resized) resized.scrollTop = atBottom ? resized.scrollHeight : top;
			$('[data-action="conversation-fullscreen"]')?.focus({ preventScroll: true });
		},
		latest: async () => {
			focusMessage = null;
			scrolledMessage = null;
			await refresh();
		},
		earlier: async () => {
			const t = $('#transcript');
			const fromBottom = t ? t.scrollHeight - t.scrollTop : 0;
			historyLimits.set(chatId, (historyLimits.get(chatId) || HISTORY_PAGE) + HISTORY_PAGE * 2);
			await refresh();
			const after = $('#transcript');
			// Keep the message the reader was looking at in place as older ones appear above it.
			if (after) after.scrollTop = after.scrollHeight - fromBottom;
		},
		search: () => openSearch(),
		switcher: () => {
			const d = $('#switcher');
			patch(d, switcherHtml());
			if (!d.open) d.showModal();
		},
		'files-fullscreen': () => {
			filesFullscreen = !filesFullscreen;
			render();
		},
		'files-drawer': () => {
			const d = $('#files-drawer');
			patch(d, fileTreeHtml('file-query-drawer'));
			if (!d.open) d.showModal();
		},
		conversations: () => {
			const d = $('#conversations');
			patch(d, conversationsHtml());
			if (!d.open) d.showModal();
		},
		project: () => openProject(),
		workspace: async () => {
			const base = current().branch === 'detached HEAD' ? 'HEAD' : current().branch;
			// A config that can't be read is reported when the form is submitted.
			const config = await api('workspace-config', { projectId: project().id, base }).catch(
				() => null
			);
			modal(
				'Make room for a new idea',
				'Create a Git worktree from the current repository HEAD. The repository needs at least one commit.',
				`${field('Workspace name', 'name', 'e.g. Authentication refresh')}${field('Branch', 'branch', 'feat/auth-refresh')}<label class="check"><input type="checkbox" name="existingBranch"> This branch already exists</label>${field('Base branch or commit', 'base', 'main', base)}${
					config?.hasDatabase
						? select(
								'Database',
								'seed',
								['clone', 'blank']
									.map(
										(seed) =>
											`<option value="${seed}" ${seed === config.seed ? 'selected' : ''}>${seed === 'clone' ? 'Copy of the base database' : 'Blank, migrations only'}</option>`
									)
									.join('')
							)
						: ''
				}${select(
					'Dependency environment',
					'environmentId',
					`<option value="">No environment yet</option><option value="isolated">Create a dedicated VM</option>${state.environments
						.filter((e) => e.scope === 'shared')
						.map((e) => `<option value="${e.id}">Share: ${esc(e.name)}</option>`)
						.join('')}`
				)}`,
				'Create workspace',
				async (body) => {
					const input = {
						...body,
						projectId: project().id,
						existingBranch: body.existingBranch === 'on',
						isolated: body.environmentId === 'isolated',
						environmentId: body.environmentId === 'isolated' ? null : body.environmentId
					};
					const found = await api('workspace-config', input);
					if (found.found && !found.trusted) {
						approveConfig(input, found);
						return KEEP_OPEN;
					}
					await createWorkspace(input);
				}
			);
		},
		'workspace-delete': () => {
			const w = current();
			confirmDanger(
				'Delete workspace?',
				`<b>${esc(w.name)}</b> and its conversations and tasks will be removed. Its worktree at <code>${esc(w.path)}</code> is deleted from disk, along with its database, snapshots and any dedicated VM with that VM's data. This can't be undone. The branch <code>${esc(w.branch)}</code> stays in the repository. Uncommitted changes block deletion.`,
				'Delete workspace',
				async () => {
					const { warnings } = await api('workspace-delete', { workspaceId: w.id });
					for (const warning of warnings) toast(warning, 'error');
					workspaceId = null;
					chatId = null;
					localStorage.removeItem('wrx.workspace');
				}
			);
		},
		'setup-retry': async () => {
			await api('workspace-retry', { workspaceId });
			await refresh();
		},
		'db-snapshot': () => databaseAction('snapshot'),
		'db-refresh-base': () => databaseAction('refresh-base'),
		'db-reset': () =>
			confirmDanger(
				'Reset this database?',
				"This workspace's database is replaced with a fresh one from its seed, then migrated. Changes that aren't in a snapshot are lost, and running apps are disconnected.",
				'Reset database',
				() => api('workspace-database', { workspaceId, action: 'reset' })
			),
		chat: () => newChat(),
		'add-member': () => memberDialog(),
		mention: () => insertText('@'),
		slash: () => {
			const box = $('#message');
			box.value = '/';
			box.focus();
			drafts.set(chatId, box.value);
			updateMenu();
		},
		attach: () => $('#image-input')?.click(),
		'auto-handoff': () => setAutoHandoff(!state.chats.find((c) => c.id === chatId)?.autoHandoff),
		'auto-handoff-on': () => setAutoHandoff(true),
		dictate: () => toggleDictation(),
		'files-refresh': () => {
			files.rootsKey = null;
			files.dirs = new Map();
			files.results = null;
			files.query = '';
			if (files.selected) openFile(files.selected);
			else render();
		},
		'file-edit': () => startEdit(),
		'file-save': () => saveEdit(),
		'file-cancel': () => {
			if (leaveEdit()) render();
		},
		'comment-add': () => addComment(),
		'review-comment-post': () => reviewSendComment(false),
		'review-reply-post': () => reviewSendComment(true),
		'review-comment-cancel': () => {
			reviewPick = null;
			reviewReply = null;
			render();
		},
		'comment-cancel': () => {
			clearComments();
			render();
		},
		'md-mode': () => {
			files.source = !files.source;
			render();
		},
		'copy-file-path': async () => {
			await navigator.clipboard.writeText(agentPath(files.preview.path));
			toast('Path copied');
		},
		'mention-file': () => {
			const chats = state.chats.filter((c) => c.workspaceId === workspaceId);
			if (!chats.some((c) => c.id === chatId)) chatId = chats.at(-1).id;
			const draft = drafts.get(chatId) || '';
			drafts.set(
				chatId,
				`${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}\`${agentPath(files.preview.path)}\` `
			);
			tab = 'agents';
			render();
			$('#message')?.focus();
		},
		jump: () => {
			if (focusMessage) {
				void actions.latest();
				return;
			}
			const t = $('#transcript');
			t.scrollTop = t.scrollHeight;
		},
		cancel: async () => {
			await api('cancel', { chatId });
			await refresh();
		},
		tasks: () => {
			tab = 'tasks';
			render();
		},
		'runtime-view': () => {
			tab = 'runtime';
			render();
		},
		task: async () => {
			let picked = null;
			const wid = workspaceId;
			if (taskRuns.for !== wid) {
				const r = await tasksApi().catch(() => null);
				if (wid !== workspaceId) return;
				taskRuns.for = wid;
				taskRuns.repos = r?.repos ?? [];
				taskRuns.defaults = r?.defaults ?? taskRuns.defaults;
			}
			const { repos, defaults } = taskRuns;
			const repoField =
				repos.length > 1
					? `<fieldset class="task-repos"><legend>Repositories</legend><small>Each gets its own worktree and branch, and a PR if it changes.</small>${repos.map((r) => `<label class="check"><input type="checkbox" name="repoPaths" value="${esc(r.path)}"> ${esc(r.name)} <small>${esc(r.path)}</small></label>`).join('')}</fieldset>`
					: '';
			modal(
				'Add a task',
				'Say what needs doing. Tick Search Linear to find an issue as you type and link it.',
				`${field('What needs doing?', 'title', 'e.g. Add session expiry tests')}<label class="check"><input type="checkbox" id="linear-on" ${localStorage.getItem('wrx.taskLinear') === '1' ? 'checked' : ''}> Search Linear</label><div id="linear-results" class="linear-results"></div><label>Details<textarea name="body" rows="3" placeholder="Optional: the description, filled in from Linear"></textarea></label><label>Kickstart prompt <small>optional</small><textarea name="kickoff" rows="4" placeholder="A plan, a sharper definition, or how you want it done. Sent to the agents word for word."></textarea></label>${repoField}<fieldset class="task-done"><legend>Done when</legend><label class="check"><input type="radio" name="readyWhen" value="draft_pr" ${defaults.readyWhen === 'draft_pr' ? 'checked' : ''}> A draft PR is up</label><label class="check"><input type="radio" name="readyWhen" value="ci_green" ${defaults.readyWhen === 'ci_green' ? 'checked' : ''}> The PR is ready for review and CI passes</label><label class="check"><input type="checkbox" name="preReview" ${defaults.preReview ? 'checked' : ''}> Review before the PR (Integrator and Breaker)</label><label class="check"><input type="checkbox" name="skipPlan"> Skip plan approval: start building straight away</label></fieldset>`,
				'Add task',
				(body, form) =>
					api('tasks', {
						title: body.title,
						body: body.body,
						kickoff: body.kickoff,
						repoPaths: form.getAll('repoPaths'),
						readyWhen: body.readyWhen,
						preReview: form.has('preReview'),
						skipPlan: form.has('skipPlan'),
						workspaceId: wid,
						linear: picked
					})
			);
			const form = $('#modal-form');
			// form.title is the form's own title attribute, so look the fields up by name.
			const title = form.elements.namedItem('title');
			const toggle = $('#linear-on');
			const results = $('#linear-results');
			let hits = [];
			let timer;
			const search = () => {
				clearTimeout(timer);
				const term = title.value.trim();
				if (picked || !toggle.checked || !term) {
					if (!picked) results.innerHTML = '';
					return;
				}
				timer = setTimeout(async () => {
					try {
						({ issues: hits } = await tasksApi({ action: 'linear_search', term }));
						// Unticked or picked while the search ran.
						if (picked || !toggle.checked) return;
						results.innerHTML =
							hits
								.map(
									(h, i) =>
										`<button type="button" class="linear-hit" data-hit="${i}"><b>${esc(h.ref)}</b> ${esc(h.title)}<small>${esc(h.state)}</small></button>`
								)
								.join('') || '<small class="muted">No issues found.</small>';
					} catch (e) {
						results.innerHTML = `<small class="error">${esc(e.message)}</small>`;
					}
				}, 300);
			};
			title.oninput = search;
			toggle.onchange = () => {
				if (toggle.checked) localStorage.setItem('wrx.taskLinear', '1');
				else localStorage.removeItem('wrx.taskLinear');
				picked = null;
				search();
				title.focus();
			};
			results.onclick = (event) => {
				if (event.target.closest('[data-unlink]')) {
					picked = null;
					search();
					return title.focus();
				}
				const h = hits[event.target.closest('[data-hit]')?.dataset.hit];
				if (!h) return;
				picked = { id: h.id, ref: h.ref, url: h.url };
				title.value = h.title;
				form.elements.namedItem('body').value = h.description;
				results.innerHTML = `<small>Linked to <b>${esc(h.ref)}</b>. <button type="button" class="text-button" data-unlink>Unlink</button></small>`;
			};
		},
		diff: async () => {
			const wid = workspaceId,
				root = files.rootsWorkspace === wid ? files.root : '';
			const next = await api(
				`diff?workspaceId=${encodeURIComponent(wid)}${root ? `&root=${encodeURIComponent(root)}` : ''}`
			);
			// A checkout or workspace switch while this loaded has fetched its own.
			if (wid !== workspaceId || root !== (files.rootsWorkspace === wid ? files.root : '')) return;
			if (diff?.diff !== next.diff) changeComment = null;
			diff = { ...next, root };
			render();
		},
		// Always asks for the message. When the on-device model is ready it writes a suggestion into
		// the box to keep, edit or replace; anything typed first wins over the suggestion.
		commit: async () => {
			if (committing) return;
			const wid = workspaceId;
			committing = true;
			render();
			let context = null,
				ready = false;
			try {
				// The Changes tab's diff, plus the new files' first lines for the message writer.
				[context, ready] = await Promise.all([
					api(`commit-context?workspaceId=${wid}`),
					commitModelReady()
				]);
			} catch (e) {
				toast(e.message, 'error');
			} finally {
				committing = false;
				render();
			}
			if (!context || wid !== workspaceId) return;
			if (!context.status) return toast('Nothing to commit');
			const example = 'e.g. Add session expiry tests';
			modal(
				'Commit & push',
				'Commits every change in this workspace, including new files, and pushes the branch.',
				`<label>Commit message<textarea id="commit-message" name="message" rows="3" placeholder="${ready ? 'Liquid AI is writing a message…' : example}" required></textarea></label><p id="commit-note" class="muted">${ready ? 'Liquid AI is reading the changes on this device. Type your own to skip it.' : ''}</p>`,
				'Commit & push',
				({ message }) => commitAndPush(wid, message)
			);
			const box = $('#commit-message');
			box.focus();
			if (!ready) return;
			const stop = new AbortController();
			$('#dialog').addEventListener('close', () => stop.abort(), { once: true });
			const message = await generateCommitMessage(
				context.status,
				context.diff,
				context.untracked,
				stop.signal
			);
			if (stop.signal.aborted || !box.isConnected) return;
			const note = $('#commit-note');
			box.placeholder = example;
			if (box.value.trim()) note.textContent = '';
			else if (message) {
				box.value = message;
				box.select();
				note.textContent = 'Written by Liquid AI. Edit it or type over it before committing.';
			} else note.textContent = "Liquid AI couldn't write a message for these changes.";
		},
		environment: () =>
			modal(
				'Choose an environment',
				'A shared VM can serve multiple workspaces. An isolated VM belongs to this workspace alone.',
				select(
					'Environment',
					'choice',
					`<option value="new-isolated">New isolated VM · 2 CPU / 4 GB RAM</option><option value="new-shared">New shared VM · 2 CPU / 4 GB RAM</option><option value="">Detach environment</option>${state.environments
						.filter((e) => e.scope === 'shared' || e.workspaceId === workspaceId)
						.map((e) => `<option value="${e.id}">${esc(e.name)} (${e.scope})</option>`)
						.join('')}`
				),
				'Attach environment',
				async (body) => {
					let environmentId = body.choice;
					if (environmentId.startsWith('new-')) {
						const e = await api('environments', {
							name: `${project().name} / ${environmentId === 'new-shared' ? 'shared' : current().name}`,
							scope: environmentId === 'new-shared' ? 'shared' : 'isolated',
							workspaceId
						});
						environmentId = e.id;
					}
					await api('attach', { workspaceId, environmentId });
					tab = 'runtime';
				}
			),
		environments: () => {
			const d = $('#dialog');
			d.innerHTML = `<div class="modal-title"><h2>Environments</h2><button class="square" data-close aria-label="Close">×</button></div><p>Managed Colima dependency VMs across all projects.</p>${state.environments.map((e) => `<div class="connection-row"><div><b>${esc(e.name)}</b><small>${esc(e.profile)} · ${e.scope}</small></div>${badge(e.busy ? 'Working' : e.status)}${state.workspaces.some((w) => w.environmentId === e.id) ? '' : `<button class="square" data-delete-environment="${e.id}" title="Delete environment" aria-label="Delete environment ${esc(e.name)}">${icon('trash')}</button>`}</div>`).join('') || '<p>No environments yet. Attach one from a workspace.</p>'}`;
			if (!d.open) d.showModal();
			d.querySelectorAll('[data-delete-environment]').forEach(
				(b) =>
					(b.onclick = () => {
						const e = state.environments.find((x) => x.id === b.dataset.deleteEnvironment);
						confirmDanger(
							'Delete environment?',
							`<b>${esc(e.name)}</b> and its VM, including container images and volumes, will be deleted. This can't be undone.`,
							'Delete environment',
							() => api('environment-delete', { environmentId: e.id })
						);
					})
			);
		},
		computers: () => showComputers(),
		agents: () => showAgentSetup(),
		settings: () => {
			const d = $('#dialog');
			d.innerHTML = `<div class="modal-title"><h2>Settings</h2><button class="square" data-close aria-label="Close">×</button></div><h3>Global rules</h3><p>Every agent in every project gets these when a thread starts, Conductor's and Tasks' included. One rule per line. They're kept separate from project memory.</p><textarea id="setting-rules" rows="5" aria-label="Global rules" placeholder="e.g. Always update a PR's title and description when its content changes">${esc(state.rules || '')}</textarea><div class="actions"><button type="button" class="primary" id="setting-rules-save">Save rules</button></div><h3>ACP agents</h3><p>Other agents that speak the Agent Client Protocol, such as OpenCode or Gemini CLI, so they can join threads. One per line as <code>Name: command</code>. Pick a model per thread member if the agent offers a list over ACP, or set it in the agent's own config. ${ACP_ADVISORY}</p><textarea id="setting-acp" rows="3" aria-label="ACP agents" placeholder="OpenCode: opencode acp&#10;Gemini: gemini --acp">${esc((state.acpAgents || []).map((a) => `${a.name}: ${a.command}`).join('\n'))}</textarea><div class="actions"><button type="button" class="primary" id="setting-acp-save">Save agents</button></div><h3>Threads</h3><label class="check"><input type="checkbox" id="setting-export-thread"${localStorage.getItem('wrx.exportThread') === '1' ? ' checked' : ''}> Show the Export thread button in thread headers</label><label class="check"><input type="checkbox" id="setting-compact"${localStorage.getItem('wrx.compactMessages') === '1' ? ' checked' : ''}> Compact messages: avatar beside the name, text uses the full width</label><label class="check"><input type="checkbox" id="setting-notify"${localStorage.getItem('wrx.notify') === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted' ? ' checked' : ''}> Desktop notification when a thread finishes, fails or waits for you</label><h3>Local connections</h3><p>Workbench uses installed command line tools and their existing authentication. No API keys are stored by Workbench.</p><div class="actions"><button type="button" class="primary" data-action="agents">${icon('chat')}Set up agents</button></div>${Object.entries(
				state.tools
			)
				.map(
					([name, t]) =>
						`<div class="connection-row"><div><b>${esc(name)}</b><small>${esc(t.version || 'Install this tool and restart Workbench')}</small></div>${badge(t.available ? 'Installed' : 'Missing', t.available ? 'green' : '')}</div>`
				)
				.join(
					''
				)}<p>Set up agents installs Claude Code, Codex and ACP agents, signs in and tests each one.</p>`;
			d.showModal();
			d.querySelector('#setting-acp-save').onclick = async () => {
				try {
					state.acpAgents = (
						await api('acp-agents', { agents: d.querySelector('#setting-acp').value })
					).agents;
					toast('ACP agents saved. Pick one under Agent when you add an agent to a thread.');
				} catch (e) {
					toast(e.message, 'error');
				}
			};
			d.querySelector('#setting-rules-save').onclick = async () => {
				const rules = d.querySelector('#setting-rules').value;
				try {
					await api('rules', { rules });
					state.rules = rules.trim();
					toast('Global rules saved. New threads, and agents starting a fresh session, get them.');
				} catch (e) {
					toast(e.message, 'error');
				}
			};
			// Asks the browser for permission on this click.
			d.querySelector('#setting-notify').onchange = async (event) => {
				localStorage.removeItem('wrx.notify');
				if (!event.target.checked) return;
				event.target.checked = false;
				if (typeof Notification === 'undefined')
					return toast('This browser has no desktop notifications.', 'error');
				if ((await Notification.requestPermission()) !== 'granted')
					return toast(
						'Notifications are blocked for this site. Allow them in the browser to turn this on.',
						'error'
					);
				event.target.checked = true;
				localStorage.setItem('wrx.notify', '1');
			};
			d.querySelector('#setting-export-thread').onchange = (event) => {
				if (event.target.checked) localStorage.setItem('wrx.exportThread', '1');
				else localStorage.removeItem('wrx.exportThread');
				render();
			};
			d.querySelector('#setting-compact').onchange = (event) => {
				if (event.target.checked) localStorage.setItem('wrx.compactMessages', '1');
				else localStorage.removeItem('wrx.compactMessages');
				render();
			};
		},
		'copy-path': async () => {
			await navigator.clipboard.writeText(current().path);
			toast('Workspace path copied');
		}
	};
	// Every dialog closes on its × (any [data-close]) or a click on the backdrop. The dialog's own
	// padding is also event.target === d, so test the pointer against its box instead. Both press
	// and release must land outside, so selecting text in a field and letting go outside keeps it.
	for (const d of root.querySelectorAll('#dialog, #switcher, #conversations, #files-drawer')) {
		const outside = (event) => {
			const r = d.getBoundingClientRect();
			return (
				event.clientX < r.left ||
				event.clientX > r.right ||
				event.clientY < r.top ||
				event.clientY > r.bottom
			);
		};
		let pressedOutside = false;
		on(d, 'pointerdown', (event) => (pressedOutside = event.target === d && outside(event)));
		on(d, 'click', (event) => {
			const fromBackdrop = pressedOutside && event.target === d && outside(event);
			pressedOutside = false;
			if (fromBackdrop || event.target.closest('[data-close]')) d.close();
		});
	}
	// The sheet closes (restoring focus to its trigger) before the root handler runs the chosen
	// workspace or action, so follow-up dialogs open on their own. Esc closes it natively.
	on($('#switcher'), 'click', (event) => {
		if (event.target.closest('[data-action], [data-workspace]')) $('#switcher').close();
	});
	// Picking or starting a conversation closes the drawer; deleting one keeps it open.
	on($('#conversations'), 'click', (event) => {
		if (event.target.closest('[data-action], [data-chat]')) $('#conversations').close();
	});
	// Opening a file closes the files drawer; expanding a folder or searching keeps it open.
	on($('#files-drawer'), 'click', (event) => {
		if (event.target.closest('[data-action], [data-file]')) $('#files-drawer').close();
	});
	on(root, 'keydown', (event) => {
		if (event.target.id !== 'file-comment-text') return;
		if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			addComment();
		} else if (event.key === 'Escape') {
			clearComments();
			render();
		}
	});
	// ⌘Enter posts a review line comment or reply; Escape drops it, then leaves a fullscreen review.
	on(root, 'keydown', (event) => {
		const box = ['review-comment-text', 'review-reply-text'].includes(event.target.id);
		if (box && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			reviewSendComment(event.target.id === 'review-reply-text');
		} else if (
			event.key === 'Escape' &&
			(box || (reviewFullscreen && !event.target.closest('input, textarea, select, dialog')))
		) {
			event.preventDefault();
			if (box) {
				reviewPick = null;
				reviewReply = null;
			} else reviewFullscreen = null;
			render();
		}
	});
	// Keyboard twin of clicking a review card's header, which has no toggle button of its own.
	on(root, 'keydown', (event) => {
		const head = event.target.closest?.('[data-review-head]');
		if (!head || event.target !== head || (event.key !== 'Enter' && event.key !== ' ')) return;
		event.preventDefault();
		toggleReviewCard(head.dataset.reviewHead);
	});
	on(root, 'click', async (event) => {
		const target = event.target.closest('button');
		// The empty part of a review card's header toggles it too; its link and buttons keep their jobs.
		const head = event.target.closest('[data-review-head]');
		if (!target && head && !event.target.closest('a'))
			return toggleReviewCard(head.dataset.reviewHead);
		const ln = event.target.closest('[data-ln-pick]');
		if (ln) return pickLine(Number(ln.dataset.lnPick), event.shiftKey);
		const rl = event.target.closest('[data-rl-pick]');
		if (rl) {
			const { item, path } = rl.dataset;
			const same = reviewPick?.itemId === item && reviewPick.path === path;
			reviewPick = {
				itemId: item,
				path,
				...pickRange(same ? reviewPick : null, Number(rl.dataset.rlPick), event.shiftKey)
			};
			reviewReply = null;
			render();
			return $('#review-comment-text')?.focus();
		}
		const row = event.target.closest('[data-dl-pick]');
		if (row) return pickChangeRow(Number(row.dataset.dlPick), event.shiftKey);
		// The task step menu closes on any click outside it.
		if (taskStepMenu && !event.target.closest('.task-step')) {
			taskStepMenu = null;
			render();
		}
		// The Files path picker closes on any click outside it.
		if (files.rootMenu && !event.target.closest('.file-root')) {
			files.rootMenu = false;
			render();
		}
		if (!target) return;
		try {
			if ('rootMenu' in target.dataset) {
				files.rootMenu = !files.rootMenu;
				if (files.rootMenu) files.rootsKey = null;
				return render();
			}
			if (target.dataset.fileRoot != null) {
				files.rootMenu = false;
				const v = target.dataset.fileRoot;
				if (v.startsWith('t:')) {
					const id = v.slice(2);
					// The open conversation is followed by default, so it keeps following when you switch.
					files.pick = id === chatId ? null : { thread: id };
					if (!followThread()) render();
				} else {
					files.pick = { root: v.slice(2) };
					setRoot(v.slice(2));
				}
				return;
			}
			if (target.dataset.action) await actions[target.dataset.action]?.();
			if (target.dataset.workspace) chooseWorkspace(target.dataset.workspace);
			if (target.dataset.dir !== undefined) {
				const dir = target.dataset.dir;
				files.open.has(dir) ? files.open.delete(dir) : files.open.add(dir);
				render();
			}
			if (target.dataset.file) openFile(target.dataset.file);
			if (target.dataset.fileLink)
				await openFileLink(target.dataset.fileLink, Number(target.dataset.line) || null);
			if (target.dataset.removeAttachment) {
				attachments.get(chatId)?.splice(Number(target.dataset.removeAttachment), 1);
				showAttachments();
			}
			if (target.dataset.chat) {
				if (target.dataset.chat !== chatId) stopDictation();
				chatId = target.dataset.chat;
				menu = null;
				tab = 'agents';
				render();
			}
			if (target.dataset.member) await editMember(target.dataset.member);
			if (target.dataset.deleteChat) deleteChat(target.dataset.deleteChat);
			if (target.dataset.deleteProject) deleteProject(target.dataset.deleteProject);
			if (target.dataset.menu) applyMenu(Number(target.dataset.menu));
			if (target.dataset.reply) insertText(`@${target.dataset.reply} `);
			// A short reference an agent opens with thread_read({ message }); the excerpt tells you which it is.
			if (target.dataset.citeMessage) {
				const c = state.chats.find((x) => x.id === chatId);
				const m = c?.messages.find((x) => x.id === target.dataset.citeMessage);
				if (m) {
					const who =
						m.role === 'user'
							? '@you'
							: m.role === 'agent'
								? `@${member(c, m.memberId)?.handle || 'agent'}`
								: 'Workbench';
					const text = m.text.replace(/\s+/g, ' ').trim();
					insertText(
						`[msg ${m.id.slice(0, 8)} ${who}: "${text.slice(0, 60)}${text.length > 60 ? '…' : ''}"] `
					);
				}
			}
			if (target.dataset.vote) {
				const c = state.chats.find((x) => x.id === chatId);
				const m = c?.messages.find((x) => x.id === target.dataset.voteMessage);
				const handle = m && member(c, m.memberId)?.handle;
				if (m)
					insertText(
						`${handle ? `@${handle} ` : ''}${target.dataset.vote === 'up' ? '👍 keep' : '👎 rejected'} [msg ${m.id.slice(0, 8)}]: `
					);
			}
			if (target.dataset.copyMessage) {
				const m = state.chats
					.find((c) => c.id === chatId)
					?.messages.find((x) => x.id === target.dataset.copyMessage);
				await navigator.clipboard.writeText(m?.text || '');
				toast('Message copied');
			}
			if (target.dataset.tab) {
				tab = target.dataset.tab;
				if (tab === 'run') reloadRunner();
				if (tab === 'files' || tab === 'changes') files.rootsKey = null;
				render();
				if (tab === 'changes') await actions.diff();
				if (tab === 'reviews') await loadExternalReviews();
			}
			if (target.dataset.reviewCancel) {
				target.disabled = true;
				await reviewAction({ action: 'cancel', reviewId: target.dataset.reviewCancel });
				toast('Review stopped');
			}
			if (target.dataset.reviewStart) {
				// Collapse it: progress shows in the badge, and the list stays short enough to scan.
				reviewOpen.delete(target.dataset.reviewStart);
				await reviewAction({ action: 'start', itemId: target.dataset.reviewStart });
				toast('Review started');
			}
			if (target.dataset.reviewDismiss !== undefined)
				await reviewAction({
					action: 'dismiss',
					reviewId: target.dataset.review,
					findingId: target.dataset.finding
				});
			if (target.dataset.reviewComment !== undefined)
				reviewCommentDialog(target.dataset.review, target.dataset.finding);
			if (target.dataset.reviewPreview) {
				const reviewId = target.dataset.reviewPreview;
				reviewPreview = {
					reviewId,
					...(await api('external-reviews', { action: 'preview', reviewId }))
				};
				render();
			}
			if (target.dataset.reviewPreviewClose !== undefined) {
				reviewPreview = null;
				render();
			}
			if (target.dataset.reviewApprove) reviewApproveDialog(target.dataset.reviewApprove);
			if (target.dataset.reviewReply) {
				reviewReply = {
					itemId: target.dataset.item,
					commentId: Number(target.dataset.reviewReply)
				};
				reviewPick = null;
				render();
				$('#review-reply-text')?.focus();
			}
			if (target.dataset.reviewFullscreen) {
				const id = target.dataset.reviewFullscreen;
				reviewFullscreen = reviewFullscreen === id ? null : id;
				if (reviewFullscreen) reviewOpen.add(id);
				render();
				$(`[data-review-fullscreen="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
			}
			if (target.dataset.reviewTab) {
				reviewTab.set(target.dataset.item, target.dataset.reviewTab);
				render();
			}
			if (target.dataset.reviewPost) {
				const posted = await api('external-reviews', {
					action: 'post',
					reviewId: target.dataset.reviewPost
				});
				reviewPreview = null;
				await loadExternalReviews();
				toast(posted.url ? 'Posted to GitHub' : 'Posted');
			}
			if (target.dataset.automationAdd !== undefined) automationDialog();
			if (target.dataset.automationEdit)
				automationDialog(state.automations.find((a) => a.id === target.dataset.automationEdit));
			if (target.dataset.automationOpen) {
				const id = target.dataset.automationOpen;
				automations.opened = automations.opened === id ? null : id;
				automations.selected = null;
				render();
			}
			if (target.dataset.automationSelect) {
				automations.selected = target.dataset.automationSelect;
				render();
			}
			if (target.dataset.automationRunDelete || target.dataset.automationRunClear) {
				const r = await api('automation-run-delete', {
					id: target.dataset.automationRunClear || target.dataset.automation,
					runId: target.dataset.automationRunDelete
				});
				automations.runs = r.runs;
				automations.selected = null;
				render();
			}
			if (target.dataset.automationRun) {
				const id = target.dataset.automationRun;
				automations.startedAt = Date.now();
				await api('automation-run', { id });
				automations.opened = id;
				automations.selected = null;
				await refresh();
			}
			if (target.dataset.automationStop && Date.now() - automations.startedAt > 1500) {
				await api('automation-stop', { id: target.dataset.automationStop });
				await refresh();
			}
			if (target.dataset.automationToggle) {
				const a = state.automations.find((x) => x.id === target.dataset.automationToggle);
				await api('automation', { ...a, automationId: a.id, enabled: !a.enabled });
				await refresh();
			}
			if (target.dataset.automationDelete) {
				const a = state.automations.find((x) => x.id === target.dataset.automationDelete);
				confirmDanger(
					'Remove this automation?',
					`<b>${esc(a?.name ?? 'This automation')}</b> stops running and its run history is deleted. Threads it started stay.`,
					'Remove automation',
					() => api('automation-delete', { id: a.id })
				);
			}
			if (target.dataset.taskStart) {
				const taskId = target.dataset.taskStart;
				const repos = taskRuns.for === workspaceId ? taskRuns.repos : [];
				const task = state.tasks.find((t) => t.id === taskId);
				// A folder of repositories and none picked when the task was added: choose them now.
				if (!task?.run && !task?.repoPaths?.length && repos.length > 1)
					modal(
						'Start this task',
						'Agents get a new worktree of each repository you choose, and a PR for each one they change.',
						`<fieldset class="task-repos"><legend>Repositories</legend>${repos.map((r) => `<label class="check"><input type="checkbox" name="repoPaths" value="${esc(r.path)}"> ${esc(r.name)} <small>${esc(r.path)}</small></label>`).join('')}</fieldset>`,
						'Start',
						(body, form) => {
							const repoPaths = form.getAll('repoPaths');
							if (!repoPaths.length) throw new Error('Choose at least one repository');
							return tasksApi({ action: 'start', taskId, repoPaths });
						}
					);
				else {
					await tasksApi({ action: 'start', taskId });
					toast('Agents started');
					await refresh();
				}
			}
			if (target.dataset.taskStepMenu) {
				const id = target.dataset.taskStepMenu;
				taskStepMenu = taskStepMenu === id ? null : id;
				return render();
			}
			if (target.dataset.taskStep) {
				taskStepMenu = null;
				await api('task-status', { id: target.dataset.taskStep, step: target.dataset.step });
				return await refresh();
			}
			if (target.dataset.taskDelete) {
				const taskId = target.dataset.taskDelete;
				const task = state.tasks.find((t) => t.id === taskId);
				confirmDanger(
					'Delete task?',
					`<b>${esc(task?.title ?? 'This task')}</b> is removed from the board.${task?.run ? ' Its thread, worktrees and PRs stay.' : ''}`,
					'Delete task',
					() => tasksApi({ action: 'delete', taskId })
				);
			}
			if (target.dataset.taskApprove) {
				await tasksApi({ action: 'approve', taskId: target.dataset.taskApprove });
				await refresh();
			}
			if (target.dataset.taskBack) {
				const taskId = target.dataset.taskBack;
				modal(
					'Send back to the agents',
					'Your note goes to the task thread.',
					'<label>Note<textarea name="note" rows="4" required></textarea></label>',
					'Send',
					(body) => tasksApi({ action: 'send_back', taskId, note: body.note })
				);
			}
			if (target.dataset.restore) {
				const snapshot = target.dataset.restore;
				confirmDanger(
					'Restore this snapshot?',
					"This workspace's database is replaced with the snapshot. Changes made since then are lost, and running apps are disconnected.",
					'Restore snapshot',
					() => api('workspace-database', { workspaceId, action: 'restore', snapshot })
				);
			}
			// One branch only: a refresh patches this same button in place, so Run has become Stop by the
			// time it returns, and a separate check would then stop the run it just started.
			if (target.dataset.runStart) {
				const run = await api('run-start', {
					workspaceId,
					taskId: target.dataset.runStart,
					variantId: target.dataset.runVariant
				});
				runner.opened.add(run.taskId);
				runner.selected.delete(run.taskId);
				await refresh();
			} else if (target.dataset.terminalOpen !== undefined) {
				await openTerminal();
			} else if (target.dataset.terminalClose !== undefined) {
				await closeTerminal();
			} else if (target.dataset.terminalHide !== undefined) {
				disposeTerminal();
				render();
			} else if (target.dataset.runCommandAdd !== undefined) {
				commandDialog();
			} else if (target.dataset.runCommandEdit) {
				commandDialog(runner.tasks.find((t) => t.id === target.dataset.runCommandEdit));
			} else if (target.dataset.runCommandDelete) {
				const commandId = target.dataset.runCommandDelete;
				confirmDanger(
					'Remove this command?',
					'It and its variants are removed for every workspace in this project. Past runs stay until you delete them.',
					'Remove command',
					async () => {
						await api('run-command-delete', { workspaceId, commandId });
						await loadRunTasks();
					}
				);
			} else if (target.dataset.runVariantAdd) {
				variantDialog(runner.tasks.find((t) => t.id === target.dataset.runVariantAdd));
			} else if (target.dataset.runVariantEdit) {
				const task = runner.tasks.find((t) => t.id === target.dataset.runTask);
				variantDialog(
					task,
					task.variants.find((v) => v.id === target.dataset.runVariantEdit)
				);
			} else if (target.dataset.runVariantDelete) {
				const variantId = target.dataset.runVariantDelete;
				confirmDanger(
					'Remove this variant?',
					'Its saved flags and env values are removed for every workspace in this project. Past runs stay until you delete them.',
					'Remove variant',
					async () => {
						await api('run-variant-delete', { workspaceId, variantId });
						await loadRunTasks();
					}
				);
			} else if (target.dataset.runToggle) {
				const taskId = target.dataset.runToggle;
				if (!runner.opened.delete(taskId)) runner.opened.add(taskId);
				render();
			} else if (target.dataset.runStop) {
				await api('run-stop', { runId: target.dataset.runStop });
				await refresh();
			} else if (target.dataset.runDelete) {
				await api('run-delete', { runId: target.dataset.runDelete });
				await refresh();
			} else if (target.dataset.runClear !== undefined) {
				await api('run-clear', { workspaceId });
				await refresh();
			} else if (target.dataset.runSelect) {
				runner.selected.set(target.dataset.runTask, target.dataset.runSelect);
				render();
			} else if (target.dataset.runRefresh !== undefined) await loadRunTasks();
			else if (target.dataset.runtime) {
				await api('runtime', {
					environmentId: env().id,
					workspaceId,
					action: target.dataset.runtime
				});
				await refresh();
			}
		} catch (e) {
			toast(e.message, 'error');
		}
	});
	on(
		root,
		'toggle',
		(event) => {
			const key = event.target.dataset?.open;
			if (key) event.target.open ? openKeys.add(key) : openKeys.delete(key);
			if (key?.startsWith('rdiff:')) render();
			const { turnFile: file, turnChat: chatId, turnMessage: messageId } = event.target.dataset;
			if (file != null && event.target.open && !turnDiffs.has(`${messageId}\0${file}`)) {
				const done = (d) => {
					turnDiffs.set(`${messageId}\0${file}`, d);
					messageCache.delete(`${chatId}:${messageId}`); // its key doesn't cover the fetched diff
					render();
				};
				render(); // shows Loading… while it fetches
				api(`turn-diff?${new URLSearchParams({ chatId, messageId, file })}`)
					.then((r) => done(r.diff || 'No changes in this file.'))
					.catch((e) => done({ error: e.message }));
			}
		},
		true
	);
	on(
		root,
		'scroll',
		(event) => {
			if (event.target.id === 'transcript') {
				const t = event.target;
				$('.jump')?.classList.toggle('hidden', t.scrollHeight - t.scrollTop - t.clientHeight < 80);
			}
		},
		true
	);
	on(root, 'click', (event) => {
		if (event.target.id === 'message') updateMenu();
	});
	on(root, 'input', (event) => {
		if (event.target.classList.contains('file-query')) searchWorkspaceFiles(event.target.value);
	});
	on(root, 'keydown', (event) => {
		if (
			event.target.classList.contains('file-query') &&
			event.key === 'Enter' &&
			files.results?.length
		) {
			event.preventDefault();
			if ($('#files-drawer').open) $('#files-drawer').close();
			openFile(files.results[0].path);
		}
		if (event.target.id === 'thread-filter' && event.key === 'Escape') {
			event.preventDefault();
			threadFilters.delete(chatId);
			render();
			$('#message')?.focus();
		}
		if (event.target.classList.contains('file-query') && event.key === 'Escape' && files.query) {
			event.preventDefault();
			event.target.value = '';
			searchWorkspaceFiles('');
		}
	});
	on(root, 'input', (event) => {
		if (event.target.id === 'thread-filter') {
			threadFilters.get(chatId).text = event.target.value;
			render();
		}
		if (event.target.id === 'message') {
			drafts.set(chatId, event.target.value);
			updateMenu();
		}
	});
	on(root, 'submit', async (event) => {
		if (event.target.id !== 'message-form') return;
		event.preventDefault();
		if (voice.session) await voice.session.stop(); // flush the phrase in flight into the box first
		const message = $('#message');
		const text = message.value;
		const pending = attachments.get(chatId) || [];
		if (!text.trim() && !pending.length) return;
		try {
			if (text.startsWith('/') && !text.startsWith('//')) {
				if (!(await slashCommand(text)))
					throw new Error(`Unknown command ${text.split(/\s/)[0]}. Type / to see them.`);
			} else {
				await api('turn', {
					chatId,
					text: text.replace(/^\/\//, '/'),
					attachments: pending.map(({ name, type, data }) => ({ name, type, data }))
				});
				attachments.delete(chatId);
			}
			$('#message').value = '';
			menu = null;
			drafts.delete(chatId);
			await refresh();
		} catch (e) {
			toast(e.message, 'error');
		}
	});
	on(root, 'change', (event) => {
		if (event.target.id === 'image-input') {
			addFiles([...event.target.files]).catch((e) => toast(e.message, 'error'));
			event.target.value = '';
		}
	});
	on(root, 'paste', (event) => {
		if (event.target.id !== 'message') return;
		const files = [...(event.clipboardData?.files || [])];
		if (!files.length) return;
		event.preventDefault();
		addFiles(files).catch((e) => toast(e.message, 'error'));
	});
	// Files dropped anywhere outside a conversation must not navigate the page away.
	const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
	on(root, 'dragover', (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		const main = chatId && event.target.closest?.('.conversation-main');
		event.dataTransfer.dropEffect = main ? 'copy' : 'none';
		main?.classList.add('dropping');
	});
	on(root, 'dragleave', (event) => {
		const main = event.target.closest?.('.conversation-main');
		if (main && !main.contains(event.relatedTarget)) main.classList.remove('dropping');
	});
	on(root, 'drop', (event) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		const main = event.target.closest?.('.conversation-main');
		if (!main || !chatId) return;
		main.classList.remove('dropping');
		addFiles([...event.dataTransfer.files]).catch((e) => toast(e.message, 'error'));
	});
	on(document, 'keydown', (event) => {
		if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === 'KeyM' && $('#mic')) {
			event.preventDefault();
			toggleDictation();
			return;
		}
		if (event.target.id !== 'message' || event.isComposing) return;
		const box = event.target;
		const chat = state.chats.find((c) => c.id === chatId);
		if (menu?.items.length) {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				menu.index =
					(menu.index + (event.key === 'ArrowDown' ? 1 : -1) + menu.items.length) %
					menu.items.length;
				$('#composer-menu').innerHTML = menuView();
				return;
			}
			if (
				event.key === 'Tab' ||
				(event.key === 'Enter' &&
					!event.shiftKey &&
					(menu.type === 'mention' || box.value.trim() !== menu.items[menu.index].value))
			) {
				event.preventDefault();
				applyMenu();
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				menu = null;
				$('#composer-menu').innerHTML = '';
				return;
			}
		}
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			$('#message-form').requestSubmit();
			return;
		}
		if (event.key === 'Escape' && voice.session) {
			event.preventDefault();
			stopDictation();
			return;
		}
		if (event.key === 'Escape' && chat?.members.some((m) => m.status !== 'idle')) {
			event.preventDefault();
			actions.cancel().catch((e) => toast(e.message, 'error'));
			return;
		}
		if (event.key === 'ArrowUp' && !box.value) {
			const last = chat?.messages.findLast((m) => m.role === 'user');
			if (last) {
				event.preventDefault();
				box.value = last.text;
				drafts.set(chatId, box.value);
				updateMenu();
			}
		}
	});
	async function registerProject(directory) {
		const p = await api('projects', { path: directory });
		await refresh();
		chooseWorkspace(state.workspaces.find((w) => w.projectId === p.id).id);
	}
	async function openProject() {
		if (state.remote) return folderDialog();
		const native = window.webkit?.messageHandlers?.chooseProject;
		const result = native ? await native.postMessage({}) : await api('pick-directory', {});
		if (result.unavailable) return folderDialog();
		if (result.path) await registerProject(result.path);
	}
	async function folderDialog(start) {
		const d = $('#dialog');
		let generation = 0;
		async function browse(directory) {
			const request = ++generation;
			const listing = await api(
				`directories${directory ? `?path=${encodeURIComponent(directory)}` : ''}`
			);
			if (request !== generation) return;
			d.innerHTML = `<div class="modal-title"><h2>Open a project</h2><button class="square" data-close aria-label="Close">×</button></div><p>Choose a folder or repository on <b>${esc(state.machine?.name || 'this computer')}</b>.</p><div class="folder-toolbar"><button id="folder-home">Home</button><button id="folder-up" ${listing.parent ? '' : 'disabled'}>↑ Parent folder</button></div><div class="folder-location" aria-label="Current folder">${esc(listing.path)}</div><div class="folder-list" role="list" aria-label="Folders">${listing.directories.map((entry) => `<button class="folder-entry" data-folder="${esc(entry.path)}" role="listitem">${icon('box')}<span>${esc(entry.name)}</span>${icon('chevron')}</button>`).join('') || '<p class="folder-empty">No subfolders</p>'}</div><div id="folder-error" class="error" role="alert"></div><div class="modal-footer folder-footer"><span>${listing.repository ? 'Git repository' : 'Folder'}</span><button data-close>Cancel</button><button id="folder-open" class="primary">Open Project ${icon('arrow')}</button></div>`;
			if (!d.open) d.showModal();
			const navigate = (dir) =>
				browse(dir).catch((e) => {
					$('#folder-error').textContent = e.message;
				});
			d.querySelectorAll('[data-folder]').forEach(
				(button) => (button.onclick = () => navigate(button.dataset.folder))
			);
			$('#folder-home').onclick = () => navigate(listing.home);
			$('#folder-up').onclick = () => navigate(listing.parent);
			$('#folder-open').onclick = async (event) => {
				const button = event.currentTarget;
				button.disabled = true;
				try {
					await registerProject(listing.path);
					d.close();
				} catch (e) {
					$('#folder-error').textContent = e.message;
					button.disabled = false;
				}
			};
		}
		await browse(start);
	}
	async function showComputers() {
		const info = await api('network');
		const d = $('#dialog');
		let saved = [];
		try {
			saved = JSON.parse(localStorage.getItem('wrx.computers') || '[]');
		} catch {}
		d.innerHTML = `<div class="modal-title"><h2>Your computers</h2><button class="square" data-close aria-label="Close">×</button></div><p>Working on <b>${esc(info.machine.name)}</b>. Every action runs on the computer serving Corpus.</p><div class="network-status">${badge(info.urls.length ? 'Reachable on the network' : 'Local access only', info.urls.length ? 'green' : '')}${info.urls.length ? `<p>Open one of these addresses on your other laptop and sign in to Corpus:</p>${info.urls.map((url) => `<div class="host-url"><code>${esc(url)}</code><button data-copy="${esc(url)}">Copy</button></div>`).join('')}<small>Only reachable if Corpus listens on the network (for example <code>vite dev --host</code>).</small>` : ''}</div><h3>Connect to another computer</h3><form id="computer-form"><label>Corpus address<input name="url" placeholder="https://192.168.1.20:2222" required type="url"></label><button class="primary">Connect ${icon('arrow')}</button><div class="error" id="computer-error" role="alert"></div></form>${saved.length ? `<div class="saved-computers">${saved.map((url) => `<button data-connect="${esc(url)}">${icon('terminal')}${esc(url)}</button>`).join('')}</div>` : ''}`;
		if (!d.open) d.showModal();
		async function copy(text) {
			try {
				await navigator.clipboard.writeText(text);
				toast('Copied');
			} catch {
				toast('Select and copy the value above');
			}
		}
		d.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => copy(b.dataset.copy)));
		function connect(value) {
			const url = new URL(value);
			if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
				throw new Error('Use a Corpus address, without credentials');
			localStorage.setItem(
				'wrx.computers',
				JSON.stringify([...new Set([url.origin, ...saved])].slice(0, 10))
			);
			location.assign(`${url.origin}/workbench`);
		}
		$('#computer-form').onsubmit = (event) => {
			event.preventDefault();
			try {
				connect(new FormData(event.target).get('url'));
			} catch (e) {
				$('#computer-error').textContent = e.message;
			}
		};
		d.querySelectorAll('[data-connect]').forEach(
			(b) =>
				(b.onclick = () => {
					try {
						connect(b.dataset.connect);
					} catch (e) {
						toast(e.message, 'error');
					}
				})
		);
	}
	// Live updates: the host pushes `change` events; refreshes are coalesced. EventSource reconnects on
	// its own, and every (re)open refreshes so changes made while disconnected show up.
	function watch() {
		events = new EventSource('/api/wrx/events');
		// A change that lands while a refresh is in flight re-runs it once afterwards, so the
		// last update of a run is never dropped.
		let again = false;
		const soon = () => {
			if (loading) {
				again = true;
				return;
			}
			loading = true;
			setTimeout(async () => {
				try {
					await refresh();
				} catch {}
				loading = false;
				if (again) {
					again = false;
					soon();
				}
			}, 300);
		};
		events.addEventListener('change', soon);
		events.addEventListener('open', soon);
	}
	// Deep links from Corpus (dashboard tasks, ⌘K search):
	// /workbench?workspace=<id>&tab=<tab>&chat=<id>, ?review=<PR item id> or ?dialog=environments
	function applyLink(params) {
		focusMessage = params.get('message');
		scrolledMessage = null;
		const ws = params.get('workspace');
		if (ws && ws !== workspaceId) {
			stopDictation();
			workspaceId = ws;
			chatId = null;
			diff = null;
			tab = 'overview';
			localStorage.setItem('wrx.workspace', ws);
		}
		if (
			['overview', 'agents', 'files', 'tasks', 'automations', 'reviews', 'run', 'runtime'].includes(
				params.get('tab')
			)
		) {
			tab = params.get('tab');
			if (tab === 'run') reloadRunner();
		}
		// From an automation's notification: show its runs.
		if (params.get('automation')) {
			tab = 'automations';
			automations.opened = params.get('automation');
			automations.selected = null;
		}
		// From a "Needs you" review toast: open that review's card.
		if (params.get('review')) {
			tab = 'reviews';
			reviewOpen.add(params.get('review'));
			if (state) void loadExternalReviews().catch(() => {});
		}
		if (params.get('chat')) {
			if (params.get('chat') !== chatId) stopDictation();
			chatId = params.get('chat');
			tab = 'agents';
			menu = null;
		}
		if (!state) return;
		if (focusMessage) void refresh().catch((e) => toast(e.message, 'error'));
		else render();
		if (params.get('dialog') === 'environments') actions.environments();
	}
	// Reloads in the background what a resumed Files tab shows, keeping it on screen meanwhile.
	function refreshFiles() {
		const wid = fileScope();
		files.rootsKey = null;
		for (const dir of files.dirs.keys()) loadDir(dir);
		const file = files.selected;
		if (!file) return;
		api(`file?${fileQuery()}&path=${encodeURIComponent(file)}`)
			.then((preview) => {
				if (files.workspace === wid && files.selected === file) {
					files.preview = preview;
					render();
				}
			})
			.catch(() => {});
	}
	async function boot() {
		const params = new URLSearchParams(location.search);
		if (resume) {
			({ state, chatId, tab } = resume);
			workspaceId = resume.workspaceId ?? workspaceId;
			// Requests still pending belonged to the last visit; a hidden tree is loaded fresh when shown.
			Object.assign(files, resume.files, { pending: new Set() });
			if (tab !== 'files') files.dirs = new Map();
			resume = null;
		}
		const resumed = !!state;
		if (resumed && tab === 'run') reloadRunner();
		// Renders the resumed state at once (a deep link in the URL still wins).
		applyLink(params);
		// What entering these tabs loads, as a click on the tab would.
		if (resumed && tab === 'files' && files.workspace === fileScope()) refreshFiles();
		if (resumed && tab === 'changes') void actions.diff().catch(() => {});
		if (resumed && tab === 'reviews') void loadExternalReviews().catch(() => {});
		await refresh();
		if (params.get('dialog') === 'environments') actions.environments();
		watch();
	}
	boot().catch((e) => {
		$('#app').textContent = `Unable to load the workbench: ${e.message}`;
	});
	const destroy = () => {
		destroyed = true;
		if (state) resume = { state, workspaceId, chatId, tab, files: { ...files } };
		events?.close();
		disposeTerminal();
		stopDictation();
		for (const off of listeners) off();
	};
	// The page calls this when Corpus navigates to /workbench?… while the workbench is already open.
	destroy.navigate = applyLink;
	// Hooks for the Svelte projects sidebar.
	destroy.chooseWorkspace = chooseWorkspace;
	destroy.action = (name) => actions[name]?.();
	destroy.deleteProject = deleteProject;
	return destroy;
}
