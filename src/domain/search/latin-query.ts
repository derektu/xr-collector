import { QUERY_PARTS } from './fragment-query.js';
import type { SearchLexicon } from './search-lexicon.js';

export interface QueryTerm {
  text: string;
  phrase: boolean;
  alternatives?: string[];
}

export interface MarkedTerm {
  term: string;
  prefix: boolean;
}

export interface IndexedTerms {
  startingWith(prefix: string): Array<{ term: string; docs: number }>;
  exact(term: string): { term: string; docs: number } | undefined;
  isWord(word: string): boolean;
}

export interface WordMatch {
  tiers: string[];
  marked: MarkedTerm[];
}

const MAX_TYPO_VARIANTS = 100;
const MAX_CONCATENATED_TERMS = 8;
const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
const SPLIT_WORD = /^[a-z0-9]+( [a-z0-9]+)+$/u;

export function wordTokens(normalized: string, lexicon: SearchLexicon): string[] {
  return lexicon
    .cut(normalized)
    .filter(({ word }) => /[\p{L}\p{N}]/u.test(word))
    .map(({ word }) => splitLettersFromDigits(word));
}

export function typoCandidateTerms(words: string[]): Set<string> {
  return new Set(words.flatMap((text) => text.match(/(?<![a-z])[a-z]{4,}(?![a-z])/gu) ?? []));
}

export function queryTerms(rawNormalized: string, lexicon: SearchLexicon, expandAliases = true): QueryTerm[] {
  const terms: QueryTerm[] = [];
  const seenHan = new Set<string>();

  const pushHanTerm = (term: QueryTerm) => {
    const key = `${term.phrase ? 'P' : 'T'}:${term.text}:${(term.alternatives ?? []).join('|')}`;
    if (seenHan.has(key)) return;
    seenHan.add(key);
    terms.push(term);
  };

  for (const [, quoted, bare] of rawNormalized.matchAll(QUERY_PARTS)) {
    if (quoted !== undefined) {
      const foldedQuoted = lexicon.normalizer.foldText(quoted);
      const text = wordTokens(foldedQuoted, lexicon).join(' ');
      if (!text) continue;
      if (hasHan(foldedQuoted)) {
        const expanded = expandAliases ? lexicon.aliases.expandFragment(quoted, foldedQuoted) : [foldedQuoted];
        const altTokenStrings = new Set<string>([text]);
        for (const alt of expanded) {
          if (alt === foldedQuoted) continue;
          const tokenized = wordTokens(alt, lexicon).join(' ');
          if (tokenized) altTokenStrings.add(tokenized);
        }
        pushHanTerm(altTokenStrings.size > 1 ? { text, phrase: true, alternatives: [...altTokenStrings] } : { text, phrase: true });
      } else {
        terms.push({ text, phrase: true });
      }
      continue;
    }

    if (bare === undefined) continue;
    const rawChars = [...bare];
    const foldedBare = lexicon.normalizer.foldText(bare);
    let charCursor = 0;
    for (const { word } of lexicon.cut(foldedBare)) {
      const len = [...word].length;
      const rawSlice = rawChars.slice(charCursor, charCursor + len).join('');
      charCursor += len;
      if (!/[\p{L}\p{N}]/u.test(word)) continue;

      const split = splitLettersFromDigits(word);
      if (SPLIT_WORD.test(split)) {
        terms.push({ text: split, phrase: true });
      } else {
        const rawSplitChars = [...splitLettersFromDigits(rawSlice)];
        let subCursor = 0;
        for (const match of split.matchAll(/[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu)) {
          const part = match[0];
          const partLen = [...part].length;
          const rawSubSlice = rawSplitChars.slice(subCursor, subCursor + partLen).join('');
          subCursor += partLen;
          if (!/[\p{L}\p{N}]/u.test(part)) continue;
          if (hasHan(part)) {
            let alternatives: string[] | undefined;
            if (expandAliases) {
              const expanded = lexicon.aliases.expandFragment(rawSubSlice, part);
              if (expanded.length > 1) {
                const tokenized = new Set<string>([part]);
                for (const alt of expanded) {
                  if (alt === part) continue;
                  const altText = wordTokens(alt, lexicon).join(' ');
                  if (altText) tokenized.add(altText);
                }
                if (tokenized.size > 1) alternatives = [...tokenized];
              }
            }
            pushHanTerm(alternatives ? { text: part, phrase: false, alternatives } : { text: part, phrase: false });
          } else {
            terms.push({ text: part, phrase: false });
          }
        }
      }
    }
  }
  return terms;
}

interface Entry {
  term: QueryTerm;
  word: boolean;
  prefix: boolean;
  strict: string;
  exact: string;
  variants: string[];
}

export function wordMatch(terms: QueryTerm[], indexed: IndexedTerms): WordMatch {
  const last = terms.length - 1;
  const entries: Entry[] = terms.map((term, index) => {
    const word = !term.phrase && /^[a-z0-9]+$/u.test(term.text);
    const letters = !term.phrase && /^[a-z]+$/u.test(term.text);
    const prefix = word && index === last;
    const typos = letters ? typoVariants(term.text, prefix, indexed) : [];
    const splits = letters ? splitsOf(term.text, indexed) : [];
    const alternatives = term.alternatives && term.alternatives.length > 1 ? term.alternatives : null;
    const strict = alternatives ? `(${alternatives.map(quote).join(' OR ')})` : quote(term.text);
    const exact = alternatives ? strict : prefix ? `${quote(term.text)}*` : strict;
    return { term, word, prefix, strict, exact, variants: [...typos, ...splits] };
  });

  const concatenations = new Set<string>();
  const joined = (index: number): string | null => {
    const left = entries[index];
    const right = entries[index + 1];
    if (!left || !right || !left.word || !right.word || entries.length > MAX_CONCATENATED_TERMS) return null;
    const text = left.term.text + right.term.text;
    if (splitLettersFromDigits(text) !== text) return null;
    concatenations.add(text);
    return right.prefix ? `${quote(text)}*` : quote(text);
  };
  const from = (index: number): string | null => {
    const entry = entries[index];
    if (!entry) return null;
    const options = [entry.exact, ...entry.variants.map(quote)];
    const single = allOf(anyOf(options), from(index + 1));
    const pair = joined(index);
    return pair ? `(${single} OR ${allOf(pair, from(index + 2))})` : single;
  };

  const tiers = [...new Set([
    entries.map((entry) => entry.strict).join(' AND '),
    entries.map((entry) => entry.exact).join(' AND '),
    from(0) ?? '',
  ])];
  const marked = [
    ...entries.filter((entry) => entry.term.phrase || entry.word).map((entry) => ({
      term: entry.term.text,
      prefix: entry.term.phrase ? false : entry.prefix,
    })),
    ...[...entries.flatMap((entry) => entry.variants), ...concatenations].map((term) => ({ term, prefix: false })),
  ];
  return { tiers, marked };
}

function splitLettersFromDigits(word: string): string {
  return word.replace(/(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/gu, ' ');
}

function typoBudget(length: number): number {
  if (length >= 9) return 2;
  if (length >= 5) return 1;
  return 0;
}

function typoVariants(term: string, prefix: boolean, indexed: IndexedTerms): string[] {
  const allowed = typoBudget(term.length);
  const first = term[0];
  if (allowed === 0 || first === undefined) return [];
  const found = new Map<string, number>();
  const rest = term.slice(1);
  const fits = prefix ? prefixWithinDistance : withinDistance;
  for (const { term: candidate, docs } of indexed.startingWith(first)) {
    if (prefix ? candidate.startsWith(term) : candidate === term) continue;
    if (fits(rest, candidate.slice(1), allowed)) found.set(candidate, docs);
  }
  if (allowed === 2) {
    const guesses = new Set([rest, ...LETTERS.flatMap((letter) => [letter + rest, letter + term])]);
    guesses.delete(term);
    for (const guess of guesses) {
      const rows = prefix ? indexed.startingWith(guess) : [indexed.exact(guess)].filter((row) => row !== undefined);
      for (const { term: candidate, docs } of rows) found.set(candidate, docs);
    }
  }
  return [...found].sort((left, right) => right[1] - left[1]).slice(0, MAX_TYPO_VARIANTS).map(([candidate]) => candidate);
}

function splitsOf(word: string, indexed: IndexedTerms): string[] {
  const splits: string[] = [];
  for (let at = 1; at < word.length; at += 1) {
    const left = word.slice(0, at);
    const right = word.slice(at);
    if (indexed.isWord(left) && indexed.isWord(right)) splits.push(`${left} ${right}`);
  }
  return splits;
}

function anyOf(options: string[]): string {
  const first = options[0];
  return options.length === 1 && first !== undefined ? first : `(${options.join(' OR ')})`;
}

function allOf(first: string, rest: string | null): string {
  return rest === null ? first : `${first} AND ${rest}`;
}

function quote(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

function hasHan(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

function prefixWithinDistance(typed: string, candidate: string, limit: number): boolean {
  if (candidate.length < typed.length - limit) return false;
  const rows = distanceRows(typed, candidate, limit);
  return rows !== null && Math.min(...rows) <= limit;
}

function withinDistance(left: string, right: string, limit: number): boolean {
  if (Math.abs(left.length - right.length) > limit) return false;
  const rows = distanceRows(left, right, limit);
  const finalDistance = rows?.[right.length];
  return finalDistance !== undefined && finalDistance <= limit;
}

function distanceRows(a: string, b: string, limit: number): number[] | null {
  let previous2: number[] | null = null;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const up = (previous[j] ?? limit + 1) + 1;
      const left = (current[j - 1] ?? limit + 1) + 1;
      const diag = (previous[j - 1] ?? limit + 1) + (a[i - 1] === b[j - 1] ? 0 : 1);
      let value = Math.min(up, left, diag);
      if (previous2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, (previous2[j - 2] ?? limit + 1) + 1);
      }
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return null;
    previous2 = previous;
    previous = current;
  }
  return previous;
}
