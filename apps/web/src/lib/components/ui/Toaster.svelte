<script lang="ts">
	import { linkTarget } from '#lib/links.js';
	import { fly } from 'svelte/transition';
	import { Bell, CircleCheck, CircleAlert, X } from '@lucide/svelte';
	import { dismiss, dismissAll, toasts } from '#lib/stores/toast.svelte.js';

	// Sticky toasts pile up, so they sit as a deck: the newest in front with the edges of up to two
	// more peeking above it. Hovering or focusing the deck fans every toast out, with Clear all
	// under the newest so it's in reach without scrolling.
	const GAP = 8;
	const PEEK = 8;
	const SHOWN = 3;
	let open = $state(false);
	// Each toast's natural height, measured from its content.
	let heights = $state<Record<number, number>>({});
	let scroller = $state<HTMLDivElement>();
	const n = $derived(toasts.length);
	const front = $derived(heights[toasts.at(-1)?.id ?? -1] ?? 0);
	// How far each toast's bottom sits above the deck's bottom, by toast id.
	const lift = $derived.by(() => {
		const out: Record<number, number> = {};
		let y = 0;
		for (let k = 0; k < n; k++) {
			const t = toasts[n - 1 - k]!;
			out[t.id] = open ? y : Math.min(k, SHOWN - 1) * PEEK;
			y += (heights[t.id] ?? 0) + GAP;
		}
		return out;
	});
	const height = $derived(
		open
			? toasts.reduce((sum, t) => sum + (heights[t.id] ?? 0) + GAP, -GAP)
			: front + Math.min(n - 1, SHOWN - 1) * PEEK
	);
	// Fanned out past the screen height, start at the newest.
	$effect(() => {
		if (open && scroller) scroller.scrollTop = scroller.scrollHeight;
	});
	$effect(() => {
		if (!n) open = false;
	});
</script>

{#if n}
	<div class="pointer-events-none fixed right-2 bottom-2 z-[60] w-84 p-2">
		<div
			role="region"
			aria-label="Notifications"
			class="pointer-events-auto flex max-h-[calc(100dvh-1rem)] flex-col"
			onmouseenter={() => (open = true)}
			onmouseleave={() => (open = false)}
			onfocusin={() => (open = true)}
			onfocusout={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) open = false;
			}}
		>
			<div bind:this={scroller} class="min-h-0 scrollbar-thin overflow-x-hidden overflow-y-auto">
				<div
					class="relative transition-[height] duration-200"
					style:height="{height}px"
					ontransitionend={(e) => {
						// The deck grows over the transition, so scroll to the newest again once it's done.
						if (open && e.target === e.currentTarget && scroller)
							scroller.scrollTop = scroller.scrollHeight;
					}}
				>
					{#each toasts as t, i (t.id)}
						{@const k = n - 1 - i}
						<div
							class="absolute inset-x-0 bottom-0 origin-top transition-[transform,opacity] duration-200"
							style:z-index={i + 1}
							style:transform="translateY(-{lift[t.id] ?? 0}px) scale({open
								? 1
								: 1 - Math.min(k, SHOWN - 1) * 0.05})"
							style:opacity={!open && k >= SHOWN ? 0 : 1}
							aria-hidden={!open && k > 0}
						>
							<div
								transition:fly={{ x: 24, duration: 180 }}
								class="overflow-hidden rounded-xl border border-line bg-surface shadow-pop"
								style:height={!open && k > 0 ? `${front}px` : null}
								role="status"
							>
								<div
									bind:offsetHeight={heights[t.id]}
									class="flex items-start gap-3 p-3 transition-opacity duration-200"
									class:opacity-0={!open && k > 0}
								>
									<span
										class="mt-0.5 shrink-0 {t.tone === 'error'
											? 'text-red-500'
											: t.tone === 'success'
												? 'text-emerald-500'
												: 'text-primary-500'}"
									>
										{#if t.tone === 'error'}<CircleAlert
												class="size-4"
											/>{:else if t.tone === 'success'}<CircleCheck class="size-4" />{:else}<Bell
												class="size-4"
											/>{/if}
									</span>
									<div class="min-w-0 flex-1">
										{#if t.href}
											<a
												href={t.href}
												{...linkTarget(t.href)}
												class="text-sm font-semibold text-ink hover:underline"
												onclick={() => dismiss(t.id)}>{t.title}</a
											>
										{:else}
											<p class="text-sm font-semibold text-ink">{t.title}</p>
										{/if}
										{#if t.body}<p class="mt-0.5 text-xs text-muted">{t.body}</p>{/if}
									</div>
									<button
										class="text-gray-400 hover:text-ink"
										onclick={() => dismiss(t.id, true)}
										aria-label="Dismiss"
									>
										<X class="size-3.5" />
									</button>
								</div>
							</div>
						</div>
					{/each}
				</div>
			</div>
			<!-- Outside the scroll area, so it stays in view however many notifications there are. -->
			{#if open && n > 1}
				<div class="flex shrink-0 justify-end pt-2">
					<button
						class="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-muted shadow-pop hover:text-ink"
						onclick={dismissAll}
					>
						Clear all
					</button>
				</div>
			{/if}
		</div>
	</div>
{/if}
