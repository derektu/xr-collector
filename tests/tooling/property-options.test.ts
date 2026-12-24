// Guards the developer, not the user: PR CI property tests would draw a new random seed each run
// or Nightly would lose random exploration, causing flaky PR gates or hiding counterexamples.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CI_DEFAULT_SEED, propertyOptions } from '../support/property.js';

describe('propertyOptions', () => {
  beforeEach(() => {
    vi.stubEnv('CI', undefined);
    vi.stubEnv('PBT_SEED', undefined);
    vi.stubEnv('PBT_RANDOM', undefined);
    vi.stubEnv('PBT_RUNS', undefined);
  });

  it('fixes the seed to CI_DEFAULT_SEED (2026) when CI=true and PBT_RANDOM is not 1', () => {
    expect(CI_DEFAULT_SEED).toBe(2026);
    vi.stubEnv('CI', 'true');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: CI_DEFAULT_SEED });

    vi.stubEnv('PBT_RANDOM', '0');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: CI_DEFAULT_SEED });

    vi.stubEnv('PBT_RANDOM', 'false');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: CI_DEFAULT_SEED });
  });

  it('omits seed for random exploration when CI=true and PBT_RANDOM=1', () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('PBT_RANDOM', '1');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100 });
  });

  it('omits seed for local runs when CI is unset or false', () => {
    expect(propertyOptions(30)).toStrictEqual({ numRuns: 30 });

    vi.stubEnv('CI', 'false');
    expect(propertyOptions(30)).toStrictEqual({ numRuns: 30 });
  });

  it('honors explicit PBT_SEED (including negative, zero, and trimmed integers) over CI=true and PBT_RANDOM=1', () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('PBT_RANDOM', '1');

    vi.stubEnv('PBT_SEED', '123456');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: 123456 });

    vi.stubEnv('PBT_SEED', '-42');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: -42 });

    vi.stubEnv('PBT_SEED', '  -98765  ');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: -98765 });

    vi.stubEnv('PBT_SEED', '0');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: 0 });
  });

  it('ignores invalid PBT_SEED values and falls back to the active CI or random mode', () => {
    for (const invalid of ['', '   ', 'abc', '12.5', '1e3', '999999999999999999999999']) {
      vi.stubEnv('PBT_SEED', invalid);

      vi.stubEnv('CI', 'true');
      vi.stubEnv('PBT_RANDOM', undefined);
      expect(propertyOptions(100), `CI fallback for ${JSON.stringify(invalid)}`).toStrictEqual({
        numRuns: 100,
        seed: CI_DEFAULT_SEED,
      });

      vi.stubEnv('PBT_RANDOM', '1');
      expect(propertyOptions(100), `PBT_RANDOM fallback for ${JSON.stringify(invalid)}`).toStrictEqual({
        numRuns: 100,
      });

      vi.stubEnv('CI', undefined);
      vi.stubEnv('PBT_RANDOM', undefined);
      expect(propertyOptions(100), `local fallback for ${JSON.stringify(invalid)}`).toStrictEqual({
        numRuns: 100,
      });
    }
  });

  it('overrides numRuns for positive integer PBT_RUNS and falls back to defaultRuns otherwise', () => {
    vi.stubEnv('PBT_RUNS', '500');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 500 });

    vi.stubEnv('PBT_RUNS', '  250  ');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 250 });

    for (const invalid of ['0', '-10', '3.14', 'abc', '', '999999999999999999999999']) {
      vi.stubEnv('PBT_RUNS', invalid);
      expect(propertyOptions(100), `PBT_RUNS=${JSON.stringify(invalid)}`).toStrictEqual({ numRuns: 100 });
    }
  });
});
