import { hasHan, iterQueryParts } from './query-parts.js';
import type { SearchLexicon } from './search-lexicon.js';

export interface FragmentQueryPlan {
  rawNormalized: string;
  fragmentGroups: string[][];
  latinQuery: string;
  hasHan: boolean;
}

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

  for (const part of iterQueryParts(rawNormalized, lexicon)) {
    if (part.kind === 'quoted') {
      if (hasHan(part.folded)) addFragment(part.raw, part.folded);
      else if (part.folded) latinTerms.push(`"${part.folded}"`);
      continue;
    }
    let unknownRaw = '';
    let unknownFolded = '';
    for (const { raw, folded } of part.words) {
      if (isSingleHan(folded)) {
        unknownRaw += raw;
        unknownFolded += folded;
        continue;
      }
      if (unknownFolded) {
        addFragment(unknownRaw, unknownFolded);
        unknownRaw = '';
        unknownFolded = '';
      }
      if (hasHan(folded)) addFragment(raw, folded);
      else if (/[\p{L}\p{N}]/u.test(folded)) latinTerms.push(folded);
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

function isSingleHan(value: string): boolean {
  return /^\p{Script=Han}$/u.test(value);
}
