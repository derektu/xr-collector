/** Reports whether `url` is a non-null HTTP or HTTPS URL. */
export function isHttpUrl(url: URL | null): url is URL {
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:');
}

/** Resolves a trimmed URL string against `base`, optionally restricting the resolved protocol. */
export function resolveUrl(value: unknown, base: string, protocols?: readonly string[]): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const resolved = new URL(trimmed, base);
    if (protocols && !protocols.includes(resolved.protocol)) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

const URL_CANDIDATE = /(?<![A-Za-z])[A-Za-z][A-Za-z\d+.-]{0,31}:\/\/[^\s"'<>\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2014\u2018\u2019\u201C\u201D\u2026]+/gu;
const TRAILING_PUNCTUATION = new Set(['.', ',', ':', ';', '!', '?', ')', ']']);

/** `text` with every URL in it passed through `replaceUrl` and everything between the URLs through `replaceText`. */
export function mapUrls(text: string, replaceUrl: (url: string) => string, replaceText: (between: string) => string = (between) => between): string {
  let mapped = '';
  let last = 0;
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const end = endBeforeTrailingPunctuation(match[0]);
    mapped += replaceText(text.slice(last, match.index)) + replaceUrl(match[0].slice(0, end));
    last = match.index + end;
  }
  return mapped + replaceText(text.slice(last));
}

/** Reduces every URL in `text` to its origin and path, dropping user info, query and fragment. */
export function trimUrlsToPath(text: string): string {
  return mapUrls(text, originAndPath);
}

function endBeforeTrailingPunctuation(candidate: string): number {
  let end = candidate.length;
  let unopened = candidate.split(')').length - candidate.split('(').length;
  while (end > 0 && TRAILING_PUNCTUATION.has(candidate.charAt(end - 1))) {
    if (candidate.charAt(end - 1) === ')') {
      if (unopened <= 0) break;
      unopened -= 1;
    }
    end -= 1;
  }
  return end;
}

function originAndPath(url: string): string {
  const queryOrFragment = url.search(/[?#]/u);
  const withoutQuery = queryOrFragment < 0 ? url : url.slice(0, queryOrFragment);
  const authorityStart = withoutQuery.indexOf('://') + 3;
  const pathStart = withoutQuery.indexOf('/', authorityStart);
  const userInfoEnd = withoutQuery.slice(authorityStart, pathStart < 0 ? undefined : pathStart).lastIndexOf('@');
  return userInfoEnd < 0 ? withoutQuery : withoutQuery.slice(0, authorityStart) + withoutQuery.slice(authorityStart + userInfoEnd + 1);
}
