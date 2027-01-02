import type { SearchLexicon } from './search-lexicon.js';

export interface FragmentQueryPlan {
  rawNormalized: string;
  fragmentGroups: string[][];
  latinQuery: string;
  hasHan: boolean;
}

export const QUERY_PARTS = /"([^"]*)"|([^"\s]+)/gu;

const CODE_WIDTH = 5;
const END_OF_FIELD = 'z'.repeat(CODE_WIDTH);

export const FRAGMENT_PREFIX = CODE_WIDTH;

export function planFragmentQuery(rawQuery: string, lexicon: SearchLexicon): FragmentQueryPlan {
  const rawNormalized = lexicon.normalizer.normalizeRaw(rawQuery);
  const groupMap = new Map<string, string[]>();
  const latinTerms: string[] = [];

  const addFragment = (raw: string, folded: string) => {
    const variants = lexicon.aliases.expandFragment(raw, folded);
    const key = JSON.stringify(variants);
    if (!groupMap.has(key)) groupMap.set(key, variants);
  };

  for (const [, quoted, bare] of rawNormalized.matchAll(QUERY_PARTS)) {
    if (quoted !== undefined) {
      const foldedQuoted = lexicon.normalizer.foldText(quoted);
      if (hasHan(foldedQuoted)) addFragment(quoted, foldedQuoted);
      else if (foldedQuoted) latinTerms.push(`"${foldedQuoted}"`);
      continue;
    }
    if (bare === undefined) continue;
    const rawChars = [...bare];
    const foldedBare = lexicon.normalizer.foldText(bare);
    let charCursor = 0;
    let unknownRaw = '';
    let unknownFolded = '';
    for (const { word } of lexicon.cut(foldedBare)) {
      const len = [...word].length;
      const rawSlice = rawChars.slice(charCursor, charCursor + len).join('');
      charCursor += len;
      if (isSingleHan(word)) {
        unknownRaw += rawSlice;
        unknownFolded += word;
        continue;
      }
      if (unknownFolded) {
        addFragment(unknownRaw, unknownFolded);
        unknownRaw = '';
        unknownFolded = '';
      }
      if (hasHan(word)) addFragment(rawSlice, word);
      else if (/[\p{L}\p{N}]/u.test(word)) latinTerms.push(word);
    }
    if (unknownFolded) addFragment(unknownRaw, unknownFolded);
  }

  return {
    rawNormalized,
    fragmentGroups: [...groupMap.values()],
    latinQuery: latinTerms.join(' '),
    hasHan: groupMap.size > 0,
  };
}

export function fragmentTokens(normalized: string): string {
  const codes = [...normalized].map(encodeCodePoint);
  return codes.map((code, index) => code + (codes[index + 1] ?? END_OF_FIELD)).join(' ');
}

export function fragmentGroupExpression(variants: readonly string[]): string {
  const first = variants[0];
  if (variants.length === 1 && first !== undefined) return fragmentExpression(first);
  return `(${variants.map(fragmentExpression).join(' OR ')})`;
}

function fragmentExpression(fragment: string): string {
  const codes = [...fragment].map(encodeCodePoint);
  const first = codes[0];
  if (codes.length === 1 && first !== undefined) return `${first}*`;
  const bigrams: string[] = [];
  for (let index = 0; index < codes.length - 1; index += 1) {
    const left = codes[index];
    const right = codes[index + 1];
    if (left !== undefined && right !== undefined) bigrams.push(left + right);
  }
  return `"${bigrams.join(' ')}"`;
}

function encodeCodePoint(character: string): string {
  let value = character.codePointAt(0) ?? 0;
  let code = '';
  while (code.length < CODE_WIDTH) {
    code = String.fromCharCode(97 + (value % 26)) + code;
    value = Math.floor(value / 26);
  }
  return code;
}

function hasHan(value: string): boolean {
  return /\p{Script=Han}/u.test(value);
}

function isSingleHan(value: string): boolean {
  return /^\p{Script=Han}$/u.test(value);
}
