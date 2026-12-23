import type { Parameters } from 'fast-check';

function parseInteger(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^-?\d+$/u.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Builds fast-check execution parameters from a default run count, honoring `PBT_RUNS` for
 * larger stress runs and `PBT_SEED` to replay a recorded counterexample.
 */
export function propertyOptions(defaultRuns: number): Parameters<unknown> {
  const overrideRuns = parseInteger(process.env.PBT_RUNS);
  const numRuns = overrideRuns !== undefined && overrideRuns > 0 ? overrideRuns : defaultRuns;
  const seed = parseInteger(process.env.PBT_SEED);
  return seed === undefined ? { numRuns } : { numRuns, seed };
}
