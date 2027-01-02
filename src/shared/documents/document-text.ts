import { mapUrls } from '../lib/url.js';

const EXCERPT_LENGTH = 160;
const NUMBERED_LINE = /^(\d+)([.)])(?=\s|$)/u;
const MARKED_LINE = /^(?:#{1,6}(?=\s|$)|\+(?=\s|$)|-(?=[\s:-]|$)|=+\s*$|:(?=-))/u;

/** Strips control characters, collapses whitespace, and caps length; returns null when nothing remains. */
export function sanitizeTitle(value: string | null | undefined, maxLength = 300): string | null {
  if (!value) return null;
  const collapsed = value.replace(/[\u0000-\u001F\u007F]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!collapsed) return null;
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength).trim() : collapsed;
}

/**
 * Writes plain text as Markdown that renders as the same words: syntax characters are escaped, each
 * line break is a hard break, blank lines separate paragraphs and every http(s) address is a link
 * that shows it in full. Spaces at either end of a line are dropped. `markdownToPlainText` reverses it.
 */
export function escapeMarkdownText(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, '')
    .replace(/^[ \t]+|[ \t]+$/gmu, '')
    .split(/\n{2,}/u)
    .filter((paragraph) => paragraph !== '')
    .map((paragraph) => paragraph.split('\n').filter((line) => line !== '').map(escapeLine).join('\\\n'))
    .join('\n\n');
}

function escapeLine(line: string): string {
  const numbered = NUMBERED_LINE.exec(line);
  if (numbered) return `${numbered[1]}\\${numbered[2]}${escapeInline(line.slice(numbered[0].length))}`;
  return MARKED_LINE.test(line) ? `\\${line.charAt(0)}${escapeInline(line.slice(1))}` : escapeInline(line);
}

function escapeInline(text: string): string {
  return mapUrls(text, (url) => /^https?:/iu.test(url) ? `<${url}>` : escapeCharacters(url), escapeCharacters);
}

function escapeCharacters(text: string): string {
  return text
    .replace(/[\\`*_[\]<>~|]|&(?=#?\w+(?:;|$))/gu, (character) => `\\${character}`)
    .replace(/(https?)(?=:\/\/)|(www)(?=\.)/giu, (start) => `${start}\\`);
}

/** The words of a Markdown text without its syntax, on one line; `<mark>` tags of a search snippet stay. */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/(?<!\\)<((?:<\/?mark>|[^\s<>])+)>/gu, autolinkAsEscapedText)
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gmu, '')
    .replace(/(?<!\\)(\*\*|__|\*|_|~~|`)/gu, '')
    .replace(/\\([!-/:-@[-`{-~\s])/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

function autolinkAsEscapedText(whole: string, address: string): string {
  if (!/^https?:\/\//iu.test(address.replace(/<\/?mark>/gu, ''))) return whole;
  return address.replace(/[\\`*_~[\]()]/gu, (character) => `\\${character}`);
}

export function documentExcerpt(bodyMarkdown: string): string {
  const text = markdownToPlainText(bodyMarkdown);
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…` : text;
}
