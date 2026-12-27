<script lang="ts">
	import { Check, Bot, ArrowUpRight } from '@lucide/svelte';
	import type { WorkbenchTaskDTO } from '#lib/types.js';

	// Conductor tickets: done and in-flight state come from the board, so there's nothing to tick here.
	let { tasks }: { tasks: WorkbenchTaskDTO[] } = $props();
</script>

<p
	class="mt-4 mb-1 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-gray-400 uppercase"
>
	<Bot class="size-3.5" /> Tickets
</p>
<ul class="divide-y divide-line/70">
	{#each tasks as t (t.id)}
		{@const done = t.status === 'done'}
		<li class="group flex items-center gap-3 py-2.5">
			<span
				class="flex size-5 shrink-0 items-center justify-center rounded-md border-2 {done
					? 'border-primary-500 bg-primary-500 text-white'
					: 'border-gray-300'}"
			>
				{#if done}<Check class="size-3" strokeWidth={3} />{/if}
			</span>
			<div class="min-w-0 flex-1">
				<p class="truncate text-sm {done ? 'text-gray-400 line-through' : 'text-ink'}">{t.title}</p>
				<p class="flex items-center gap-1.5 truncate text-[11px] text-muted">
					{#if t.status === 'doing'}<span class="font-medium text-amber-600">Agents on it</span
						>{/if}
					<span class="truncate">{t.project ?? ''}</span>
				</p>
			</div>
			<a
				href={t.url ?? '/conductor'}
				class="text-muted opacity-0 group-hover:opacity-100 hover:text-ink pointer-coarse:opacity-100"
				aria-label="Open ticket"
				title="Open ticket"><ArrowUpRight class="size-3.5" /></a
			>
		</li>
	{/each}
</ul>
