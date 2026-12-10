import { marked, type Token, type Tokens } from 'marked';
import * as Y from 'yjs';

type Marks = Record<string, Record<string, unknown>>;
type Run = { text: string; marks: Marks };

const decode = (s: string) =>
	s
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&');

function inline(tokens: Token[] = [], marks: Marks = {}): Run[] {
	return tokens.flatMap((t): Run[] => {
		switch (t.type) {
			case 'strong':
				return inline(t.tokens, { ...marks, bold: {} });
			case 'em':
				return inline(t.tokens, { ...marks, italic: {} });
			case 'del':
				return inline(t.tokens, { ...marks, strike: {} });
			case 'codespan':
				// The editor's code mark excludes every other mark.
				return [{ text: decode(t.text), marks: { code: {} } }];
			case 'link':
				return inline(
					t.tokens,
					/^(https?:|mailto:|\/(?!\/))/i.test(t.href) ? { ...marks, link: { href: t.href } } : marks
				);
			case 'br':
				return [{ text: ' ', marks }];
			case 'text':
				if (t.tokens) return inline(t.tokens, marks);
		}
		return [{ text: decode('text' in t ? String(t.text) : t.raw), marks }];
	});
}

function block(name: string, children: (Y.XmlElement | Y.XmlText)[], attrs: object = {}) {
	const el = new Y.XmlElement(name);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string);
	el.insert(0, children);
	return el;
}

function text(runs: Run[]) {
	const t = new Y.XmlText();
	let at = 0;
	for (const r of runs) {
		if (!r.text) continue;
		// Explicit attributes: an empty object stops a run inheriting the previous run's marks.
		t.insert(at, r.text, r.marks);
		at += r.text.length;
	}
	return t;
}

const paragraph = (runs: Run[]) => block('paragraph', [text(runs)]);

function list(t: Tokens.List): Y.XmlElement {
	const tasks = t.items.length > 0 && t.items.every((i) => i.task);
	return block(
		tasks ? 'taskList' : t.ordered ? 'orderedList' : 'bulletList',
		t.items.map((i) => {
			const inner = blocks(i.tokens);
			// List items must open with a paragraph.
			if (inner[0]?.nodeName !== 'paragraph') inner.unshift(paragraph([]));
			return tasks ? block('taskItem', inner, { checked: !!i.checked }) : block('listItem', inner);
		}),
		t.ordered && !tasks ? { start: Number(t.start) || 1 } : {}
	);
}

function blocks(tokens: Token[]): Y.XmlElement[] {
	return tokens.flatMap((t): Y.XmlElement[] => {
		switch (t.type) {
			case 'space':
			case 'def':
			case 'checkbox':
				return [];
			case 'heading':
				return [block('heading', [text(inline(t.tokens))], { level: t.depth })];
			case 'list':
				return [list(t as Tokens.List)];
			case 'blockquote': {
				const inner = blocks(t.tokens ?? []);
				return [block('blockquote', inner.length ? inner : [paragraph([])])];
			}
			case 'hr':
				return [block('horizontalRule', [])];
			case 'code':
				return [
					block(
						'codeBlock',
						[text([{ text: t.text, marks: {} }])],
						t.lang ? { language: t.lang } : {}
					)
				];
			case 'paragraph':
			case 'text': {
				// A paragraph of only images becomes image blocks, as the editor stores them.
				const parts = t.tokens?.filter((x) => !(x.type === 'text' && !x.raw.trim()));
				if (parts?.length && parts.every((x) => x.type === 'image'))
					return (parts as Tokens.Image[])
						.filter((x) => /^(https?:|\/(?!\/))/i.test(x.href))
						.map((x) =>
							block('image', [], x.text ? { src: x.href, alt: x.text } : { src: x.href })
						);
				return [paragraph(t.tokens ? inline(t.tokens) : [{ text: decode(t.text), marks: {} }])];
			}
			case 'table': {
				const table = t as Tokens.Table;
				const row = (cells: Tokens.TableCell[], kind: string) =>
					block(
						'tableRow',
						cells.map((c) => block(kind, [paragraph(inline(c.tokens))]))
					);
				return [
					block('table', [
						row(table.header, 'tableHeader'),
						...table.rows.map((r) => row(r, 'tableCell'))
					])
				];
			}
			default:
				return [paragraph([{ text: t.raw.trim(), marks: {} }])];
		}
	});
}

/** Markdown as the note editor's stored Yjs state, plus its plain text for search. */
export function noteDocument(markdown: string) {
	const tokens = marked.lexer(markdown);
	const doc = new Y.Doc();
	const content = blocks(tokens);
	if (content.length) doc.getXmlFragment('default').insert(0, content);
	const lines: string[] = [];
	const walk = (node: Y.XmlElement | Y.XmlText) => {
		if (node instanceof Y.XmlText) {
			lines.push(
				node
					.toDelta()
					.map((d: { insert: unknown }) => String(d.insert))
					.join('')
			);
		} else for (const c of node.toArray()) walk(c as Y.XmlElement | Y.XmlText);
	};
	for (const el of doc.getXmlFragment('default').toArray()) walk(el as Y.XmlElement);
	const ydoc = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return { ydoc, contentText: lines.filter(Boolean).join('\n').slice(0, 100_000) };
}

function inlineMarkdown(el: Y.XmlElement): string {
	return el
		.toArray()
		.map((c) => {
			if (c instanceof Y.XmlText)
				return c
					.toDelta()
					.map((d: { insert: unknown; attributes?: Marks }) => {
						if (typeof d.insert !== 'string') return '';
						const a = d.attributes ?? {};
						if (a.code) return `\`${d.insert}\``;
						// Markers hug the text: `** bold**` is not bold in Markdown.
						const [, pre, core, post] = d.insert.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
						if (!core) return d.insert;
						let s = core;
						if (a.strike) s = `~~${s}~~`;
						if (a.italic) s = `*${s}*`;
						if (a.bold) s = `**${s}**`;
						if (a.link) s = `[${s}](${String(a.link.href)})`;
						return pre + s + post;
					})
					.join('');
			if (!(c instanceof Y.XmlElement)) return '';
			if (c.nodeName === 'mention') return `@${c.getAttribute('label') ?? ''}`;
			if (c.nodeName === 'hardBreak') return '  \n';
			return inlineMarkdown(c);
		})
		.join('');
}

/** One top-level block of a stored note as Markdown. Mentions become plain `@name` text. */
export function blockMarkdown(el: Y.XmlElement): string {
	const children = el.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
	switch (el.nodeName) {
		case 'paragraph':
			return inlineMarkdown(el);
		case 'heading':
			return `${'#'.repeat(Number(el.getAttribute('level')) || 1)} ${inlineMarkdown(el)}`;
		case 'codeBlock': {
			const code = el
				.toArray()
				.map((c) =>
					c instanceof Y.XmlText
						? c
								.toDelta()
								.map((d: { insert: unknown }) => String(d.insert))
								.join('')
						: ''
				)
				.join('');
			return `\`\`\`${el.getAttribute('language') ?? ''}\n${code}\n\`\`\``;
		}
		case 'horizontalRule':
			return '---';
		case 'image':
			return `![${el.getAttribute('alt') ?? ''}](${el.getAttribute('src') ?? ''})`;
		case 'blockquote':
		case 'callout':
			return children
				.map(blockMarkdown)
				.join('\n\n')
				.split('\n')
				.map((l) => (l ? `> ${l}` : '>'))
				.join('\n');
		case 'bulletList':
		case 'orderedList':
		case 'taskList': {
			const start = Number(el.getAttribute('start')) || 1;
			return children
				.map((item, i) => {
					const marker =
						el.nodeName === 'orderedList'
							? `${start + i}. `
							: el.nodeName === 'taskList'
								? `- [${item.getAttribute('checked') ? 'x' : ' '}] `
								: '- ';
					const pad = ' '.repeat(el.nodeName === 'orderedList' ? marker.length : 2);
					return item
						.toArray()
						.filter((c): c is Y.XmlElement => c instanceof Y.XmlElement)
						.map(blockMarkdown)
						.join('\n')
						.split('\n')
						.map((l, n) => (n ? (l ? pad + l : l) : marker + l))
						.join('\n');
				})
				.join('\n');
		}
		case 'table': {
			const rows = children.map(
				(r) =>
					`| ${r
						.toArray()
						.map((cell) =>
							(cell as Y.XmlElement)
								.toArray()
								.map((p) => (p instanceof Y.XmlElement ? inlineMarkdown(p) : ''))
								.join(' ')
								.replace(/\|/g, '\\|')
						)
						.join(' | ')} |`
			);
			const columns = (children[0]?.length ?? 1) || 1;
			rows.splice(1, 0, `|${' --- |'.repeat(columns)}`);
			return rows.join('\n');
		}
		default:
			return children.length ? children.map(blockMarkdown).join('\n\n') : inlineMarkdown(el);
	}
}

/**
 * Edits a live note from Markdown. `append` adds blocks at the end. `replace` makes the note
 * match the Markdown but keeps every block whose Markdown is unchanged (matched by longest
 * common subsequence), so untouched blocks keep what Markdown can't express, such as mentions
 * and callouts, and people editing other blocks keep their place.
 */
export function editNote(doc: Y.Doc, markdown: string, mode: 'replace' | 'append') {
	const frag = doc.getXmlFragment('default');
	const tokens = marked.lexer(markdown).filter((t) => t.type !== 'space' && t.type !== 'def');
	doc.transact(() => {
		if (mode === 'append') {
			frag.insert(frag.length, blocks(tokens));
			return;
		}
		const old = frag.toArray().map((el) => blockMarkdown(el as Y.XmlElement));
		const fresh = tokens.map((t) => t.raw.trim());
		const n = old.length;
		const m = fresh.length;
		const lcs = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
		for (let i = n - 1; i >= 0; i--)
			for (let j = m - 1; j >= 0; j--)
				lcs[i][j] =
					old[i] === fresh[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		let i = 0;
		let j = 0;
		let at = 0;
		while (i < n || j < m) {
			if (i < n && j < m && old[i] === fresh[j]) {
				i++;
				j++;
				at++;
			} else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
				const added = blocks([tokens[j++]]);
				frag.insert(at, added);
				at += added.length;
			} else {
				frag.delete(at, 1);
				i++;
			}
		}
	});
}
