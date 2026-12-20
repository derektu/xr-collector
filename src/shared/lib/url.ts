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
