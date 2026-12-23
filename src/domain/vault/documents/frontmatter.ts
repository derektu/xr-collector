const FRONTMATTER = /^---\n([\s\S]*?)\n---([ \t]*(?:\n|$))([\s\S]*)$/u;

export interface FrontmatterParts {
  frontmatter: string;
  closingFence: string;
  body: string;
}

export function splitFrontmatter(text: string): FrontmatterParts | null {
  const normalized = text.replace(/\r\n/gu, '\n');
  const match = FRONTMATTER.exec(normalized);
  if (!match) return null;
  const [, frontmatter, closingSuffix, body] = match;
  if (frontmatter === undefined || closingSuffix === undefined || body === undefined) return null;
  return {
    frontmatter,
    closingFence: `\n---${closingSuffix}`,
    body,
  };
}
