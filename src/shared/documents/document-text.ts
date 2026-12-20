const EXCERPT_LENGTH = 160;

/** Strips control characters, collapses whitespace, and caps length; returns null when nothing remains. */
export function sanitizeTitle(value: string | null | undefined, maxLength = 300): string | null {
  if (!value) return null;
  const collapsed = value.replace(/[\u0000-\u001F\u007F]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!collapsed) return null;
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength).trim() : collapsed;
}

export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gmu, '')
    .replace(/(?<!\\)(\*\*|__|\*|_|~~|`)/gu, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function documentExcerpt(bodyMarkdown: string): string {
  const text = markdownToPlainText(bodyMarkdown);
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…` : text;
}
