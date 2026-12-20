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

function transformLineOutsideCodeSpans(line: string, isTableRow: boolean): string {
  if (!line.includes('`')) {
    return normalizeInlineText(line, isTableRow);
  }
  const parts = line.split(/(`[^`\n]{0,1000}`)/gu);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = normalizeInlineText(parts[i] ?? '', isTableRow);
  }
  return parts.join('');
}

export function normalizeMarkdown(markdown: string): string {
  const lines = markdown.split('\n');
  const outLines: string[] = [];
  let activeFence: { marker: string; len: number } | null = null;

  for (const rawLine of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(rawLine);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1].charAt(0);
      if (!activeFence) {
        activeFence = { marker, len: fenceMatch[1].length };
      } else if (activeFence.marker === marker && fenceMatch[1].length >= activeFence.len) {
        activeFence = null;
      }
      outLines.push(rawLine);
      continue;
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
