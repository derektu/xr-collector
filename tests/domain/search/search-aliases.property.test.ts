// Broken, phrase-family alias expansion drops the original query, breaks bidirectional symmetry, leaks reverse matches on one-way rules, exceeds the variant cap, or accepts malformed alias files.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createAliasExpander,
  parseAliases,
  type AliasDefinition,
} from '../../../src/domain/search/search-aliases.js';
import { defaultNormalizer } from '../../../src/domain/search/search-normalization.js';
import { propertyOptions } from '../../support/property.js';

const DISJOINT_HAN_TERMS = [
  '甲乙', '丙丁', '戊己', '庚辛', '壬癸',
  '子丑', '寅卯', '辰巳', '午未', '申酉',
  '戌亥', '乾坤', '震巽', '坎離', '艮兌',
  '春夏', '秋冬', '東西', '南北', '風雨',
  '山川', '日月', '星辰', '雷電', '雲霧',
  '梅蘭', '竹菊', '松柏', '楓柳', '蓮荷',
] as const;

const UNRELATED_HAN = ['海', '河', '湖', '城', '鎮', '橋', '路', '村'] as const;

interface GeneratedAliasTable {
  text: string;
  definitions: AliasDefinition[];
  groups: string[][];
  oneways: Array<{ from: string; to: string[] }>;
}

const aliasTableArb: fc.Arbitrary<GeneratedAliasTable> = fc
  .shuffledSubarray([...DISJOINT_HAN_TERMS], { minLength: 6, maxLength: 20 })
  .chain((pool) =>
    fc
      .record({
        groupCount: fc.integer({ min: 1, max: 3 }),
        onewayCount: fc.integer({ min: 1, max: 3 }),
        eol: fc.constantFrom('\n', '\r\n'),
        withComments: fc.boolean(),
      })
      .map(({ groupCount, onewayCount, eol, withComments }) => {
        const groups: string[][] = [];
        const oneways: Array<{ from: string; to: string[] }> = [];
        const definitions: AliasDefinition[] = [];
        const lines: string[] = withComments ? ['# alias rules', ''] : [];
        let cursor = 0;

        for (let i = 0; i < groupCount && cursor + 2 <= pool.length; i += 1) {
          const size = Math.min(i === 0 ? 3 : 2, pool.length - cursor);
          const terms = pool.slice(cursor, cursor + size);
          cursor += size;
          groups.push(terms);
          definitions.push({ kind: 'group', terms });
          lines.push(withComments && i % 2 === 0 ? `${terms.join(' ')} # group` : terms.join(' '));
        }

        for (let i = 0; i < onewayCount && cursor + 2 <= pool.length; i += 1) {
          const from = pool[cursor];
          const targetCount = Math.min(i === 0 ? 2 : 1, pool.length - cursor - 1);
          const to = pool.slice(cursor + 1, cursor + 1 + targetCount);
          cursor += 1 + targetCount;
          if (from !== undefined && to.length > 0) {
            oneways.push({ from, to });
            definitions.push({ kind: 'oneway', from, to });
            const ruleLine = `${from} -> ${to.join(' ')}`;
            lines.push(withComments && i % 2 === 0 ? `${ruleLine} # oneway` : ruleLine);
          }
        }

        return { text: lines.join(eol), definitions, groups, oneways };
      }),
  );

function expandWith(expander: ReturnType<typeof createAliasExpander>, text: string): string[] {
  const raw = defaultNormalizer.normalizeRaw(text);
  const folded = defaultNormalizer.foldText(raw);
  return expander.expandFragment(raw, folded);
}

describe('search-aliases properties', () => {
  it('returns deduplicated expansions containing the folded fragment and capped at 16 variants while exposing all protectedTerms', async () => {
    const queryPieceArb = (table: GeneratedAliasTable) => {
      const ruleTerms = [
        ...table.groups.flat(),
        ...table.oneways.flatMap((rule) => [rule.from, ...rule.to]),
      ];
      return fc.array(
        fc.oneof(
          { weight: 5, arbitrary: fc.constantFrom(...ruleTerms) },
          { weight: 2, arbitrary: fc.constantFrom(...UNRELATED_HAN) },
        ),
        { minLength: 1, maxLength: 8 },
      ).map((parts) => parts.join(''));
    };

    const caseArb = aliasTableArb.chain((table) => fc.tuple(fc.constant(table), queryPieceArb(table)));

    await fc.assert(
      fc.property(caseArb, ([table, query]) => {
        const parsed = parseAliases(table.text);
        expect(parsed).toEqual(table.definitions);

        const expander = createAliasExpander(defaultNormalizer, parsed);
        const expectedProtected = new Set([
          ...table.groups.flat(),
          ...table.oneways.flatMap((rule) => [rule.from, ...rule.to]),
        ]);
        expect(new Set(expander.protectedTerms)).toEqual(expectedProtected);

        const raw = defaultNormalizer.normalizeRaw(query);
        const folded = defaultNormalizer.foldText(raw);
        const expanded = expander.expandFragment(raw, folded);

        expect(expanded.length).toBeGreaterThanOrEqual(1);
        expect(expanded.length).toBeLessThanOrEqual(16);
        expect(new Set(expanded).size).toBe(expanded.length);
        expect(expanded).toContain(folded);
      }),
      propertyOptions(150),
    );
  });

  it('maintains bidirectional symmetry within every group and prevents reverse or homograph leakage on one-way rules', async () => {
    const fillerArb = fc.array(fc.constantFrom(...UNRELATED_HAN), { minLength: 0, maxLength: 2 }).map((xs) => xs.join(''));

    await fc.assert(
      fc.property(aliasTableArb, fillerArb, fillerArb, (table, before, after) => {
        const expander = createAliasExpander(defaultNormalizer, [
          ...parseAliases(table.text),
          { kind: 'oneway', from: '回复', to: ['回覆'] },
        ]);

        for (const group of table.groups) {
          const reference = new Set(expandWith(expander, `${before}${group[0] ?? ''}${after}`));
          for (const term of group) {
            const expanded = new Set(expandWith(expander, `${before}${term}${after}`));
            expect(expanded).toEqual(reference);
            expect(expanded.has(defaultNormalizer.normalize(`${before}${term}${after}`))).toBe(true);
          }
        }

        for (const rule of table.oneways) {
          const forwardExpanded = expandWith(expander, `${before}${rule.from}${after}`);
          const foldedFrom = defaultNormalizer.normalize(`${before}${rule.from}${after}`);
          expect(forwardExpanded).toContain(foldedFrom);
          for (const target of rule.to) {
            const foldedTarget = defaultNormalizer.normalize(`${before}${target}${after}`);
            expect(forwardExpanded).toContain(foldedTarget);

            const reverseExpanded = expandWith(expander, `${before}${target}${after}`);
            expect(reverseExpanded).toContain(foldedTarget);
            if (foldedTarget !== foldedFrom) {
              expect(reverseExpanded).not.toContain(foldedFrom);
            }
          }
        }

        const rawSourceExpanded = expandWith(expander, `${before}回复${after}`);
        const foldedReplyTarget = defaultNormalizer.normalize(`${before}回覆${after}`);
        const foldedReplySource = defaultNormalizer.normalize(`${before}回复${after}`);
        expect(rawSourceExpanded).toContain(foldedReplyTarget);
        expect(expandWith(expander, `${before}回復${after}`)).not.toContain(foldedReplyTarget);
        expect(expandWith(expander, `${before}回覆${after}`)).not.toContain(foldedReplySource);
      }),
      propertyOptions(150),
    );
  });

  it('rejects non-Han terms, lone terms, duplicate inputs and malformed arrows in parseAliases with line numbers', async () => {
    const hanTermArb = fc.constantFrom(...DISJOINT_HAN_TERMS);
    const nonHanTermArb = fc.constantFrom('TSMC', '123', 'AI計畫', '計畫!', '🙂', 'a_b');
    const prefixLinesArb = fc.array(fc.constantFrom('', '  # comment', '\t'), { maxLength: 3 });

    const invalidAliasArb = fc.oneof(
      fc.tuple(prefixLinesArb, hanTermArb).map(([prefix, lone]) => ({
        text: [...prefix, lone].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, hanTermArb, nonHanTermArb).map(([prefix, good, bad]) => ({
        text: [...prefix, `${good} ${bad}`].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, hanTermArb, nonHanTermArb, fc.boolean()).map(([prefix, good, bad, badOnLeft]) => ({
        text: [...prefix, badOnLeft ? `${bad} -> ${good}` : `${good} -> ${bad}`].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, fc.shuffledSubarray([...DISJOINT_HAN_TERMS], { minLength: 3, maxLength: 3 })).map(
        ([prefix, [a, b, c]]) => ({
          text: [...prefix, `${a} -> ${b} -> ${c}`].join('\n'),
          lineNo: prefix.length + 1,
        }),
      ),
      fc.tuple(prefixLinesArb, fc.shuffledSubarray([...DISJOINT_HAN_TERMS], { minLength: 3, maxLength: 3 })).map(
        ([prefix, [a, b, c]]) => ({
          text: [...prefix, `${a} ${b} -> ${c}`].join('\n'),
          lineNo: prefix.length + 1,
        }),
      ),
      fc.tuple(prefixLinesArb, fc.shuffledSubarray([...DISJOINT_HAN_TERMS], { minLength: 3, maxLength: 3 })).map(
        ([prefix, [a, b, c]]) => ({
          text: [...prefix, `${a} ${b}`, `${a} ${c}`].join('\n'),
          lineNo: prefix.length + 2,
        }),
      ),
      fc.tuple(prefixLinesArb, fc.shuffledSubarray([...DISJOINT_HAN_TERMS], { minLength: 3, maxLength: 3 })).map(
        ([prefix, [a, b, c]]) => ({
          text: [...prefix, `${a} -> ${b}`, `${a} -> ${c}`].join('\n'),
          lineNo: prefix.length + 2,
        }),
      ),
    );

    await fc.assert(
      fc.property(invalidAliasArb, ({ text, lineNo }) => {
        expect(() => parseAliases(text)).toThrow(new RegExp(`line ${lineNo}`, 'u'));
      }),
      propertyOptions(150),
    );
  });
});
