import { afterEach, describe, expect, it, vi } from 'vitest';

// Unit tests run without the Svelte compiler, so the store's `$state` rune is a plain value here.
(globalThis as unknown as { $state: <T>(v: T) => T }).$state = (v) => v;
const { dismiss, dismissAll, toast, toasts } = await import('../../src/lib/stores/toast.svelte.js');

afterEach(() => {
	for (const t of [...toasts]) dismiss(t.id);
	vi.useRealTimers();
});

describe('toast store', () => {
	it('keeps a sticky toast past the timeout and replaces it by key', () => {
		vi.useFakeTimers();
		toast('a: finished', { key: 'wrx-inbox:a', sticky: true });
		vi.advanceTimersByTime(60_000);
		expect(toasts.map((t) => t.title)).toEqual(['a: finished']);
		toast('a: failed', { key: 'wrx-inbox:a', sticky: true, tone: 'error' });
		expect(toasts.map((t) => t.title)).toEqual(['a: failed']);
	});

	it('runs ondismiss only when the human dismisses it', () => {
		const ondismiss = vi.fn();
		toast('a', { key: 'a', sticky: true, ondismiss });
		dismiss(toasts[0].id);
		expect(ondismiss).not.toHaveBeenCalled();
		toast('a', { key: 'a', sticky: true, ondismiss });
		toast('b', { key: 'b', sticky: true, ondismiss });
		dismissAll();
		expect(ondismiss).toHaveBeenCalledTimes(2);
		expect(toasts).toHaveLength(0);
	});
});
