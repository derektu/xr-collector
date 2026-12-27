import type { FileExtractionQuality } from './types.js';

const TARGET_HTML_TAGS = new Set(['u', 's', 'br', 'sup', 'sub']);

const BOUNDED_HTML_TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]{0,20})(?:\s[^<>]{0,200})?\/?>/gu;
const BOUNDED_IMAGE_RE = /!\[([^\]\n]{0,500})\]\(([^)\n]{0,1000})\)/gu;
const TABLE_SEPARATOR_ROW_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/u;
const EMPTY_PIPE_ROW_RE = /^\s*\|(?:\s*\|)+\s*$/u;

function isExternalOrDataUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(?:https?:\/\/|data:)/iu.test(trimmed);
}

export function analyzeMarkdown(markdown: string): FileExtractionQuality {
  const rawHtmlTags: Record<string, number> = {};
  const targetHtmlTags: Record<string, number> = {};

  for (const match of markdown.matchAll(BOUNDED_HTML_TAG_RE)) {
    const tag = (match[1] ?? '').toLowerCase();
    if (!tag) continue;
    rawHtmlTags[tag] = (rawHtmlTags[tag] ?? 0) + 1;
    if (TARGET_HTML_TAGS.has(tag)) {
      targetHtmlTags[tag] = (targetHtmlTags[tag] ?? 0) + 1;
    }
  }

  let images = 0;
  let internalImages = 0;
  for (const match of markdown.matchAll(BOUNDED_IMAGE_RE)) {
    images += 1;
    if (!isExternalOrDataUrl(match[2] ?? '')) {
      internalImages += 1;
    }
  }

  const lines = markdown ? markdown.split('\n') : [];
  let headings = 0;
  let tableRows = 0;
  let tableDataRows = 0;
  for (const line of lines) {
    if (/^#{1,6}\s+/u.test(line)) headings += 1;
    if (/^\s*\|.*\|\s*$/u.test(line)) {
      tableRows += 1;
      if (!TABLE_SEPARATOR_ROW_RE.test(line) && !EMPTY_PIPE_ROW_RE.test(line)) {
        tableDataRows += 1;
      }
    }
  }

  let replacementChars = 0;
  let cjkChars = 0;
  for (let i = 0; i < markdown.length; i += 1) {
    const code = markdown.charCodeAt(i);
    if (code === 0xfffd) replacementChars += 1;
    else if (code >= 0x4e00 && code <= 0x9fff) cjkChars += 1;
  }

  return {
    chars: markdown.length,
    lines: lines.length,
    headings,
    tableRows,
    tableDataRows,
    images,
    internalImages,
    replacementChars,
    cjkChars,
    rawHtmlTags,
    targetHtmlTags,
  };
}

function normalizeInlineText(segment: string, isTableRow: boolean): string {
  let out = segment
    .replace(/<u>([^<]{0,2000})<\/u>/giu, '$1')
    .replace(/<\/?u>/giu, '')
    .replace(/<s>([^<]{0,2000})<\/s>/giu, '~~$1~~')
    .replace(/([0-9A-Za-z])<sup>([0-9+\-a-zA-Z]{1,12})<\/sup>/giu, '$1^$2')
    .replace(/<sup>([^<]{0,500})<\/sup>/giu, '$1')
    .replace(/<sub>([^<]{0,500})<\/sub>/giu, '$1');

  if (/<br\s*\/?>/iu.test(out)) {
    out = isTableRow
      ? out.replace(/<br\s*\/?>/giu, ' ')
      : out.replace(/<br\s*\/?>/giu, '\n');
  }

  return out;
}

interface BacktickRun {
  start: number;
  end: number;
  length: number;
  next: BacktickRun | null;
}

function collectBacktickRuns(line: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  const prevByLength = new Map<number, BacktickRun>();
  let index = 0;
  while (index < line.length) {
    if (line.charCodeAt(index) !== 0x60) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < line.length && line.charCodeAt(index) === 0x60) {
      index += 1;
    }
    const run: BacktickRun = { start, end: index, length: index - start, next: null };
    const previous = prevByLength.get(run.length);
    if (previous) previous.next = run;
    prevByLength.set(run.length, run);
    runs.push(run);
  }
  return runs;
}

function transformLineOutsideCodeSpans(line: string, isTableRow: boolean): string {
  if (!line.includes('`')) {
    return normalizeInlineText(line, isTableRow);
  }
  const runs = collectBacktickRuns(line);
  let out = '';
  let plainStart = 0;

  for (const run of runs) {
    if (run.start < plainStart) continue;
    const close = run.next;
    if (!close) continue;
    if (run.start > plainStart) {
      out += normalizeInlineText(line.slice(plainStart, run.start), isTableRow);
    }
    out += line.slice(run.start, close.end);
    plainStart = close.end;
  }

  if (plainStart < line.length) {
    out += normalizeInlineText(line.slice(plainStart), isTableRow);
  }
  return out;
}

export function normalizeMarkdown(markdown: string): string {
  const lines = markdown.split('\n');
  const outLines: string[] = [];
  let activeFence: { marker: string; len: number } | null = null;

  for (const rawLine of lines) {
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?$/u.exec(rawLine);
    if (fenceMatch?.[1]) {
      const markerRun = fenceMatch[1];
      const marker = markerRun.charAt(0);
      const rest = fenceMatch[2] ?? '';
      if (!activeFence) {
        if (marker === '~' || !rest.includes('`')) {
          activeFence = { marker, len: markerRun.length };
          outLines.push(rawLine);
          continue;
        }
      } else {
        if (activeFence.marker === marker && markerRun.length >= activeFence.len && /^[ \t]*$/u.test(rest)) {
          activeFence = null;
        }
        outLines.push(rawLine);
        continue;
      }
    }

    if (activeFence) {
      outLines.push(rawLine);
      continue;
    }

    const isTableRow = /^\s*\|/u.test(rawLine) && rawLine.includes('|');
    outLines.push(transformLineOutsideCodeSpans(rawLine, isTableRow));
  }

  return outLines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}
