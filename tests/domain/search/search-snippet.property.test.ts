// Broken, search snippets corrupt original text, split UTF-16 surrogate pairs, or emit malformed or empty <mark> tags.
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
  'alpha', 'alphabet', 'beta', 'gamma', '2026', 'report',
  ' ', '\t', '\n', '\u3000', '、', '。', '-', '/',
] as const;

const SURROGATE_TAIL_UNITS = ['🙂', '🚀', '\u{20000}', '👨‍👩‍👧', '甲', 'a'] as const;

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

const shortBodyArb = fc.array(fc.constantFrom(...BODY_TOKENS), { minLength: 1, maxLength: 60 }).map((parts) => parts.join(''));
const longTailArb = fc
  .tuple(fc.constantFrom('', 'x'), fc.array(fc.constantFrom(...SURROGATE_TAIL_UNITS), { minLength: 120, maxLength: 180 }))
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
});
