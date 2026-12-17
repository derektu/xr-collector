function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return typeof value;
}

function readColumn(row: Record<string, unknown>, column: string): unknown {
  if (!Object.hasOwn(row, column)) {
    throw new Error(`Missing SQLite column "${column}"`);
  }
  return row[column];
}

/** Returns the row from a single-row SQLite query, or throws when no row was returned. */
export function requireSqlRow(row: Record<string, unknown> | undefined, query: string): Record<string, unknown> {
  if (row === undefined) {
    throw new Error(`Expected SQLite row from ${query}, got undefined`);
  }
  return row;
}

/** Reads a required string column from a SQLite row. */
export function sqlString(row: Record<string, unknown>, column: string): string {
  const value = readColumn(row, column);
  if (typeof value !== 'string') {
    throw new Error(`Expected SQLite column "${column}" to be string, got ${describeValue(value)}`);
  }
  return value;
}

/** Reads a nullable string column from a SQLite row. */
export function sqlNullableString(row: Record<string, unknown>, column: string): string | null {
  const value = readColumn(row, column);
  if (value !== null && typeof value !== 'string') {
    throw new Error(`Expected SQLite column "${column}" to be string or null, got ${describeValue(value)}`);
  }
  return value;
}

/** Reads a required finite number column from a SQLite row. */
export function sqlNumber(row: Record<string, unknown>, column: string): number {
  const value = readColumn(row, column);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected SQLite column "${column}" to be finite number, got ${describeValue(value)}`);
  }
  return value;
}

/** Reads a required string column whose value belongs to `allowed`. */
export function sqlOneOf<T extends string>(row: Record<string, unknown>, column: string, allowed: readonly T[]): T {
  const value = sqlString(row, column);
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new Error(`Expected SQLite column "${column}" to be one of ${allowed.join(', ')}, got ${JSON.stringify(value)}`);
  }
  return match;
}
