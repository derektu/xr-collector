// Broken, saving an edited document merges adjacent blocks, alters submitted structure, rewrites untouched blocks, or exhausts memory on large inputs.
import * as fc from 'fast-check';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import { keepUneditedBlocks } from '../../../../src/domain/vault/documents/markdown-blocks.js';
import { propertyOptions } from '../../../support/property.js';

const parser = unified().use(remarkParse).use(remarkGfm);
const normalizer = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

function normalizedBlockKeys(markdown: string): string[] {
  return parser.parse(markdown).children.flatMap((node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    return [String(normalizer.processSync(markdown.slice(start, end))).trim()];
  });
}

function asEditorWrites(markdown: string): string {
  return String(normalizer.processSync(markdown));
}

const wordArb = fc.constantFrom(
  'alpha', 'beta', 'gamma', 'delta', 'note', '段落', '摘要', '重點', '清單', '程式',
);

const inlineFragmentArb = fc.oneof(
  wordArb,
  wordArb.map((word) => `**${word}**`),
  wordArb.map((word) => `__${word}__`),
  wordArb.map((word) => `*${word}*`),
  wordArb.map((word) => `_${word}_`),
  wordArb.map((word) => `\`${word}\``),
  wordArb.map((word) => `[${word}](https://example.com/${encodeURIComponent(word)})`),
  fc.constantFrom('\\>\\> quoted', '\\[music\\]', '\\*literal\\*'),
);

const paragraphBlockArb = fc.array(inlineFragmentArb, { minLength: 1, maxLength: 5 }).map((parts) => parts.join(' '));

const headingBlockArb = fc.tuple(fc.constantFrom('#', '##', '###'), wordArb, wordArb)
  .map(([hashes, first, second]) => `${hashes} ${first} ${second}`);

const bulletListBlockArb = fc.tuple(
  fc.constantFrom('-', '*', '+'),
  fc.array(wordArb, { minLength: 1, maxLength: 3 }),
).map(([marker, items]) => items.map((item) => `${marker} ${item}`).join('\n'));

const orderedListBlockArb = fc.tuple(
  fc.constantFrom('.', ')'),
  fc.array(wordArb, { minLength: 1, maxLength: 3 }),
).map(([delimiter, items]) => items.map((item, index) => `${index + 1}${delimiter} ${item}`).join('\n'));

const taskListBlockArb = fc.tuple(
  fc.constantFrom('-', '*'),
  fc.array(fc.tuple(fc.constantFrom(' ', 'x'), wordArb), { minLength: 1, maxLength: 3 }),
).map(([marker, items]) => items.map(([checked, item]) => `${marker} [${checked}] ${item}`).join('\n'));

const indentedCodeBlockArb = fc.array(
  fc.constantFrom('const a = 1;', 'return a + 2;', 'echo "hi"', 'x = 42'),
  { minLength: 1, maxLength: 2 },
).map((lines) => lines.map((line) => `    ${line}`).join('\n'));

const fencedCodeBlockArb = fc.tuple(
  fc.constantFrom('```', '~~~'),
  fc.constantFrom('', 'ts', 'js', 'sh'),
  fc.constantFrom('const x = 1;', 'function f() { return 2; }', 'echo ok'),
).map(([fence, lang, body]) => `${fence}${lang}\n${body}\n${fence}`);

const blockquoteBlockArb = fc.array(wordArb, { minLength: 1, maxLength: 2 })
  .map((lines) => lines.map((line) => `> ${line}`).join('\n'));

const tableBlockArb = fc.tuple(wordArb, wordArb, wordArb, wordArb)
  .map(([h1, h2, c1, c2]) => `| ${h1} | ${h2} |\n| :- | -: |\n| ${c1} | ${c2} |`);

const thematicBreakBlockArb = fc.constantFrom('---', '***', '___');

const blockArb = fc.oneof(
  { weight: 3, arbitrary: paragraphBlockArb },
  { weight: 2, arbitrary: headingBlockArb },
  { weight: 3, arbitrary: bulletListBlockArb },
  { weight: 2, arbitrary: orderedListBlockArb },
  { weight: 2, arbitrary: taskListBlockArb },
  { weight: 3, arbitrary: indentedCodeBlockArb },
  { weight: 2, arbitrary: fencedCodeBlockArb },
  { weight: 2, arbitrary: blockquoteBlockArb },
  { weight: 1, arbitrary: tableBlockArb },
  { weight: 1, arbitrary: thematicBreakBlockArb },
);

type EditStep =
  | { kind: 'delete'; index: number }
  | { kind: 'replace'; index: number; block: string }
  | { kind: 'insert'; index: number; block: string };

const editStepArb: fc.Arbitrary<EditStep> = fc.oneof(
  fc.record({ kind: fc.constant('delete' as const), index: fc.nat({ max: 12 }) }),
  fc.record({ kind: fc.constant('replace' as const), index: fc.nat({ max: 12 }), block: blockArb }),
  fc.record({ kind: fc.constant('insert' as const), index: fc.nat({ max: 12 }), block: blockArb }),
);

function applyEditSteps(blocks: readonly string[], steps: readonly EditStep[]): string[] {
  const next = [...blocks];
  for (const step of steps) {
    if (step.kind === 'delete' && next.length > 0) {
      next.splice(step.index % next.length, 1);
    } else if (step.kind === 'replace' && next.length > 0) {
      next[step.index % next.length] = step.block;
    } else if (step.kind === 'insert') {
      next.splice(step.index % (next.length + 1), 0, step.block);
    }
  }
  return next;
}

describe('keepUneditedBlocks properties', () => {
  it('always preserves the exact normalized block sequence of submitted without merging or splitting blocks', async () => {
    await fc.assert(
      fc.property(
        fc.array(blockArb, { minLength: 1, maxLength: 8 }),
        fc.array(editStepArb, { minLength: 0, maxLength: 4 }),
        fc.boolean(),
        fc.constantFrom('', '\n', '\n\n'),
        fc.constantFrom('', '\n', '\n\n'),
        (originalBlocks, steps, normalizeBeforeEdit, leading, trailing) => {
          const original = `${leading}${originalBlocks.join('\n\n')}${trailing}`;
          const baseForEdit = normalizeBeforeEdit
            ? normalizedBlockKeys(asEditorWrites(original))
            : originalBlocks;
          const editedBlocks = applyEditSteps(baseForEdit, steps);
          const submitted = editedBlocks.length === 0 ? '' : `${editedBlocks.join('\n\n')}\n`;

          const result = keepUneditedBlocks(original, submitted);
          expect(normalizedBlockKeys(result)).toEqual(normalizedBlockKeys(submitted));
        },
      ),
      propertyOptions(100),
    );
  });

  it('never merges adjacent lists, indented code blocks, or a list followed by an indented code block while keeping unrelated untouched blocks verbatim', async () => {
    const pairArb = fc.oneof(
      fc.tuple(indentedCodeBlockArb, indentedCodeBlockArb).map(([first, second]) => ({
        originalBlocks: [first, 'middle paragraph', second],
        submittedBlocks: [asEditorWrites(first).trim(), asEditorWrites(second).trim()],
      })),
      fc.tuple(bulletListBlockArb, indentedCodeBlockArb).map(([list, code]) => ({
        originalBlocks: [list, 'middle paragraph', code],
        submittedBlocks: [asEditorWrites(list).trim(), asEditorWrites(code).trim()],
      })),
      fc.tuple(fc.constantFrom('-', '*', '+'), wordArb, wordArb).map(([marker, first, second]) => ({
        originalBlocks: [`${marker} ${first}`, 'middle paragraph', `${marker} ${second}`],
        submittedBlocks: [`- ${first}`, `* ${second}`],
      })),
      fc.tuple(fc.constantFrom('.', ')'), wordArb, wordArb).map(([delimiter, first, second]) => ({
        originalBlocks: [`1${delimiter} ${first}`, 'middle paragraph', `1${delimiter} ${second}`],
        submittedBlocks: [`1. ${first}`, `1) ${second}`],
      })),
    );

    await fc.assert(
      fc.property(tableBlockArb, pairArb, fencedCodeBlockArb, (table, { originalBlocks, submittedBlocks }, fence) => {
        const original = `\n${[table, ...originalBlocks, fence].join('\n\n')}\n`;
        const submitted = `${[asEditorWrites(table).trim(), ...submittedBlocks, asEditorWrites(fence).trim()].join('\n\n')}\n`;
        const result = keepUneditedBlocks(original, submitted);
        expect(normalizedBlockKeys(result)).toEqual(normalizedBlockKeys(submitted));
        expect(normalizedBlockKeys(result)).toHaveLength(4);
        expect(result).toContain(table);
        expect(result).toContain(fence);
      }),
      propertyOptions(100),
    );
  });

  it('preserves untouched blocks in their original syntax when another non-adjacent block is edited', async () => {
    await fc.assert(
      fc.property(
        fencedCodeBlockArb,
        paragraphBlockArb,
        tableBlockArb,
        paragraphBlockArb,
        (fence, middle, table, replacement) => {
          fc.pre(normalizedBlockKeys(replacement)[0] !== normalizedBlockKeys(middle)[0]);
          const original = `\n${fence}\n\n${middle}\n\n${table}\n`;
          const submitted = `${asEditorWrites(fence).trim()}\n\n${replacement}\n\n${asEditorWrites(table).trim()}\n`;
          const result = keepUneditedBlocks(original, submitted);

          expect(normalizedBlockKeys(result)).toEqual(normalizedBlockKeys(submitted));
          expect(result).toContain(fence);
          expect(result).toContain(table);
        },
      ),
      propertyOptions(100),
    );
  });

  it('falls back verbatim to submitted when the differing block matrix exceeds the cell limit', () => {
    const count = 2010;
    const middle = Math.floor(count / 2);
    const original = `\n${Array.from(
      { length: count },
      (_, index) => (index === middle ? '_kept_' : `Original paragraph ${index}`),
    ).join('\n\n')}\n`;
    const submitted = `${Array.from(
      { length: count },
      (_, index) => (index === middle ? '*kept*' : `Edited paragraph ${index}`),
    ).join('\n\n')}\n`;
    const result = keepUneditedBlocks(original, submitted);
    expect(result).toBe(submitted);
  });
});
