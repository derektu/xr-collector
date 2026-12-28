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

  it('fixes the seed to CI_DEFAULT_SEED when CI=true and omits it locally', () => {
    expect(propertyOptions(30)).toStrictEqual({ numRuns: 30 });
    vi.stubEnv('CI', 'true');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: CI_DEFAULT_SEED });
  });

  it('omits seed for random exploration when CI=true and PBT_RANDOM=1', () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('PBT_RANDOM', '1');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100 });
  });

  it('honors explicit integer PBT_SEED over CI and PBT_RANDOM, ignoring invalid values', () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('PBT_RANDOM', '1');
    vi.stubEnv('PBT_SEED', '  -42  ');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100, seed: -42 });

    vi.stubEnv('PBT_SEED', 'not-a-seed');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 100 });
  });

  it('overrides numRuns for positive integer PBT_RUNS and falls back to defaultRuns otherwise', () => {
    vi.stubEnv('PBT_RUNS', '500');
    expect(propertyOptions(100)).toStrictEqual({ numRuns: 500 });

    for (const invalid of ['0', '-10', '3.14', 'abc']) {
      vi.stubEnv('PBT_RUNS', invalid);
      expect(propertyOptions(100), `PBT_RUNS=${invalid}`).toStrictEqual({ numRuns: 100 });
    }
  });
});
