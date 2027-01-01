/** Whether `value` is a string equal to one of `allowed`. */
export function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && allowed.some((candidate) => candidate === value);
}

/** Returns `value` when it is one of `allowed`, else null. */
export function parseOneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return isOneOf(value, allowed) ? value : null;
}

/** Whether `value` is a non-negative safe integer. */
export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Guards an exhaustive switch or branch; throws if reached at runtime. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}
