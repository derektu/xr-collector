// Broken, the real Milkdown editor drifts across round-trips, throws on valid Markdown or toolbar sequences, turns an ordered list into an invalid numbered task list,
// or a collected post or transcript shows formatting, lost line breaks or broken addresses instead of the words its author wrote.
import { Editor, defaultValueCtx, parserCtx, rootCtx, serializerCtx } from '@milkdown/kit/core';
import { history } from '@milkdown/kit/plugin/history';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import * as fc from 'fast-check';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { escapeMarkdownText } from '../../../../src/shared/documents/document-text.js';
import { MarkdownBody } from '../../../../src/transport/web/documents/MarkdownBody.js';
import { createMarkdownEditor, type EditorAction, type EditorReport, type MarkdownEditor } from '../../../../src/transport/web/documents/markdown-editor.js';
import { propertyOptions } from '../../../support/property.js';
import { eventually, flushMicrotasks } from '../../../support/wait.js';

interface LinkedomHost {
  root: HTMLElement;
  cleanup: () => void;
}

class NoopMutationObserver {
  observe(): void {}
  disconnect(): void {}
  takeRecords(): MutationRecord[] { return []; }
}

function mountLinkedom(): LinkedomHost {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const windowObj = dom.window as unknown as Record<string, unknown>;
  const documentObj = dom.document as unknown as Record<string, unknown>;
  const selection = {
    rangeCount: 0, anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, isCollapsed: true,
    removeAllRanges(): void {}, addRange(): void {}, getRangeAt(): null { return null; }, collapse(): void {}, extend(): void {},
  };
  const getComputedStyleStub = () => ({ getPropertyValue: () => '' });

  windowObj.getSelection ??= () => selection;
  documentObj.getSelection ??= () => selection;
  windowObj.MutationObserver ??= NoopMutationObserver;
  windowObj.getComputedStyle ??= getComputedStyleStub;
  windowObj.requestAnimationFrame ??= () => 0;
  windowObj.cancelAnimationFrame ??= () => {};

  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.document, Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement,
    DocumentFragment: dom.DocumentFragment, Text: dom.Text, Range: dom.Range, Event: dom.Event, CustomEvent: dom.CustomEvent,
    MutationObserver: windowObj.MutationObserver, getComputedStyle: getComputedStyleStub,
    addEventListener: dom.window.addEventListener.bind(dom.window),
    removeEventListener: dom.window.removeEventListener.bind(dom.window),
    dispatchEvent: dom.window.dispatchEvent.bind(dom.window),
  };
  for (const [key, value] of Object.entries(globals)) vi.stubGlobal(key, value);

  return {
    root: dom.document.getElementById('root') as unknown as HTMLElement,
    cleanup: () => vi.unstubAllGlobals(),
  };
}

function makeMarkdownArb(options: { includeEscapes: boolean }): fc.Arbitrary<string> {
  const wordArb = fc.constantFrom('alpha', 'beta', 'markdown', '中文內容', '測試項目', '重點摘要', '筆記');
  const inlineArb = fc.oneof(
    wordArb,
    wordArb.map((w) => `**${w}**`),
    wordArb.map((w) => `*${w}*`),
    wordArb.map((w) => `~~${w}~~`),
    wordArb.map((w) => `\`${w}\``),
    wordArb.map((w) => `[${w}](https://example.com/${encodeURIComponent(w)})`),
    ...(options.includeEscapes
      ? [wordArb.map((w) => `***${w}***`), fc.constantFrom('#', '*', '-', '>', '`', 'a * b', 'foo_bar_baz')]
      : []),
  );
  const blockArb = fc.oneof(
    fc.array(inlineArb, { minLength: 1, maxLength: 4 }).map((parts) => parts.join(' ')),
    fc.tuple(fc.constantFrom('#', '##', '###'), wordArb).map(([h, w]) => `${h} ${w}`),
    fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((items) => items.map((i) => `- ${i}`).join('\n')),
    fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((items) => items.map((i, idx) => `${idx + 1}. ${i}`).join('\n')),
    fc.array(fc.tuple(fc.constantFrom(' ', 'x'), wordArb), { minLength: 1, maxLength: 3 })
      .map((items) => items.map(([c, i]) => `- [${c}] ${i}`).join('\n')),
    fc.tuple(wordArb, wordArb).map(([parent, child]) => `- ${parent}\n  - ${child}`),
    fc.tuple(fc.constantFrom('', 'ts', 'js'), fc.constantFrom('const x = 1;', 'return true;'))
      .map(([lang, body]) => `\`\`\`${lang}\n${body}\n\`\`\``),
    wordArb.map((w) => `> ${w}`),
    fc.tuple(wordArb, wordArb, wordArb, wordArb).map(([h1, h2, c1, c2]) => `| ${h1} | ${h2} |\n| --- | --- |\n| ${c1} | ${c2} |`),
    ...(options.includeEscapes ? [fc.constantFrom('---', 'line1\\\nline2', '\\*literal\\* \\>\\> \\[music\\]')] : []),
  );
  return fc.array(blockArb, { minLength: 1, maxLength: 5 }).map((blocks) => blocks.join('\n\n'));
}

const structuredMarkdownArb = makeMarkdownArb({ includeEscapes: false });
const generalMarkdownArb = makeMarkdownArb({ includeEscapes: true });
const semanticParser = unified().use(remarkParse).use(remarkGfm);

interface AstNode {
  type: string;
  value?: string;
  url?: string;
  children?: AstNode[];
}

function collectSemantic(node: AstNode, tokens: string[], links: Array<{ url: string; text: string }>): void {
  if (typeof node.value === 'string' && (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code')) {
    tokens.push(...node.value.trim().split(/\s+/u).filter(Boolean));
  }
  if (node.type === 'link' && typeof node.url === 'string') {
    const labelTokens: string[] = [];
    collectSemantic({ type: 'root', children: node.children ?? [] }, labelTokens, []);
    links.push({ url: node.url, text: labelTokens.join(' ') });
  }
  for (const child of node.children ?? []) collectSemantic(child, tokens, links);
}

function semanticSummary(markdown: string) {
  const tree = semanticParser.parse(markdown) as unknown as AstNode;
  const tokens: string[] = [];
  const links: Array<{ url: string; text: string }> = [];
  collectSemantic(tree, tokens, links);
  return { blockKinds: (tree.children ?? []).map((child) => child.type), tokens, links };
}

const plainTextArb = fc.array(fc.oneof(
  fc.constantFrom(
    '#', '##', '#標籤', '>', '-', '--', '---', '===', '=', '+', '1.', '2)', '*', '**', '***', '_', '__', '~~', '~~~', '|', ':-', '-:', '| - |', '`', '```', '\\', '!', '[', ']', '[x]', '[a]: b', '(', ')',
    '<b>', '<br />', '</div>', '<!-- -->', '&', '&amp;', '&#35;', '@someone', 'a_b@example.com', 'www.example.com/a_b', ':smile:',
    'https://example.com/a_b*c?x=1&y=2&copy;=3#z', 'https://example.com/wiki/A_(b)', 'HTTP://example.com/~a', '（https://example.com/路徑）', 'ftp://example.com/a_b',
  ),
  fc.constantFrom(' ', ' ', '\n', '\n', '\n\n', '\n  ', '    ', '\t', '\r\n', '　'),
  fc.constantFrom('字', '今天', '，', 'word', '🧵', '5'),
), { minLength: 1, maxLength: 14 }).map((pieces) => pieces.join(''));

function shownWords(text: string): string {
  return text.replace(/[ \t\r]*\n[ \t]*/gu, '\n').replace(/\n{2,}/gu, '\n\n').replace(/^[ \t\n]+|[ \t\n]+$/gu, '');
}

const ALL_ACTIONS: readonly EditorAction[] = [
  'bold', 'italic', 'strike', 'h1', 'h2', 'h3', 'paragraph', 'code', 'bullet', 'ordered', 'task', 'undo', 'redo',
];

describe('real Milkdown round-trip and toolbar contracts in Node + linkedom', () => {
  let host: LinkedomHost;
  let roundTripEditor: Editor;
  let roundTrip: (markdown: string) => string;
  let editorText: (markdown: string) => string;

  async function withMountedEditor(
    initial: string,
    use: (editor: MarkdownEditor, reports: EditorReport[]) => Promise<void> | void,
  ): Promise<void> {
    const mount = document.createElement('div');
    host.root.appendChild(mount);
    const reports: EditorReport[] = [];
    const editor = createMarkdownEditor(mount, initial, (state) => reports.push(state));
    try {
      await eventually(() => expect(mount.querySelector('[data-testid="reader-body"]')).not.toBeNull());
      await flushMicrotasks();
      await use(editor, reports);
    } finally {
      editor.destroy();
      mount.remove();
    }
  }

  beforeEach(async () => {
    host = mountLinkedom();
    const mount = document.createElement('div');
    host.root.appendChild(mount);
    roundTripEditor = await Editor.make()
      .config((context) => {
        context.set(rootCtx, mount);
        context.set(defaultValueCtx, '');
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .create();
    roundTrip = (markdown: string) => roundTripEditor.action((context) => {
      const doc = context.get(parserCtx)(markdown);
      return context.get(serializerCtx)(doc);
    });
    editorText = (markdown: string) => roundTripEditor.action((context) => {
      const doc = context.get(parserCtx)(markdown);
      return doc.textBetween(0, doc.content.size, '\n\n', '\n');
    });
  });

  afterEach(async () => {
    await roundTripEditor.destroy();
    host.cleanup();
  });

  it('preserves block structure, text tokens and links on first round-trip of structured Markdown and reaches a fixed point on general Markdown', async () => {
    await fc.assert(
      fc.property(structuredMarkdownArb, generalMarkdownArb, (structured, general) => {
        const firstStructured = roundTrip(structured);
        expect(semanticSummary(firstStructured)).toEqual(semanticSummary(structured));
        expect(roundTrip(firstStructured)).toBe(firstStructured);

        const firstGeneral = roundTrip(general);
        expect(roundTrip(firstGeneral)).toBe(firstGeneral);
      }),
      propertyOptions(30),
    );
  });

  it('shows plain text written as Markdown with its own words, line breaks and blank lines, in the editor and in the read-only view', async () => {
    await fc.assert(
      fc.property(plainTextArb, (text) => {
        const markdown = escapeMarkdownText(text);
        expect(shownWords(editorText(markdown))).toBe(shownWords(text));
        const page = parseHTML(`<body>${renderToStaticMarkup(createElement(MarkdownBody, { markdown })).replace(/<br\/>\n/gu, '\n')}</body>`).document;
        expect(shownWords([...page.querySelectorAll('body > *')].map((block) => block.textContent).join('\n\n'))).toBe(shownWords(text));
      }),
      propertyOptions(200),
    );
  });

  it('normalizes reference-style links and stays stable on the second round-trip', () => {
    const firstRef = roundTrip('參考 [文件][doc] 說明。\n\n[doc]: https://example.com/guide\n');
    expect(firstRef).toContain('[文件](https://example.com/guide)');
    expect(roundTrip(firstRef)).toBe(firstRef);
  });

  it('converts an ordered list into a bullet task list when task action is invoked', async () => {
    await withMountedEditor('1. 第一項\n2. 第二項\n', (editor, reports) => {
      editor.run('task');
      const output = editor.draft().markdown;
      expect(output).toMatch(/^\* \[ \] 第一項/mu);
      expect(output).not.toMatch(/^1\. \[ \]/mu);
      expect(reports.at(-1)?.active.list).toBe('task');
    });
  });

  it('handles arbitrary toolbar action sequences from the initial cursor position (first block) without throwing and keeps edited, markSaved and reset consistent', async () => {
    await withMountedEditor('初始段落', async (editor, reports) => {
      await fc.assert(
        fc.property(
          fc.constantFrom(
            '初始段落', '# 標題', '1. 編號一\n2. 編號二', '- 項目一', '- [ ] 待辦',
            '```\nconst x = 1;\n```', '> 引用段落', '- 外層\n  - 內層', '1. [ ] 舊編號待辦',
          ),
          fc.array(fc.constantFrom(...ALL_ACTIONS), { minLength: 1, maxLength: 10 }),
          (initialMarkdown, actions) => {
            editor.reset(initialMarkdown);
            expect(reports.at(-1)?.edited).toBe(false);

            for (const action of actions) {
              editor.run(action);
              if (action === 'task') {
                expect(editor.draft().markdown).not.toMatch(/^\d+\. \[[ x]\]/mu);
              }
            }

            const draft = editor.draft();
            expect(typeof draft.markdown).toBe('string');
            draft.markSaved();
            expect(reports.at(-1)?.edited).toBe(false);

            const afterSave = editor.draft().markdown;
            expect(roundTrip(afterSave)).toBe(afterSave);
          },
        ),
        propertyOptions(30),
      );
    });
  });
});
