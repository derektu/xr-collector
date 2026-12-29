import { readdirSync } from 'node:fs';
import path from 'node:path';

/** Every file below `directory`, at any depth, as a POSIX path that starts with `directory`. */
export function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

/**
 * `text` with every comment blanked to spaces. Line breaks stay, so a line keeps its number and its
 * columns. A `//` after `:` or `\` stays, so a URL or an escaped slash is not taken for a comment.
 */
export function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, ' '))
    .replace(/(^|[^:\\])(\/\/[^\n]*)/gu, (_match, before: string, comment: string) => `${before}${' '.repeat(comment.length)}`);
}
