// Broken, search normalization diverges between indexing and snippet mapping, fails to fold variants idempotently, maps offsets across surrogate pairs, or accepts invalid char-variant tables.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createNormalizer,
  defaultNormalizer,
  parseCharVariants,
  type CharVariantPair,
} from '../../../src/domain/search/search-normalization.js';
import { propertyOptions } from '../../support/property.js';

const TW_VARIANT_PAIRS = [
  ['着', '著'],
  ['檐', '簷'],
  ['齶', '顎'],
  ['痹', '痺'],
  ['鮎', '鯰'],
  ['睾', '睪'],
  ['幺', '么'],
  ['潨', '潀'],
] as const;

const VARIANT_TOKENS = [
  '臺', '台', '檯', '裏', '裡', '髮', '發', '衞', '衛', '瞭', '甦', '藉',
  '臺灣', '台灣', '洗手臺', '洗手檯', '吧臺', '吧台', '櫃檯', '櫃台',
  '後臺面板', '電臺面試', '頭髮', '發展', '乾燥', '幹部', '發布', '發佈',
  '台積電', '台积电', '設備', '设备', '伺服器', '服務器', '軟體', '軟件',
  '計畫', '計劃', '回復', '回覆', '一隻', '只有',
  ...TW_VARIANT_PAIRS.flat(),
] as const;

const WIDTH_AND_ASCII_TOKENS = [
  'Ａ', 'Ｚ', 'ａ', 'ｚ', '０', '９', 'ＡＩ', '００５０', 'CoWoS', '①', '②',
  'A', 'Z', 'a', 'z', '0', '9', 'C#', 'TSMC',
] as const;

const COMBINING_AND_NFKC_TOKENS = [
  'e\u0301', 'a\u0308', 'o\u0302', 'u\u0308',
  '\u00A8', '\u00AF', '\u00B8', '\u02D8', '\u0301', '\u0308',
  '㍿', 'ﬁ', 'ﬃ', 'ｶﾞ', 'ﾊﾟ', 'ﷺ', '㋀', '㌀', '℃',
] as const;

const SURROGATE_AND_EMOJI_TOKENS = [
  '🙂', '🚀', '👨‍👩‍👧', '🇹🇼', '\u{20000}', '\u{20001}', '\u{2A6D6}',
] as const;

const WHITESPACE_TOKENS = [
  ' ', '\t', '\n', '\r\n', '\r', '\u00A0', '\u3000', '\u2003', '\u2002', '   ',
] as const;

const PUNCTUATION_TOKENS = [
  '、', '。', '—', '-', '_', '/', '(', ')', '「', '」', ':',
] as const;

const SAFE_HAN_POOL = [
  '甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸',
  '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉',
] as const;

const ATOMIC_RANGE_TOKENS = [
  '臺', '台', '着', '著', '檐', '簷', 'ＡＩ', '００５０', 'CoWoS',
  'e\u0301', '㍿', 'ﬁ', 'ｶﾞ', '🙂', '👨‍👩‍👧', '\u{20000}', '台積電', '頭髮',
] as const;

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

const wellFormedGraphemeStringArb = fc
  .string({ unit: 'grapheme-composite', minLength: 1, maxLength: 6 })
  .filter((value) => !hasUnpairedSurrogate(value));

const wellFormedUnicodeStringArb = fc
  .string({ unit: 'binary', minLength: 1, maxLength: 4 })
  .filter((value) => !hasUnpairedSurrogate(value));

const tokenArb = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom(...VARIANT_TOKENS) },
  { weight: 4, arbitrary: fc.constantFrom(...WIDTH_AND_ASCII_TOKENS) },
  { weight: 4, arbitrary: fc.constantFrom(...COMBINING_AND_NFKC_TOKENS) },
  { weight: 4, arbitrary: fc.constantFrom(...SURROGATE_AND_EMOJI_TOKENS) },
  { weight: 4, arbitrary: fc.constantFrom(...WHITESPACE_TOKENS) },
  { weight: 2, arbitrary: fc.constantFrom(...PUNCTUATION_TOKENS) },
  { weight: 1, arbitrary: wellFormedGraphemeStringArb },
  { weight: 1, arbitrary: wellFormedUnicodeStringArb },
);

const edgeSpaceArb = fc.constantFrom('', ' ', '\t', '\u3000', '\u00A0', '\u00A8', ' \n\t ');

const weightedTextArb = fc
  .tuple(edgeSpaceArb, fc.array(tokenArb, { minLength: 0, maxLength: 24 }), edgeSpaceArb)
  .map(([leading, parts, trailing]) => `${leading}${parts.join('')}${trailing}`);

const validVariantTableArb = fc
  .shuffledSubarray([...SAFE_HAN_POOL], { minLength: 2, maxLength: 10 })
  .chain((chars) =>
    fc
      .record({
        chainCount: fc.integer({ min: 1, max: Math.min(4, Math.floor(chars.length / 2)) }),
        eol: fc.constantFrom('\n', '\r\n'),
        withComments: fc.boolean(),
      })
      .map(({ chainCount, eol, withComments }) => {
        const pairs: CharVariantPair[] = [];
        const chains: string[][] = [];
        let cursor = 0;
        for (let i = 0; i < chainCount && cursor + 1 < chars.length; i += 1) {
          const remaining = chars.length - cursor;
          const length = i === 0 && remaining >= 3 ? 3 : 2;
          const slice = chars.slice(cursor, cursor + length);
          cursor += length;
          chains.push(slice);
          for (let j = 0; j < slice.length - 1; j += 1) {
            const from = slice[j];
            const to = slice[j + 1];
            if (from !== undefined && to !== undefined) pairs.push([from, to]);
          }
        }
        const lines = pairs.map(([from, to], idx) =>
          withComments && idx % 2 === 0 ? `${from} ${to} # inline note` : `${from} ${to}`,
        );
        const text = (withComments ? ['# header comment', '', ...lines, ''] : lines).join(eol);
        return { text, pairs, chains };
      }),
  );

describe('search-normalization properties', () => {
  it('matches normalize and normalizeWithMap across weighted Unicode and stays idempotent with collapsed whitespace', async () => {
    await fc.assert(
      fc.property(weightedTextArb, (raw) => {
        const normalized = defaultNormalizer.normalize(raw);
        const mapped = defaultNormalizer.normalizeWithMap(raw);
        const rawNormalized = defaultNormalizer.normalizeRaw(raw);
        const folded = defaultNormalizer.foldText(rawNormalized);

        expect(mapped.text).toBe(normalized);
        expect(folded).toBe(normalized);
        expect(defaultNormalizer.normalize(normalized)).toBe(normalized);
        expect(defaultNormalizer.normalizeRaw(rawNormalized)).toBe(rawNormalized);
        expect(defaultNormalizer.foldText(folded)).toBe(folded);

        expect(normalized.startsWith(' ')).toBe(false);
        expect(normalized.endsWith(' ')).toBe(false);
        expect(/[^\S ]/u.test(normalized)).toBe(false);
        expect(/  /u.test(normalized)).toBe(false);
      }),
      propertyOptions(150),
    );
  });

  it('folds TWVariants-specific character pairs identically in any surrounding context', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...TW_VARIANT_PAIRS),
        weightedTextArb,
        weightedTextArb,
        ([left, right], before, after) => {
          expect(defaultNormalizer.normalize(left)).toBe(defaultNormalizer.normalize(right));
          const leftText = `${before}${left}${after}`;
          const rightText = `${before}${right}${after}`;
          expect(defaultNormalizer.normalize(leftText)).toBe(defaultNormalizer.normalize(rightText));
          expect(defaultNormalizer.normalizeWithMap(leftText).text).toBe(defaultNormalizer.normalizeWithMap(rightText).text);
        },
      ),
      propertyOptions(150),
    );
  });

  it('maps any valid subrange back to tight, semantically aligned, monotonic UTF-16 ranges without splitting surrogate pairs', async () => {
    const textWithBoundsArb = weightedTextArb
      .map((raw) => ({ raw, mapped: defaultNormalizer.normalizeWithMap(raw) }))
      .filter(({ mapped }) => mapped.text.length > 0)
      .chain(({ raw, mapped }) => {
        const len = mapped.text.length;
        const rangeArb = fc
          .tuple(fc.integer({ min: 0, max: len - 1 }), fc.integer({ min: 1, max: len }))
          .map(([a, b]) => (a < b ? { start: a, end: b } : { start: b - 1, end: a + 1 }));
        return fc.tuple(fc.constant({ raw, mapped }), rangeArb, rangeArb);
      });

    await fc.assert(
      fc.property(textWithBoundsArb, ([{ raw, mapped }, first, second]) => {
        for (const sub of [first, second, { start: 0, end: mapped.text.length }]) {
          const range = mapped.originalRange(sub.start, sub.end);
          expect(range.start).toBeGreaterThanOrEqual(0);
          expect(range.start).toBeLessThan(range.end);
          expect(range.end).toBeLessThanOrEqual(raw.length);
          expect(splitsSurrogatePair(raw, range.start)).toBe(false);
          expect(splitsSurrogatePair(raw, range.end)).toBe(false);
          expect(hasUnpairedSurrogate(raw.slice(range.start, range.end))).toBe(false);

          const subTrimmed = mapped.text.slice(sub.start, sub.end).trim();
          if (subTrimmed.length > 0) {
            expect(defaultNormalizer.normalize(raw.slice(range.start, range.end))).toContain(subTrimmed);
          }
        }

        const r1 = mapped.originalRange(first.start, first.end);
        const r2 = mapped.originalRange(second.start, second.end);
        if (first.start <= second.start && first.end <= second.end) {
          expect(r1.start).toBeLessThanOrEqual(r2.start);
          expect(r1.end).toBeLessThanOrEqual(r2.end);
        }
        if (second.start <= first.start && second.end <= first.end) {
          expect(r2.start).toBeLessThanOrEqual(r1.start);
          expect(r2.end).toBeLessThanOrEqual(r1.end);
        }
      }),
      propertyOptions(150),
    );

    const tokenSequenceArb = fc.tuple(
      fc.constantFrom('', ' ', '\t', '\u3000'),
      fc.array(
        fc.tuple(
          fc.constantFrom(...ATOMIC_RANGE_TOKENS),
          fc.constantFrom(' ', '\t', '\n', '\u3000', '   ', ''),
        ),
        { minLength: 2, maxLength: 8 },
      ),
      fc.constantFrom('', ' ', '\t', '\u3000'),
    );

    await fc.assert(
      fc.property(tokenSequenceArb, ([leading, entries, trailing]) => {
        let raw = leading;
        let normCursor = 0;
        const expectedSpans: Array<{
          token: string;
          rawStart: number;
          rawEnd: number;
          normStart: number;
          normEnd: number;
        }> = [];

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (entry === undefined) continue;
          const [token, sep] = entry;
          const rawStart = raw.length;
          raw += token;
          const rawEnd = raw.length;
          const normToken = defaultNormalizer.normalize(token);
          const normStart = normCursor;
          const normEnd = normStart + normToken.length;
          expectedSpans.push({ token, rawStart, rawEnd, normStart, normEnd });
          normCursor = normEnd;
          if (i < entries.length - 1 && sep.length > 0) {
            raw += sep;
            normCursor += 1;
          }
        }
        raw += trailing;

        const mapped = defaultNormalizer.normalizeWithMap(raw);
        let previousEnd = 0;
        for (const item of expectedSpans) {
          const actual = mapped.originalRange(item.normStart, item.normEnd);
          expect(actual).toEqual({ start: item.rawStart, end: item.rawEnd });
          expect(raw.slice(actual.start, actual.end)).toBe(item.token);
          expect(previousEnd).toBeLessThanOrEqual(actual.start);
          previousEnd = actual.end;
        }
      }),
      propertyOptions(150),
    );
  });

  it('computes transitive closure, idempotence and map agreement for any valid char-variant supplement table', async () => {
    await fc.assert(
      fc.property(validVariantTableArb, weightedTextArb, ({ text, pairs, chains }, sample) => {
        const parsed = parseCharVariants(text);
        expect(parsed).toEqual(pairs);

        const normalizer = createNormalizer(parsed);
        for (const [from, to] of parsed) {
          expect(normalizer.normalize(from)).toBe(normalizer.normalize(to));
        }
        for (const chain of chains) {
          const head = chain[0];
          const tail = chain.at(-1);
          if (head !== undefined && tail !== undefined) {
            expect(normalizer.normalize(head)).toBe(normalizer.normalize(tail));
          }
        }

        const once = normalizer.normalize(sample);
        expect(normalizer.normalize(once)).toBe(once);
        expect(normalizer.normalizeWithMap(sample).text).toBe(once);
      }),
      propertyOptions(150),
    );
  });

  it('rejects malformed, non-single-Han, self-mapped, duplicate and conflicting char-variant rules', async () => {
    const hanArb = fc.constantFrom(...SAFE_HAN_POOL);
    const nonSingleHanArb = fc.constantFrom('A', 'Ａ', '1', '甲乙', '🙂', 'a1', '---');
    const prefixLinesArb = fc.array(fc.constantFrom('', '  # comment', '\t'), { maxLength: 3 });

    const invalidInputArb = fc.oneof(
      fc.tuple(prefixLinesArb, hanArb).map(([prefix, single]) => ({
        text: [...prefix, single].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, hanArb, hanArb, hanArb).map(([prefix, a, b, c]) => ({
        text: [...prefix, `${a} ${b} ${c}`].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, hanArb, nonSingleHanArb, fc.boolean()).map(([prefix, han, bad, swap]) => ({
        text: [...prefix, swap ? `${bad} ${han}` : `${han} ${bad}`].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, hanArb).map(([prefix, han]) => ({
        text: [...prefix, `${han} ${han}`].join('\n'),
        lineNo: prefix.length + 1,
      })),
      fc.tuple(prefixLinesArb, fc.shuffledSubarray([...SAFE_HAN_POOL], { minLength: 3, maxLength: 3 })).map(
        ([prefix, [from, to1, to2]]) => ({
          text: [...prefix, `${from} ${to1}`, `${from} ${to2}`].join('\n'),
          lineNo: prefix.length + 2,
        }),
      ),
    );

    await fc.assert(
      fc.property(invalidInputArb, ({ text, lineNo }) => {
        expect(() => parseCharVariants(text)).toThrow(new RegExp(`line ${lineNo}`, 'u'));
      }),
      propertyOptions(150),
    );

    const conflictingTargetsArb = fc.shuffledSubarray([...SAFE_HAN_POOL], { minLength: 2, maxLength: 2 });
    const equivalentVariantPairArb = fc.constantFrom(
      ['臺', '台'] as const,
      ['裏', '裡'] as const,
      ['髮', '發'] as const,
      ...TW_VARIANT_PAIRS,
    );

    await fc.assert(
      fc.property(equivalentVariantPairArb, conflictingTargetsArb, ([v1, v2], [target1, target2]) => {
        if (target1 === undefined || target2 === undefined) return;
        expect(() => createNormalizer([[v1, target1], [v2, target2]])).toThrow(/conflict/u);
      }),
      propertyOptions(150),
    );
  });
});
