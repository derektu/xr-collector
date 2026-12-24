import type { Parameters } from 'fast-check';

/**
 * Default deterministic seed used by property-based tests in CI when neither `PBT_SEED` nor
 * `PBT_RANDOM=1` is set.
 */
export const CI_DEFAULT_SEED = 2026;

function parseInteger(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^-?\d+$/u.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function resolveSeed(): number | undefined {
  const explicitSeed = parseInteger(process.env.PBT_SEED);
  if (explicitSeed !== undefined) return explicitSeed;
  if (process.env.PBT_RANDOM === '1') return undefined;
  if (process.env.CI === 'true') return CI_DEFAULT_SEED;
  return undefined;
}

/**
 * Builds fast-check execution parameters from a default run count. `PBT_RUNS` overrides `numRuns`
 * when given a positive safe integer. Seed resolution follows `PBT_SEED` (explicit replay) >
 * `PBT_RANDOM=1` (random exploration) > `CI=true` (`CI_DEFAULT_SEED`) > local default (random).
 */
export function propertyOptions(defaultRuns: number): Parameters<unknown> {
  const overrideRuns = parseInteger(process.env.PBT_RUNS);
  const numRuns = overrideRuns !== undefined && overrideRuns > 0 ? overrideRuns : defaultRuns;
  const seed = resolveSeed();
  return seed === undefined ? { numRuns } : { numRuns, seed };
}
