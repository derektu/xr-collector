// Broken, search snippets corrupt original text, split UTF-16 surrogate pairs, emit malformed or empty <mark> tags, or fail to highlight hits across chunk boundaries.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { MarkedTerm } from '../../../src/domain/search/latin-query.js';
import { defaultNormalizer } from '../../../src/domain/search/search-normalization.js';
import { searchSnippet } from '../../../src/domain/search/search-snippet.js';
import { propertyOptions } from '../../support/property.js';

const BODY_TOKENS = [
  '台灣', '臺灣', '台積電', '台积电', '洗手臺', '洗手檯', '頭髮', '發展',
  '計畫', '計劃', 'ＡＩ', 'CoWoS', '００５０', '①', '㍿', 'ﬁ', 'e\u0301',
  '🙂', '🚀', '👨‍👩‍👧', '\u{20000}',
  'alpha', 'alphabet', 'beta', 'gamma', 'delta', '2026', 'report',
  ' ', '\t', '\n', '\u3000', '、', '。', '，', '-', '/',
] as const;

const FILLER_UNITS = [
  '甲', '乙', '丙', '丁', 'a', 'b', '🙂', '臺', 'Ａ', '㍿', ' ',
] as const;

const SURROGATE_TAIL_UNITS = [
  '🙂', '🚀', '\u{20000}', '👨‍👩‍👧', '甲', 'a',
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

function inspectMarkedSnippet(snippet: string): { stripped: string; marks: string[] } {
  const marks: string[] = [];
  let stripped = '';
  let index = 0;
  let open = false;
  let currentMark = '';

  while (index < snippet.length) {
    if (snippet.startsWith('<mark>', index)) {
      expect(open).toBe(false);
      open = true;
      currentMark = '';
      index += '<mark>'.length;
      continue;
    }
    if (snippet.startsWith('</mark>', index)) {
      expect(open).toBe(true);
      expect(currentMark.length).toBeGreaterThan(0);
      marks.push(currentMark);
      open = false;
      index += '</mark>'.length;
      continue;
    }
    const ch = snippet[index] ?? '';
    stripped += ch;
    if (open) currentMark += ch;
    index += 1;
  }

  expect(open).toBe(false);
  if (stripped.startsWith('…')) stripped = stripped.slice(1);
  if (stripped.endsWith('…')) stripped = stripped.slice(0, -1);
  return { stripped, marks };
}

const shortBodyArb = fc
  .array(fc.constantFrom(...BODY_TOKENS), { minLength: 1, maxLength: 60 })
  .map((parts) => parts.join(''));

const longTailArb = fc
  .tuple(
    fc.constantFrom('', 'x'),
    fc.array(fc.constantFrom(...SURROGATE_TAIL_UNITS), { minLength: 120, maxLength: 180 }),
  )
  .map(([oddPad, units]) => `${oddPad}${units.join('')}`);

const fragmentCandidateArb = fc.constantFrom(
  '台積電', '台灣', '洗手台', '頭髮', '發展', '計畫', 'ai', 'cowos', '0050', '株式会社', 'fi', '🙂',
);

const termCandidateArb: fc.Arbitrary<MarkedTerm> = fc.constantFrom(
  { term: 'alpha', prefix: false },
  { term: 'alpha', prefix: true },
  { term: 'beta', prefix: false },
  { term: 'alpha beta', prefix: false },
  { term: '2026', prefix: false },
  { term: 'rep', prefix: true },
);

describe('searchSnippet properties', () => {
  it('preserves an exact original substring with balanced non-empty <mark> tags and intact surrogate pairs', async () => {
    const bodyArb = fc.oneof(
      { weight: 2, arbitrary: shortBodyArb },
      { weight: 1, arbitrary: fc.tuple(shortBodyArb, longTailArb).map(([head, tail]) => `${head}${tail}`) },
    );

    await fc.assert(
      fc.property(
        bodyArb,
        fc.array(fragmentCandidateArb, { minLength: 0, maxLength: 3 }),
        fc.array(termCandidateArb, { minLength: 0, maxLength: 3 }),
        (body, rawFragments, terms) => {
          const normalizedBody = defaultNormalizer.normalize(body);
          const fragments = [...new Set(rawFragments.map((value) => defaultNormalizer.normalize(value)).filter(Boolean))];
          const snippet = searchSnippet(body, normalizedBody, { fragments, terms }, defaultNormalizer);

          expect(hasUnpairedSurrogate(snippet)).toBe(false);
          const { stripped, marks } = inspectMarkedSnippet(snippet);
          expect(body.includes(stripped)).toBe(true);

          if (fragments.length === 0 && terms.length === 0) {
            expect(marks).toEqual([]);
          }
        },
      ),
      propertyOptions(150),
    );
  });

  it('highlights at least one matching span when normalizedBody contains the non-empty query fragment', async () => {
    const hittingCaseArb = shortBodyArb
      .map((body) => ({ body, normalizedBody: defaultNormalizer.normalize(body) }))
      .filter(({ normalizedBody }) => [...normalizedBody].length >= 1)
      .chain(({ body, normalizedBody }) => {
        const chars = [...normalizedBody];
        const maxLen = Math.min(8, chars.length);
        return fc
          .tuple(
            fc.constant({ body, normalizedBody }),
            fc.integer({ min: 0, max: chars.length - 1 }),
            fc.integer({ min: 1, max: maxLen }),
          )
          .map(([base, start, len]) => {
            const slice = chars.slice(start, Math.min(chars.length, start + len)).join('').trim();
            return { ...base, fragment: slice };
          })
          .filter(({ fragment }) => fragment.length > 0);
      });

    await fc.assert(
      fc.property(hittingCaseArb, ({ body, normalizedBody, fragment }) => {
        const snippet = searchSnippet(body, normalizedBody, { fragments: [fragment], terms: [] }, defaultNormalizer);

        expect(hasUnpairedSurrogate(snippet)).toBe(false);
        const { stripped, marks } = inspectMarkedSnippet(snippet);
        expect(body.includes(stripped)).toBe(true);
        expect(marks.length).toBeGreaterThanOrEqual(1);
        expect(marks.some((marked) => defaultNormalizer.normalize(marked).includes(fragment))).toBe(true);
      }),
      propertyOptions(150),
    );
  });

  it('highlights overlapping fragments and English prefix or multi-word terms without nesting <mark> tags', async () => {
    const multiHitBodyArb = fc
      .tuple(
        fc.array(fc.constantFrom(...BODY_TOKENS), { minLength: 0, maxLength: 10 }),
        fc.constantFrom('台積電ＡＩ', '台积电AI', '臺灣洗手臺', 'alphabet report 2026', 'alpha beta gamma'),
        fc.array(fc.constantFrom(...BODY_TOKENS), { minLength: 0, maxLength: 10 }),
      )
      .map(([before, middle, after]) => `${before.join('')} ${middle} ${after.join('')}`);

    await fc.assert(
      fc.property(multiHitBodyArb, (body) => {
        const normalizedBody = defaultNormalizer.normalize(body);
        const matches = {
          fragments: [
            defaultNormalizer.normalize('台積'),
            defaultNormalizer.normalize('積電'),
            defaultNormalizer.normalize('台灣'),
            defaultNormalizer.normalize('洗手台'),
          ],
          terms: [
            { term: 'alpha', prefix: true },
            { term: 'alpha beta', prefix: false },
            { term: 'report', prefix: false },
          ],
        };
        const snippet = searchSnippet(body, normalizedBody, matches, defaultNormalizer);

        expect(hasUnpairedSurrogate(snippet)).toBe(false);
        const { stripped, marks } = inspectMarkedSnippet(snippet);
        expect(body.includes(stripped)).toBe(true);
        expect(marks.length).toBeGreaterThanOrEqual(1);
      }),
      propertyOptions(150),
    );
  });

  it('highlights matches across the 2000-character chunk boundary and crops trailing surrogate pairs cleanly', async () => {
    const longBoundaryCaseArb = fc.record({
      oddPad: fc.constantFrom('', 'x'),
      filler: fc.constantFrom(...FILLER_UNITS),
      prefixUnits: fc.integer({ min: 1000, max: 2050 }),
      spaceChar: fc.constantFrom(' ', '\u3000', '\t'),
      spaceCount: fc.oneof(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 80, max: 150 }),
      ),
      left: fc.constantFrom('計', '臺', 'Ａ', '🙂計'),
      right: fc.constantFrom('畫', '灣', 'Ｉ', '畫🚀'),
      suffix: longTailArb,
    });

    await fc.assert(
      fc.property(longBoundaryCaseArb, ({ oddPad, filler, prefixUnits, spaceChar, spaceCount, left, right, suffix }) => {
        const prefix = `${filler.repeat(prefixUnits)}${oddPad}`;
        const body = `${prefix}${left}${spaceChar.repeat(spaceCount)}${right}${suffix}`;
        const normalizedBody = defaultNormalizer.normalize(body);
        const query = defaultNormalizer.normalize(`${left} ${right}`);
        const snippet = searchSnippet(body, normalizedBody, { fragments: [query], terms: [] }, defaultNormalizer);

        expect(snippet.endsWith('…')).toBe(true);
        expect(hasUnpairedSurrogate(snippet)).toBe(false);
        const { stripped, marks } = inspectMarkedSnippet(snippet);
        expect(body.includes(stripped)).toBe(true);
        expect(marks.length).toBeGreaterThanOrEqual(1);
        expect(marks.some((marked) => defaultNormalizer.normalize(marked).includes(query))).toBe(true);
      }),
      propertyOptions(150),
    );
  });
});
