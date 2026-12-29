// Broken, search normalization diverges between indexing and snippet mapping, fails to fold variants idempotently, or maps offsets across surrogate pairs.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { defaultNormalizer } from '../../../src/domain/search/search-normalization.js';
import { propertyOptions } from '../../support/property.js';

const VARIANT_TOKENS = [
  '臺', '台', '檯', '裏', '裡', '髮', '發', '衞', '衛', '瞭', '甦', '藉',
  '着', '著', '檐', '簷', '臺灣', '台灣', '洗手臺', '洗手檯', '吧臺', '吧台',
  '頭髮', '發展', '乾燥', '幹部', '台積電', '台积电', '軟體', '軟件', '計畫', '計劃',
] as const;

const WIDTH_AND_ASCII_TOKENS = [
  'Ａ', 'Ｚ', 'ａ', 'ｚ', '０', '９', 'ＡＩ', '００５０', 'CoWoS', '①', 'A', 'z', '0', 'C#', 'TSMC',
] as const;

const COMBINING_AND_NFKC_TOKENS = [
  'e\u0301', 'a\u0308', 'o\u0302', '\u00A8', '\u00AF', '\u0301',
  '㍿', 'ﬁ', 'ﬃ', 'ｶﾞ', 'ﾊﾟ', 'ﷺ', '㋀', '℃',
] as const;

const SURROGATE_AND_EMOJI_TOKENS = [
  '🙂', '🚀', '👨‍👩‍👧', '🇹🇼', '\u{20000}', '\u{20001}', '\u{2A6D6}',
] as const;

const WHITESPACE_TOKENS = [
  ' ', '\t', '\n', '\r\n', '\r', '\u00A0', '\u3000', '\u2003', '   ',
] as const;

const PUNCTUATION_TOKENS = ['、', '。', '—', '-', '_', '/', '(', ')', '「', '」', ':'] as const;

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
        const expectedSpans: Array<{ token: string; rawStart: number; rawEnd: number; normStart: number; normEnd: number }> = [];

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
});
