import type { MarkedTerm } from './latin-query.js';
import { normalizeSearchText, normalizeSearchTextWithMap } from './search-normalization.js';

export interface SnippetMatches {
  fragments: string[];
  terms: MarkedTerm[];
}

interface NormalizedRange {
  start: number;
  length: number;
}

const SNIPPET_LENGTH = 180;
const CHUNK_LENGTH = 2000;
const CHUNK_OVERLAP = 64;
const MARKS_PER_CHUNK = 20;

export function searchSnippet(bodyMarkdown: string, normalizedBody: string, matches: SnippetMatches): string {
  const first = firstMatch(normalizedBody, matches);
  if (first === null) return originalSnippet(bodyMarkdown.slice(0, CHUNK_LENGTH), []);
  const chunkStart = (at: number) => Math.floor(Math.max(0, at - CHUNK_LENGTH) / CHUNK_LENGTH) * CHUNK_LENGTH;
  return snippetFrom(bodyMarkdown, chunkStart(first), matches)
    ?? snippetFrom(bodyMarkdown, 0, matches)
    ?? originalSnippet(bodyMarkdown.slice(0, CHUNK_LENGTH), []);
}

function snippetFrom(bodyMarkdown: string, from: number, matches: SnippetMatches): string | null {
  for (let start = from; start < bodyMarkdown.length; start += CHUNK_LENGTH) {
    const chunk = bodyMarkdown.slice(start, start + CHUNK_LENGTH + CHUNK_OVERLAP);
    const ranges = rangesIn(normalizeSearchText(chunk), matches, MARKS_PER_CHUNK);
    if (ranges.length === 0) continue;
    const snippet = originalSnippet(chunk, ranges);
    const lead = start > 0 && !snippet.startsWith('…') ? '…' : '';
    const tail = start + chunk.length < bodyMarkdown.length && !snippet.endsWith('…') ? '…' : '';
    return `${lead}${snippet}${tail}`;
  }
  return null;
}

function firstMatch(text: string, { fragments, terms }: SnippetMatches): number | null {
  const found = [
    ...fragments.map((fragment) => text.indexOf(fragment)).filter((at) => at >= 0),
    ...terms.flatMap(({ term, prefix }) => {
      const match = termPattern(term, prefix).exec(text);
      return match ? [match.index] : [];
    }),
  ];
  return found.length === 0 ? null : Math.min(...found);
}

function rangesIn(text: string, matches: SnippetMatches, limit: number): NormalizedRange[] {
  return matchesIn(text, matches, limit)
    .map(({ at, text: matched }) => ({ start: Buffer.byteLength(text.slice(0, at), 'utf8'), length: Buffer.byteLength(matched, 'utf8') }))
    .sort((left, right) => left.start - right.start || left.length - right.length);
}

function matchesIn(text: string, { fragments, terms }: SnippetMatches, limit: number): Array<{ at: number; text: string }> {
  const found: Array<{ at: number; text: string }> = [];
  for (const fragment of fragments) {
    for (let at = text.indexOf(fragment); at >= 0 && found.length < limit; at = text.indexOf(fragment, at + Math.max(fragment.length, 1))) {
      found.push({ at, text: fragment });
    }
  }
  for (const { term, prefix } of terms) {
    if (found.length >= limit) break;
    for (const match of text.matchAll(termPattern(term, prefix))) {
      found.push({ at: match.index, text: match[0] });
      if (found.length >= limit) break;
    }
  }
  return found;
}

function termPattern(term: string, prefix: boolean): RegExp {
  const parts = term.split(' ');
  const first = characterClass(parts[0]!);
  const last = characterClass(parts.at(-1)!);
  const body = parts.map(escapeRegExp).join('[^\\p{L}\\p{N}]*');
  return new RegExp(`(?<!${first})${body}${prefix ? `${last}*` : `(?!${last})`}`, 'gu');
}

function characterClass(part: string): string {
  if (/^[0-9]+$/u.test(part)) return '[0-9]';
  if (/^[a-z]+$/u.test(part)) return '[a-z]';
  return '[\\p{L}\\p{N}]';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function originalSnippet(bodyMarkdown: string, matches: NormalizedRange[]): string {
  if (matches.length === 0) {
    const end = graphemeBoundary(bodyMarkdown, Math.min(bodyMarkdown.length, SNIPPET_LENGTH), 1);
    return `${bodyMarkdown.slice(0, end)}${end < bodyMarkdown.length ? '…' : ''}`;
  }
  const projection = normalizeSearchTextWithMap(bodyMarkdown);
  const rawMatches = matches
    .map(({ start, length }) => projection.rawRange(start, length))
    .filter((range): range is { start: number; end: number } => range !== null)
    .sort((left, right) => left.start - right.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const match of rawMatches) {
    const previous = merged.at(-1);
    if (previous && match.start <= previous.end) previous.end = Math.max(previous.end, match.end);
    else merged.push({ ...match });
  }

  const focus = merged[0]?.start ?? 0;
  let start = Math.max(0, focus - Math.floor(SNIPPET_LENGTH / 3));
  let end = Math.min(bodyMarkdown.length, Math.max(start + SNIPPET_LENGTH, merged[0]?.end ?? 0));
  if (end - start < SNIPPET_LENGTH) start = Math.max(0, end - SNIPPET_LENGTH);
  start = graphemeBoundary(bodyMarkdown, start, -1);
  end = graphemeBoundary(bodyMarkdown, end, 1);

  let snippet = '';
  let cursor = start;
  for (const match of merged) {
    if (match.end <= start || match.start >= end) continue;
    const matchStart = Math.max(start, match.start);
    const matchEnd = Math.min(end, match.end);
    snippet += bodyMarkdown.slice(cursor, matchStart);
    snippet += `<mark>${bodyMarkdown.slice(matchStart, matchEnd)}</mark>`;
    cursor = matchEnd;
  }
  snippet += bodyMarkdown.slice(cursor, end);
  return `${start > 0 ? '…' : ''}${snippet}${end < bodyMarkdown.length ? '…' : ''}`;
}

function graphemeBoundary(value: string, index: number, direction: -1 | 1): number {
  if (index <= 0 || index >= value.length) return index;
  for (const segment of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(value)) {
    const start = segment.index;
    const end = start + segment.segment.length;
    if (index === start || index === end) return index;
    if (index > start && index < end) return direction < 0 ? start : end;
  }
  return index;
}
