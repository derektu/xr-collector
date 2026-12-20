/** Reports whether `value` is a non-null, non-array object whose own keys can be inspected. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns the first own key of `record` that `allowed` does not permit (including `""`), or null when every key is permitted. */
export function findUnknownKey(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string> | ((key: string) => boolean),
): string | null {
  const permits = typeof allowed === 'function' ? allowed : (key: string) => allowed.has(key);
  for (const key of Object.keys(record)) {
    if (!permits(key)) return key;
  }
  return null;
}
