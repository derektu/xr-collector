import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from '../../shared/lib/errors.js';
import { createAliasExpander, parseAliases, type AliasDefinition, type AliasExpander } from './search-aliases.js';
import {
  createNormalizer,
  defaultNormalizer,
  parseCharVariants,
  stripComment,
  type CharVariantPair,
  type Normalizer,
} from './search-normalization.js';

export interface LexiconEntry {
  word: string;
  frequency: number;
}

export interface LexiconToken {
  word: string;
  start: number;
  end: number;
}

export interface CreateSearchLexiconOptions {
  entries?: readonly LexiconEntry[];
  domainTerms?: readonly string[];
  charVariants?: readonly CharVariantPair[];
  aliases?: readonly AliasDefinition[];
}

export interface SearchLexicon {
  readonly fingerprint: string;
  readonly normalizer: Normalizer;
  readonly aliases: AliasExpander;
  cut(text: string): LexiconToken[];
}

interface Dictionary {
  frequencies: Map<string, number>;
  total: number;
  longest: number;
}

const WORD_CHARACTER = /^[\p{Script=Han}A-Za-z0-9+#&._%-]$/u;
const CHAR_VARIANTS_FILE = 'char-variants.txt';
const ALIASES_FILE = 'aliases.txt';
const DOMAIN_TERMS_FILE = 'domain-terms.txt';

export function parseLexicon(text: string): LexiconEntry[] {
  const entries: LexiconEntry[] = [];
  const seenWords = new Set<string>();
  let lineNumber = 0;
  for (const rawLine of text.split(/\r?\n/u)) {
    lineNumber += 1;
    const line = stripComment(rawLine).trim();
    if (line.length === 0) continue;
    const fields = line.split(/\s+/u);
    const word = fields[0];
    const count = fields[1];
    if (fields.length < 2 || fields.length > 3 || word === undefined || count === undefined || !/^[0-9]+$/u.test(count)) {
      throw new Error(`Search lexicon line ${lineNumber} must be word frequency [tag].`);
    }
    const frequency = Number(count);
    if (!Number.isSafeInteger(frequency) || frequency <= 0 || seenWords.has(word)) {
      throw new Error(`Search lexicon line ${lineNumber} has an invalid frequency or duplicate word.`);
    }
    seenWords.add(word);
    entries.push({ word, frequency });
  }
  return entries;
}

export function parseDomainTerms(text: string): string[] {
  return text.split(/\r?\n/u).flatMap((rawLine) => {
    const line = stripComment(rawLine).trim();
    return line === '' ? [] : [line];
  });
}

export function createSearchLexicon({
  entries = [],
  domainTerms = [],
  charVariants = [],
  aliases = [],
}: CreateSearchLexiconOptions = {}): SearchLexicon {
  const normalizer = charVariants.length > 0 ? createNormalizer(charVariants) : defaultNormalizer;
  const aliasExpander = createAliasExpander(normalizer, aliases);
  const allDomainTerms = [...new Set([...domainTerms, ...aliasExpander.protectedTerms])];

  const general = buildDictionary(entries.map(({ word, frequency }) => ({ word: normalizeWord(word, normalizer), frequency })));
  const dictionary = addDomainTerms(
    general,
    allDomainTerms.map((term) => normalizeWord(term, normalizer)),
  );
  const listed = [...dictionary.frequencies].map(([word, frequency]) => `${word} ${frequency}`).sort();
  return {
    fingerprint: createHash('sha256').update(listed.join('\n')).digest('hex'),
    normalizer,
    aliases: aliasExpander,
    cut: (normalized) => cut(normalized, dictionary),
  };
}

export async function loadSearchLexicon(lexiconPath: string): Promise<SearchLexicon> {
  const absoluteLexicon = path.resolve(lexiconPath);
  const directory = path.dirname(absoluteLexicon);
  const lexiconText = await readRequiredUtf8(absoluteLexicon);
  const entries = parseLexicon(lexiconText);
  if (entries.length === 0) throw new Error('Search lexicon total frequency is invalid.');

  const [charVariantsText, aliasesText, domainTermsText] = await Promise.all([
    readOptionalUtf8(path.join(directory, CHAR_VARIANTS_FILE)),
    readOptionalUtf8(path.join(directory, ALIASES_FILE)),
    readOptionalUtf8(path.join(directory, DOMAIN_TERMS_FILE)),
  ]);

  const charVariants = charVariantsText !== null ? parseCharVariants(charVariantsText) : [];
  const aliases = aliasesText !== null ? parseAliases(aliasesText) : [];
  const domainTerms = domainTermsText !== null ? parseDomainTerms(domainTermsText) : [];

  return createSearchLexicon({ entries, domainTerms, charVariants, aliases });
}

async function readRequiredUtf8(filePath: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    throw new Error(`Search lexicon resource is missing: ${filePath}.`, { cause: error });
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`Search lexicon is not valid UTF-8: ${filePath}.`, { cause: error });
  }
}

async function readOptionalUtf8(filePath: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw new Error(`Search lexicon resource could not be read: ${filePath}.`, { cause: error });
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`Search lexicon resource is not valid UTF-8: ${filePath}.`, { cause: error });
  }
}

function normalizeWord(original: string, normalizer: Normalizer): string {
  const word = normalizer.normalize(original);
  if (word === '' || ![...word].every((character) => WORD_CHARACTER.test(character))) {
    throw new Error(`Search lexicon term must contain only Han, ASCII alphanumeric or + # & . _ % -: "${original}".`);
  }
  return word;
}

function buildDictionary(entries: Iterable<LexiconEntry>): Dictionary {
  const frequencies = new Map<string, number>();
  for (const { word, frequency } of entries) frequencies.set(word, (frequencies.get(word) ?? 0) + frequency);
  let total = 0;
  let longest = 1;
  for (const [word, frequency] of frequencies) {
    const counted = Math.max(1, frequency);
    frequencies.set(word, counted);
    total += counted;
    longest = Math.max(longest, [...word].length);
  }
  return { frequencies, total: Math.max(1, total), longest };
}

function addDomainTerms(general: Dictionary, terms: string[]): Dictionary {
  const added = terms.map((word) => {
    const likelihood = cut(word, general)
      .map((part) => (general.frequencies.get(part.word) ?? 1) / general.total)
      .reduce((product, share) => product * share, 1);
    const enoughToStayWhole = Math.floor(likelihood * general.total) + 1;
    return { word, frequency: Math.max(enoughToStayWhole, general.frequencies.get(word) ?? 0) };
  });
  const frequencies = new Map(general.frequencies);
  for (const { word, frequency } of added) frequencies.set(word, frequency);
  return buildDictionary([...frequencies].map(([word, frequency]) => ({ word, frequency })));
}

function cut(text: string, dictionary: Dictionary): LexiconToken[] {
  const tokens: LexiconToken[] = [];
  const runs = /[\p{Script=Han}A-Za-z0-9+#&._%-]+|[^]/gu;
  for (const match of text.matchAll(runs)) {
    const run = match[0];
    const index = match.index;
    const firstPoint = run.codePointAt(0);
    if (firstPoint !== undefined && WORD_CHARACTER.test(String.fromCodePoint(firstPoint))) {
      tokens.push(...cutRun(run, index, dictionary));
    } else {
      tokens.push({ word: run, start: index, end: index + run.length });
    }
  }
  return tokens;
}

function cutRun(run: string, offset: number, { frequencies, total, longest }: Dictionary): LexiconToken[] {
  const starts: number[] = [0];
  let cursor = 0;
  for (const character of run) {
    cursor += character.length;
    starts.push(cursor);
  }
  const last = starts.length - 1;
  const logTotal = Math.log(total);

  const best: Array<{ score: number; next: number }> = new Array<{ score: number; next: number }>(starts.length);
  best[last] = { score: 0, next: last };
  for (let from = last - 1; from >= 0; from -= 1) {
    const fromOffset = starts[from] ?? 0;
    let choice: { score: number; next: number } | null = null;
    for (let to = from + 1; to <= Math.min(last, from + longest); to += 1) {
      const toOffset = starts[to];
      const nextBest = best[to];
      if (toOffset === undefined || nextBest === undefined) continue;
      const frequency = frequencies.get(run.slice(fromOffset, toOffset));
      if (frequency === undefined) continue;
      const score = Math.log(frequency) - logTotal + nextBest.score;
      if (!choice || score >= choice.score) choice = { score, next: to };
    }
    const fallbackNext = best[from + 1];
    best[from] = choice ?? { score: (fallbackNext?.score ?? 0) - logTotal, next: from + 1 };
  }

  const tokens: LexiconToken[] = [];
  let joinable = false;
  for (let from = 0; from < last;) {
    const step = best[from];
    const to = step ? step.next : from + 1;
    const fromOffset = starts[from] ?? 0;
    const toOffset = starts[to] ?? run.length;
    const token: LexiconToken = { word: run.slice(fromOffset, toOffset), start: offset + fromOffset, end: offset + toOffset };
    const single = /^[A-Za-z0-9]$/u.test(token.word);
    const previous = tokens.at(-1);
    if (single && joinable && previous) {
      previous.word += token.word;
      previous.end = token.end;
    } else tokens.push(token);
    joinable = single;
    from = to;
  }
  return tokens;
}
