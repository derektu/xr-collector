// Broken, the real Milkdown editor drifts across round-trips, throws on valid Markdown or toolbar sequences, or turns an ordered list into an invalid numbered task list.
import { Editor, defaultValueCtx, parserCtx, rootCtx, serializerCtx } from '@milkdown/kit/core';
import { history } from '@milkdown/kit/plugin/history';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import * as fc from 'fast-check';
import { parseHTML } from 'linkedom';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMarkdownEditor, type EditorAction, type EditorReport } from '../../../../src/transport/web/documents/markdown-editor.js';
import { propertyOptions } from '../../../support/property.js';
import { eventually, flushMicrotasks } from '../../../support/wait.js';

interface LinkedomHost {
  root: HTMLElement;
  cleanup: () => void;
}

class NoopMutationObserver {
  observe(): void {}
  disconnect(): void {}
  takeRecords(): MutationRecord[] {
    return [];
  }
}

function mountLinkedom(): LinkedomHost {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const windowObj = dom.window as unknown as Record<string, unknown>;
  const documentObj = dom.document as unknown as Record<string, unknown>;

  const selection = {
    rangeCount: 0,
    anchorNode: null,
    anchorOffset: 0,
    focusNode: null,
    focusOffset: 0,
    isCollapsed: true,
    removeAllRanges(): void {},
    addRange(): void {},
    getRangeAt(): null {
      return null;
    },
    collapse(): void {},
    extend(): void {},
  };
  const getComputedStyleStub = () => ({ getPropertyValue: () => '' });

  if (!windowObj.getSelection) windowObj.getSelection = () => selection;
  if (!documentObj.getSelection) documentObj.getSelection = () => selection;
  if (!windowObj.MutationObserver) windowObj.MutationObserver = NoopMutationObserver;
  if (!windowObj.getComputedStyle) windowObj.getComputedStyle = getComputedStyleStub;
  if (!windowObj.requestAnimationFrame) windowObj.requestAnimationFrame = () => 0;
  if (!windowObj.cancelAnimationFrame) windowObj.cancelAnimationFrame = () => {};

  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Node', dom.Node);
  vi.stubGlobal('Element', dom.Element);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('DocumentFragment', dom.DocumentFragment);
  vi.stubGlobal('Text', dom.Text);
  vi.stubGlobal('Range', dom.Range);
  vi.stubGlobal('Event', dom.Event);
  vi.stubGlobal('CustomEvent', dom.CustomEvent);
  vi.stubGlobal('MutationObserver', windowObj.MutationObserver);
  vi.stubGlobal('getComputedStyle', getComputedStyleStub);
  vi.stubGlobal('addEventListener', dom.window.addEventListener.bind(dom.window));
  vi.stubGlobal('removeEventListener', dom.window.removeEventListener.bind(dom.window));
  vi.stubGlobal('dispatchEvent', dom.window.dispatchEvent.bind(dom.window));

  const root = dom.document.getElementById('root') as unknown as HTMLElement;
  return {
    root,
    cleanup: () => {
      vi.unstubAllGlobals();
    },
  };
}

const wordArb = fc.constantFrom(
  'hello', 'world', 'markdown', '中文內容', '測試', '標點，句號。', '項目', 'code',
);

const inlineArb = fc.oneof(
  wordArb,
  wordArb.map((w) => `**${w}**`),
  wordArb.map((w) => `*${w}*`),
  wordArb.map((w) => `~~${w}~~`),
  wordArb.map((w) => `***${w}***`),
  wordArb.map((w) => `**~~${w}~~**`),
  wordArb.map((w) => `\`${w}\``),
  wordArb.map((w) => `[${w}](https://example.com/${encodeURIComponent(w)})`),
  fc.constantFrom('#', '*', '-', '>', '`', 'a * b', '1 + 2 > 0', 'foo_bar_baz'),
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
  fc.tuple(wordArb, wordArb).map(([a, b]) => `| ${a} | ${b} |\n| --- | --- |\n| 1 | 2 |`),
  fc.constantFrom('---', 'line1\\\nline2', '\\*literal\\* \\>\\> \\[music\\]'),
);

const markdownDocumentArb = fc.array(blockArb, { minLength: 1, maxLength: 5 }).map((blocks) => blocks.join('\n\n'));

const semanticParser = unified().use(remarkParse).use(remarkGfm);

interface AstNode {
  type: string;
  value?: string;
  url?: string;
  children?: AstNode[];
}

function collectTokens(node: AstNode, tokens: string[]): void {
  if (typeof node.value === 'string' && (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code')) {
    const words = node.value.trim().split(/\s+/u).filter((token) => token.length > 0);
    tokens.push(...words);
  }
  if (node.children) {
    for (const child of node.children) collectTokens(child, tokens);
  }
}

function collectLinks(node: AstNode, links: Array<{ url: string; text: string }>): void {
  if (node.type === 'link' && typeof node.url === 'string') {
    const labelTokens: string[] = [];
    collectTokens(node, labelTokens);
    links.push({ url: node.url, text: labelTokens.join(' ') });
  }
  if (node.children) {
    for (const child of node.children) collectLinks(child, links);
  }
}

function semanticSummary(markdown: string): {
  blockKinds: string[];
  tokens: string[];
  links: Array<{ url: string; text: string }>;
} {
  const tree = semanticParser.parse(markdown) as unknown as AstNode;
  const blockKinds = (tree.children ?? []).map((child) => child.type);
  const tokens: string[] = [];
  const links: Array<{ url: string; text: string }> = [];
  collectTokens(tree, tokens);
  collectLinks(tree, links);
  return { blockKinds, tokens, links };
}

const semanticWordArb = fc.constantFrom('alpha', 'beta', 'markdown', '中文內容', '測試項目', '重點摘要', '筆記');

const semanticInlineArb = fc.oneof(
  semanticWordArb,
  semanticWordArb.map((w) => `**${w}**`),
  semanticWordArb.map((w) => `*${w}*`),
  semanticWordArb.map((w) => `~~${w}~~`),
  semanticWordArb.map((w) => `\`${w}\``),
  semanticWordArb.map((w) => `[${w}](https://example.com/${encodeURIComponent(w)})`),
);

const structuredSemanticBlockArb = fc.oneof(
  fc.array(semanticInlineArb, { minLength: 1, maxLength: 4 }).map((parts) => parts.join(' ')),
  fc.tuple(fc.constantFrom('#', '##', '###'), semanticWordArb).map(([h, w]) => `${h} ${w}`),
  fc.array(semanticWordArb, { minLength: 1, maxLength: 3 }).map((items) => items.map((i) => `- ${i}`).join('\n')),
  fc.array(semanticWordArb, { minLength: 1, maxLength: 3 }).map((items) => items.map((i, idx) => `${idx + 1}. ${i}`).join('\n')),
  fc.array(fc.tuple(fc.constantFrom(' ', 'x'), semanticWordArb), { minLength: 1, maxLength: 3 })
    .map((items) => items.map(([c, i]) => `- [${c}] ${i}`).join('\n')),
  fc.tuple(semanticWordArb, semanticWordArb).map(([parent, child]) => `- ${parent}\n  - ${child}`),
  fc.tuple(fc.constantFrom('', 'ts', 'js'), fc.constantFrom('const x = 1;', 'return true;'))
    .map(([lang, body]) => `\`\`\`${lang}\n${body}\n\`\`\``),
  semanticWordArb.map((w) => `> ${w}`),
  fc.tuple(semanticWordArb, semanticWordArb, semanticWordArb, semanticWordArb)
    .map(([h1, h2, c1, c2]) => `| ${h1} | ${h2} |\n| --- | --- |\n| ${c1} | ${c2} |`),
);

const structuredSemanticDocumentArb = fc.array(structuredSemanticBlockArb, { minLength: 1, maxLength: 5 })
  .map((blocks) => blocks.join('\n\n'));

const ALL_ACTIONS: readonly EditorAction[] = [
  'bold', 'italic', 'strike', 'h1', 'h2', 'h3', 'paragraph', 'code', 'bullet', 'ordered', 'task', 'undo', 'redo',
];

describe('real Milkdown round-trip and toolbar contracts in Node + linkedom', () => {
  let host: LinkedomHost;
  let roundTripEditor: Editor;
  let roundTrip: (markdown: string) => string;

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
  });

  afterEach(async () => {
    await roundTripEditor.destroy();
    host.cleanup();
  });

  it('reaches a fixed point on the second parse-serialize round-trip without throwing', async () => {
    await fc.assert(
      fc.property(markdownDocumentArb, (markdown) => {
        const first = roundTrip(markdown);
        const second = roundTrip(first);
        expect(second).toBe(first);
      }),
      propertyOptions(30),
    );
  });

  it('preserves block structure, text tokens, and links on the first parse-serialize round-trip of structured Markdown', async () => {
    await fc.assert(
      fc.property(structuredSemanticDocumentArb, (markdown) => {
        const first = roundTrip(markdown);
        const second = roundTrip(first);
        expect(semanticSummary(first)).toEqual(semanticSummary(markdown));
        expect(second).toBe(first);
      }),
      propertyOptions(30),
    );
  });

  it('applies Milkdown known normalizations for reference-style links and empty list items while staying stable on the second round-trip', () => {
    const referenceLink = '參考 [文件][doc] 說明。\n\n[doc]: https://example.com/guide\n';
    const firstRef = roundTrip(referenceLink);
    expect(firstRef).toContain('[文件](https://example.com/guide)');
    expect(roundTrip(firstRef)).toBe(firstRef);

    const emptyListItem = '-\n\n1. 中文內容\n';
    const firstEmpty = roundTrip(emptyListItem);
    expect(firstEmpty).toContain('* <br />');
    expect(roundTrip(firstEmpty)).toBe(firstEmpty);
  });

  it('converts an ordered list into a bullet task list when task action is invoked', async () => {
    const mount = document.createElement('div');
    host.root.appendChild(mount);
    const reports: EditorReport[] = [];
    const editor = createMarkdownEditor(mount, '1. 第一項\n2. 第二項\n', (state) => {
      reports.push(state);
    });
    try {
      await eventually(() => {
        expect(mount.querySelector('[data-testid="reader-body"]')).not.toBeNull();
      });
      await flushMicrotasks();

      editor.run('task');
      const output = editor.draft().markdown;
      expect(output).toMatch(/^\* \[ \] 第一項/mu);
      expect(output).not.toMatch(/^1\. \[ \]/mu);
      expect(reports.at(-1)?.active.list).toBe('task');
    } finally {
      editor.destroy();
      mount.remove();
    }
  });

  it('handles arbitrary toolbar action sequences from the initial cursor position (first block) without throwing and keeps edited, markSaved and reset consistent', async () => {
    const mount = document.createElement('div');
    host.root.appendChild(mount);
    let lastReport: EditorReport | null = null;
    const editor = createMarkdownEditor(mount, '初始段落', (state) => {
      lastReport = state;
    });
    try {
      await eventually(() => {
        expect(mount.querySelector('[data-testid="reader-body"]')).not.toBeNull();
      });
      await flushMicrotasks();

      await fc.assert(
        fc.property(
          fc.constantFrom(
            '初始段落',
            '# 標題',
            '1. 編號一\n2. 編號二',
            '- 項目一',
            '- [ ] 待辦',
            '```\nconst x = 1;\n```',
            '> 引用段落',
            '- 外層\n  - 內層',
            '1. [ ] 舊編號待辦',
          ),
          fc.array(fc.constantFrom(...ALL_ACTIONS), { minLength: 1, maxLength: 10 }),
          (initialMarkdown, actions) => {
            editor.reset(initialMarkdown);
            expect(lastReport?.edited).toBe(false);

            for (const action of actions) {
              editor.run(action);
              if (action === 'task') {
                const md = editor.draft().markdown;
                expect(md).not.toMatch(/^\d+\. \[[ x]\]/mu);
              }
            }

            const draft = editor.draft();
            expect(typeof draft.markdown).toBe('string');
            draft.markSaved();
            expect(lastReport?.edited).toBe(false);

            const afterSave = editor.draft().markdown;
            expect(roundTrip(afterSave)).toBe(afterSave);
          },
        ),
        propertyOptions(30),
      );
    } finally {
      editor.destroy();
      mount.remove();
    }
  });
});
