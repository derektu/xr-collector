import type { MarkedTerm } from './latin-query.js';
import type { Normalizer } from './search-normalization.js';

export interface SnippetMatches {
  fragments: string[];
  terms: MarkedTerm[];
}

interface Range {
  start: number;
  end: number;
}

const SNIPPET_LENGTH = 180;
const LEAD_LENGTH = 60;
const CHUNK_LENGTH = 2000;
const MOST_MARKS = 20;

// External: full-width brackets turn into ASCII ones under NFKC, so ［註］（說明） looks like a link once
// normalized. Only an address with a scheme, a path or ASCII characters alone counts as a destination.
const INLINE_LINK = new RegExp([
  String.raw`(?:(?:!?\[){1,2}((?:\\.|[^[\]\\])*))?(?<!(?<!\\)(?:\\\\)*\\)\]\(`,
  String.raw`(?:<[^<>\n]*>|(?=(?:[a-z][a-z\d+.-]*:\/\/|[./#?]|[!-'*-~]+[\s)]))(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))*)`,
  String.raw`(?:\s+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?\s*\)`,
].join(''), 'giu');
const AUTOLINK = /<https?:\/\/[^\s<>]*>/iuy;

const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

export function searchSnippet(
  bodyMarkdown: string,
  normalizedBody: string,
  matches: SnippetMatches,
  normalizer: Normalizer,
): string {
  const patterns = [
    ...matches.fragments.map((fragment) => new RegExp(escapeRegExp(fragment), 'gu')),
    ...matches.terms.map(termPattern),
  ];
  const body = withoutDestinations(bodyMarkdown);
  const first = find(withoutDestinations(normalizedBody), patterns)[0];
  if (first) {
    const overlap = LEAD_LENGTH + Math.max(0, ...matches.fragments.map((fragment) => fragment.length));
    const nearby = Math.max(0, Math.floor(first.start / CHUNK_LENGTH) - 1) * CHUNK_LENGTH;
    for (const from of [nearby, 0]) {
      for (let start = from; start < body.length; start += CHUNK_LENGTH) {
        let end = start + CHUNK_LENGTH + overlap;
        while (end < body.length) {
          const ch = body[end];
          if (ch === undefined || !/\p{White_Space}/u.test(ch)) break;
          end += 1;
        }
        end = Math.min(body.length, end + overlap);
        const marks = marksIn(body, start, end, patterns, normalizer);
        if (marks.length > 0) return cropAround(body, marks);
      }
    }
  }
  return cropAround(body, []);
}

function withoutDestinations(markdown: string): string {
  return markdown.replace(INLINE_LINK, (_link, label: string | undefined) => label ?? '');
}

function marksIn(original: string, start: number, end: number, patterns: RegExp[], normalizer: Normalizer): Range[] {
  const chunk = original.slice(start, end);
  if (find(normalizer.normalize(chunk), patterns).length === 0) return [];
  const mapped = normalizer.normalizeWithMap(chunk);
  const merged: Range[] = [];
  for (const match of find(mapped.text, patterns)) {
    const range = mapped.originalRange(match.start, match.end);
    const previous = merged.at(-1);
    if (previous && start + range.start <= previous.end) previous.end = Math.max(previous.end, start + range.end);
    else merged.push({ start: start + range.start, end: start + range.end });
  }
  return merged;
}

function find(text: string, patterns: RegExp[]): Range[] {
  const found: Range[] = [];
  for (const pattern of patterns) {
    let count = 0;
    for (const match of text.matchAll(pattern)) {
      found.push({ start: match.index, end: match.index + match[0].length });
      count += 1;
      if (count >= MOST_MARKS) break;
    }
  }
  return found.sort((left, right) => left.start - right.start || left.end - right.end);
}

function termPattern({ term, prefix }: MarkedTerm): RegExp {
  const parts = term.split(' ');
  const first = characterClass(parts[0] ?? '');
  const last = characterClass(parts.at(-1) ?? '');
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

function cropAround(original: string, marks: Range[]): string {
  const focus = marks[0] ?? { start: 0, end: 0 };
  const wanted = Math.max(0, focus.start - LEAD_LENGTH);
  let start = cropStart(original, wanted, focus);
  const end = cropEnd(original, Math.min(original.length, Math.max(wanted + SNIPPET_LENGTH, start + SNIPPET_LENGTH, focus.end)), focus);
  if (end - start < SNIPPET_LENGTH) {
    start = cropStart(original, Math.max(0, end - SNIPPET_LENGTH), focus);
  }

  let snippet = start > 0 ? '…' : '';
  let cursor = start;
  for (const mark of marks) {
    if (mark.end <= start || mark.start >= end) continue;
    const markStart = Math.max(start, mark.start);
    const markEnd = Math.min(end, mark.end);
    snippet += original.slice(cursor, markStart);
    snippet += `<mark>${original.slice(markStart, markEnd)}</mark>`;
    cursor = markEnd;
  }
  snippet += original.slice(cursor, end);
  if (end < original.length) snippet += '…';
  return snippet;
}

function cropStart(text: string, index: number, focus: Range): number {
  const link = autolinkAround(text, index);
  if (!link) return characterStart(text, index);
  return link.end <= focus.start ? link.end : link.start;
}

function cropEnd(text: string, index: number, focus: Range): number {
  const link = autolinkAround(text, index);
  if (!link) return characterEnd(text, index);
  return link.start >= focus.end && link.start > 0 ? link.start : link.end;
}

function autolinkAround(text: string, index: number): Range | null {
  if (index <= 0) return null;
  AUTOLINK.lastIndex = Math.max(0, text.lastIndexOf('<', index - 1));
  const start = AUTOLINK.lastIndex;
  return AUTOLINK.test(text) && index < AUTOLINK.lastIndex ? { start, end: AUTOLINK.lastIndex } : null;
}

function characterStart(text: string, index: number): number {
  return graphemeAround(text, index)?.start ?? index;
}

function characterEnd(text: string, index: number): number {
  const around = graphemeAround(text, index);
  return around && around.start < index ? around.end : index;
}

function graphemeAround(text: string, index: number): Range | null {
  if (index <= 0 || index >= text.length) return null;
  const from = Math.max(0, index - 50);
  for (const { segment, index: at } of graphemes.segment(text.slice(from, index + 50))) {
    const start = from + at;
    if (index < start + segment.length) return { start, end: start + segment.length };
  }
  return null;
}
