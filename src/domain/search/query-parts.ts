import type { SearchLexicon } from './search-lexicon.js';

const QUERY_PARTS = /"([^"]*)"|([^"\s]+)/gu;

interface AlignedWord {
  raw: string;
  folded: string;
}

type QueryPart =
  | { kind: 'quoted'; raw: string; folded: string }
  | { kind: 'bare'; words: Iterable<AlignedWord> };

export function hasHan(value: string): boolean {
  return /\p{Script=Han}/u.test(value);
}

export function* alignByCodePoints(raw: string, foldedParts: Iterable<string>): Generator<AlignedWord> {
  const rawChars = [...raw];
  let cursor = 0;
  for (const folded of foldedParts) {
    const length = [...folded].length;
    const slice = rawChars.slice(cursor, cursor + length).join('');
    cursor += length;
    yield { raw: slice, folded };
  }
}

export function* iterQueryParts(rawNormalized: string, lexicon: SearchLexicon): Generator<QueryPart> {
  for (const [, quoted, bare] of rawNormalized.matchAll(QUERY_PARTS)) {
    if (quoted !== undefined) {
      yield { kind: 'quoted', raw: quoted, folded: lexicon.normalizer.foldText(quoted) };
      continue;
    }
    if (bare === undefined) continue;
    const foldedBare = lexicon.normalizer.foldText(bare);
    yield {
      kind: 'bare',
      words: alignByCodePoints(bare, lexicon.cut(foldedBare).map(({ word }) => word)),
    };
  }
}
