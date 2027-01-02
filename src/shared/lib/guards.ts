/** Whether `value` is a string equal to one of `allowed`. */
export function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && allowed.some((candidate) => candidate === value);
}

/** Guards an exhaustive switch or branch; throws if reached at runtime. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}
