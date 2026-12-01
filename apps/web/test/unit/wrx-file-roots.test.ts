// @ts-nocheck — core.js is plain JS.
import { describe, expect, it } from 'vitest';
import { activeRoot, editedPath } from '../../src/lib/server/wrx/core.js';

describe('editedPath', () => {
	it('takes the file from editing tools only', () => {
		expect(editedPath('Edit', { file_path: '/a/x.js' })).toBe('/a/x.js');
		expect(editedPath('Write', { file_path: 'rel/y.js' })).toBe('rel/y.js');
		expect(editedPath('NotebookEdit', { notebook_path: '/n.ipynb' })).toBe('/n.ipynb');
		expect(editedPath('Read', { file_path: '/a/x.js' })).toBeNull();
		expect(editedPath('Bash', { command: 'ls' })).toBeNull();
	});
	it('takes the first path of a Codex file change', () => {
		expect(editedPath('file_change', { changes: [{ path: '/w/z.ts' }, { path: '/w/q.ts' }] })).toBe(
			'/w/z.ts'
		);
	});
});

describe('activeRoot', () => {
	const roots = ['/repo', '/wt/feature', '/repo/nested-wt'];
	const msg = (...paths) => ({ blocks: paths.map((p) => ({ kind: 'tool', path: p })) });
	it('picks the checkout of the latest edit', () => {
		const messages = [msg('/repo/a.js'), msg('/wt/feature/b.js', '/repo/c.js'), { blocks: [] }];
		expect(activeRoot(messages, roots)).toBe('/repo');
		expect(activeRoot([msg('/repo/c.js', '/wt/feature/b.js')], roots)).toBe('/wt/feature');
	});
	it('prefers the most specific root and ignores paths outside every root', () => {
		expect(activeRoot([msg('/repo/nested-wt/x.js')], roots)).toBe('/repo/nested-wt');
		expect(activeRoot([msg('/elsewhere/x.js')], roots)).toBeNull();
		expect(activeRoot([msg('/repository/x.js')], roots)).toBeNull();
		expect(activeRoot([], roots)).toBeNull();
	});
});
