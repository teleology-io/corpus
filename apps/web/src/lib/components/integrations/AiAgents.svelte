<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { Plus, SquareTerminal } from '@lucide/svelte';
	import { toast } from '#lib/stores/toast.svelte.js';

	/**
	 * AI agents for Workbench threads: install, sign in and test each CLI (server/wrx/agent-setup.js),
	 * the ACP agents list and the installed command line tools. Install and sign-in run in a
	 * terminal on this page, through the same /api/wrx terminal routes as Workbench's Run tab.
	 */
	type Agent = {
		id: string;
		name: string;
		by: string;
		acp?: string;
		installed: boolean;
		loggedIn: boolean | null;
		version?: string;
		loginNote: string;
		test: { ok: boolean; message: string } | null;
	};
	type AcpAgent = { id: string; name: string; command: string };
	type Tool = { available: boolean; version?: string };

	// The server only runs AGENTS' own install and sign-in commands on this terminal id.
	const SETUP = 'agent-setup';

	let agents = $state<Agent[]>([]);
	let acpAgents = $state<AcpAgent[]>([]);
	let tools = $state<Record<string, Tool>>({});
	let acpText = $state('');
	let busy = $state<string | null>(null);
	let note = $state('');
	let terminalTitle = $state('');
	let slot = $state<HTMLDivElement>();
	let source: EventSource | null = null;
	let xterm: import('@xterm/xterm').Terminal | null = null;
	let observers: { disconnect(): void }[] = [];

	async function api(route: string, body?: unknown) {
		const res = await fetch(`/api/wrx/${route}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.error || data.message || 'Request failed');
		return data;
	}

	const listedAcp = (a: Agent) => acpAgents.some((x) => x.id === a.id);

	async function reload() {
		try {
			agents = await api('agents');
		} catch (e) {
			toast((e as Error).message, { tone: 'error' });
		}
	}

	async function addAcp(a: Agent) {
		if (listedAcp(a)) return;
		const lines = acpAgents.map((x) => `${x.name}: ${x.command}`);
		acpAgents = (await api('acp-agents', { agents: [...lines, `${a.name}: ${a.acp}`].join('\n') }))
			.agents;
		acpText = acpAgents.map((x) => `${x.name}: ${x.command}`).join('\n');
	}

	async function test(a: Agent) {
		busy = a.id;
		note = `Testing ${a.name}. This can take up to a minute.`;
		try {
			const result = await api('agent-test', { agent: a.id });
			if (result.ok && a.acp) await addAcp(a);
			note = result.ok
				? `${a.name} works. Open a folder in Workbench and start a thread with it.`
				: `${a.name} didn't work: ${result.message}`;
		} catch (e) {
			note = (e as Error).message;
		}
		busy = null;
		await reload();
	}

	function closeTerminal() {
		source?.close();
		source = null;
		for (const o of observers) o.disconnect();
		observers = [];
		xterm?.dispose();
		xterm = null;
	}

	// Install runs sign-in next, and sign-in runs the test, so one click walks through all three.
	async function run(a: Agent, step: 'install' | 'login') {
		closeTerminal();
		busy = a.id;
		note = step === 'install' ? `Installing ${a.name}…` : a.loginNote;
		terminalTitle = `${step === 'install' ? 'Installing' : 'Signing in to'} ${a.name}`;
		const done = async (error?: string) => {
			busy = null;
			if (error) note = error;
			await reload();
			const now = agents.find((x) => x.id === a.id);
			if (!now?.installed) note = `${a.name} didn't install. The terminal below shows why.`;
			else if (step === 'install') {
				if (a.acp) await addAcp(now);
				if (now.loggedIn === true) await test(now);
				else run(now, 'login');
			} else if (now.loggedIn === false)
				note = `${a.name} still isn't signed in. Try Sign in again.`;
			else await test(now);
		};
		try {
			const [{ Terminal }, { FitAddon }] = await Promise.all([
				import('@xterm/xterm'),
				import('@xterm/addon-fit'),
				import('@xterm/xterm/css/xterm.css')
			]);
			// Light and dark match Workbench's terminal (TERMINAL_THEMES in wrx/app.js).
			const theme = () =>
				document.documentElement.classList.contains('dark')
					? { background: '#16181d', foreground: '#e6e6e6', cursor: '#e6e6e6' }
					: { background: '#fbfbfc', foreground: '#1f2328', cursor: '#1f2328' };
			const term = new Terminal({
				cursorBlink: true,
				fontFamily: "'SFMono-Regular', Menlo, Consolas, monospace",
				fontSize: 12,
				scrollback: 5000,
				theme: theme()
			});
			const fit = new FitAddon();
			term.loadAddon(fit);
			xterm = term;
			if (!slot) return;
			term.open(slot);
			fit.fit();
			let queue = '';
			let sending = false;
			term.onData(async (data) => {
				queue += data;
				if (sending) return;
				sending = true;
				while (queue && xterm === term) {
					const chunk = queue;
					queue = '';
					await api('terminal-input', { workspaceId: SETUP, data: chunk }).catch(() => {});
				}
				sending = false;
			});
			term.onResize(({ cols, rows }) =>
				api('terminal-resize', { workspaceId: SETUP, cols, rows }).catch(() => {})
			);
			const resize = new ResizeObserver(() => {
				try {
					fit.fit();
				} catch {
					// Not laid out yet; the next resize fits it.
				}
			});
			resize.observe(slot);
			const themeWatch = new MutationObserver(() => (term.options.theme = theme()));
			themeWatch.observe(document.documentElement, {
				attributes: true,
				attributeFilter: ['class']
			});
			observers = [resize, themeWatch];
			await api('terminal-open', {
				workspaceId: SETUP,
				cols: term.cols,
				rows: term.rows,
				agent: a.id,
				step
			});
			if (xterm !== term) return;
			const s = new EventSource(`/api/wrx/terminal-stream?workspaceId=${SETUP}`);
			source = s;
			s.addEventListener('reset', () => term.reset());
			s.addEventListener('data', (event) => term.write(JSON.parse(event.data)));
			s.addEventListener('exit', (event) => {
				s.close();
				if (source !== s) return;
				const code = JSON.parse(event.data || '{}').exitCode ?? null;
				term.write(
					`\r\n\x1b[2m[${code ? `Stopped with exit code ${code}` : 'Finished'}]\x1b[0m\r\n`
				);
				done();
			});
			term.focus();
		} catch (e) {
			done((e as Error).message);
		}
	}

	async function saveAcp() {
		try {
			acpAgents = (await api('acp-agents', { agents: acpText })).agents;
			toast('ACP agents saved. Pick one under Agent when you add an agent to a thread.');
		} catch (e) {
			toast((e as Error).message, { tone: 'error' });
		}
	}

	onMount(async () => {
		try {
			const state = await api('state');
			acpAgents = state.acpAgents || [];
			tools = state.tools || {};
			agents = state.agents || [];
			acpText = acpAgents.map((x) => `${x.name}: ${x.command}`).join('\n');
		} catch (e) {
			toast((e as Error).message, { tone: 'error' });
		}
		reload();
	});
	onDestroy(() => {
		closeTerminal();
		if (terminalTitle) api('terminal-close', { workspaceId: SETUP }).catch(() => {});
	});
</script>

<section id="ai-agents">
	<h2 class="text-lg font-semibold">AI agents</h2>
	<p class="mb-4 text-sm text-muted">
		Workbench threads use the AI agents installed on this computer. Press <b>Install</b>: it
		installs the agent, opens its sign-in, then checks it answers. You need an account with the
		company that makes it.
	</p>
	<div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
		{#each agents as a (a.id)}
			<div class="flex flex-col card p-5">
				<p class="flex items-center gap-2 font-semibold">
					{a.name}
					{#if !a.installed}<span class="chip bg-canvas text-muted">Not installed</span>
					{:else if a.loggedIn === false}<span class="chip bg-amber-50 text-amber-800"
							>Sign in needed</span
						>
					{:else if a.test && !a.test.ok}<span class="chip bg-red-50 text-red-700">Test failed</span
						>
					{:else}<span class="chip bg-emerald-50 text-emerald-700"
							><span class="size-1.5 rounded-full bg-emerald-500"></span>{a.test?.ok
								? 'Ready'
								: a.loggedIn
									? 'Signed in'
									: 'Installed'}</span
						>{/if}
				</p>
				<p class="mt-0.5 text-xs text-muted">{a.by}</p>
				<p class="mt-3 flex-1 text-xs break-words text-muted">
					{a.test
						? `${a.test.ok ? 'Test passed' : 'Test failed'}: ${a.test.message}`
						: a.installed
							? a.version
							: a.acp
								? `Joins threads over ACP (${a.acp})`
								: ''}
				</p>
				<div class="mt-4 flex gap-2">
					{#if !a.installed}
						<button
							class="btn-primary h-8 flex-1 text-xs"
							disabled={!!busy}
							onclick={() => run(a, 'install')}><Plus class="size-3.5" />Install</button
						>
					{:else}
						{#if a.loggedIn !== false}
							<button
								class="btn-outline h-8 flex-1 text-xs"
								disabled={!!busy}
								onclick={() => test(a)}>{busy === a.id ? 'Testing…' : 'Test'}</button
							>
						{/if}
						<button
							class="{a.loggedIn === false ? 'btn-primary' : 'btn-outline'} h-8 flex-1 text-xs"
							disabled={!!busy}
							onclick={() => run(a, 'login')}
							>{a.loggedIn === false ? 'Sign in' : 'Sign in again'}</button
						>
						{#if a.acp && !listedAcp(a)}
							<button
								class="btn-primary h-8 flex-1 text-xs"
								disabled={!!busy}
								onclick={async () => {
									try {
										await addAcp(a);
										note = `${a.name} can now join threads.`;
									} catch (e) {
										note = (e as Error).message;
									}
								}}><Plus class="size-3.5" />Use in threads</button
							>
						{/if}
					{/if}
				</div>
			</div>
		{/each}
	</div>
	{#if note}<p class="mt-3 text-sm text-muted" role="status">{note}</p>{/if}
	<div class="mt-4 overflow-hidden card" hidden={!terminalTitle}>
		<p class="flex items-center gap-2 border-b border-line px-4 py-2.5 text-sm font-semibold">
			<SquareTerminal class="size-4 text-muted" />{terminalTitle}
		</p>
		<div
			bind:this={slot}
			class="h-[min(320px,45dvh)] bg-[#fbfbfc] py-2 pr-1 pl-2.5 dark:bg-[#16181d]"
		></div>
	</div>

	<div class="mt-4 grid gap-4 md:grid-cols-2">
		<div class="card p-5">
			<p class="font-semibold">ACP agents</p>
			<p class="mt-0.5 mb-3 text-xs text-muted">
				Other agents that speak the Agent Client Protocol, such as OpenCode or Gemini CLI, so they
				can join threads. One per line as <code>Name: command</code>. Pick a model per thread member
				if the agent offers a list over ACP, or set it in the agent's own config. Workbench can't
				confine ACP agents: an agent may act without asking, and it can write outside the thread's
				checkouts.
			</p>
			<textarea
				bind:value={acpText}
				rows="3"
				aria-label="ACP agents"
				placeholder="OpenCode: opencode acp&#10;Gemini: gemini --acp"
				class="w-full rounded-lg border border-line bg-surface p-3 font-mono text-xs"></textarea>
			<button class="mt-3 btn-primary h-8 text-xs" onclick={saveAcp}>Save agents</button>
		</div>
		<div class="card p-5">
			<p class="font-semibold">Command line tools</p>
			<p class="mt-0.5 mb-3 text-xs text-muted">
				Workbench uses the tools installed here and their existing sign-ins. No API keys are stored.
			</p>
			<ul class="space-y-2 text-xs">
				{#each Object.entries(tools) as [name, t] (name)}
					<li class="flex items-center gap-2">
						<span class="font-medium">{name}</span>
						<span class="min-w-0 flex-1 truncate text-muted"
							>{t.version || 'Install this tool and restart Corpus'}</span
						>
						{#if t.available}<span class="chip bg-emerald-50 text-emerald-700">Installed</span>
						{:else}<span class="chip bg-canvas text-muted">Missing</span>{/if}
					</li>
				{/each}
			</ul>
		</div>
	</div>
</section>
