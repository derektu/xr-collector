// Broken, a failing subscription auto-pauses too early or never pauses after repeated failures over a day,
// keeps retrying permanently broken items instead of skipping them, drops skipped items on later checks,
// or excludes items that came back within the chosen date range.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  excludedItems,
  progressAfterCheck,
  progressAfterCheckEnd,
  progressAfterItemCollected,
  progressAfterItemFailed,
  progressAfterItemOutOfRange,
} from '../../../../src/domain/subscriptions/checks/collection-progress.js';
import type { CheckEnd } from '../../../../src/domain/subscriptions/checks/subscription-work.js';
import { applySubscriptionPatch } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import type { FailureClass } from '../../../../src/shared/sources/source-contract.js';
import {
  AUTO_PAUSE_AFTER_MS,
  AUTO_PAUSE_FAILURES,
  MAX_CHECK_ATTEMPTS,
} from '../../../../src/shared/subscriptions/subscription-limits.js';
import type {
  CheckFailures,
  ItemFailureEntry,
  SubscriptionRecord,
} from '../../../../src/shared/subscriptions/subscription-types.js';
import { propertyOptions } from '../../../support/property.js';

const ITEM_KEYS = ['item-a', 'item-b', 'item-c'] as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE_MS = Date.parse('2026-10-01T00:00:00.000Z');

interface ProgressModel {
  nowMs: number;
  enabled: boolean;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  autoPausedAt: string | null;
  checkFailures: CheckFailures | null;
  failures: Map<string, ItemFailureEntry>;
  outOfRange: Map<string, string>;
}

interface ProgressReal {
  record: SubscriptionRecord;
}

function initialState(): { model: ProgressModel; real: ProgressReal } {
  const initialIso = new Date(BASE_MS).toISOString();
  return {
    model: {
      nowMs: BASE_MS,
      enabled: true,
      lastCheckedAt: null,
      nextCheckAt: new Date(BASE_MS + HOUR).toISOString(),
      autoPausedAt: null,
      checkFailures: null,
      failures: new Map(),
      outOfRange: new Map(),
    },
    real: {
      record: {
        id: 'sub-1',
        title: 'Test Feed',
        url: 'https://example.com/feed',
        enabled: true,
        addedAt: initialIso,
        updatedAt: initialIso,
        settings: { intervalMinutes: 60, documentStatus: 'published' },
        nextCheckAt: new Date(BASE_MS + HOUR).toISOString(),
        lastDispatchedAt: null,
        lastCheckedAt: null,
        checkFailures: null,
        autoPausedAt: null,
      },
    },
  };
}

function assertMatches(model: ProgressModel, real: ProgressReal): void {
  const { record } = real;
  expect(record.enabled).toBe(model.enabled);
  expect(record.lastCheckedAt).toBe(model.lastCheckedAt);
  expect(record.nextCheckAt).toBe(model.nextCheckAt);
  expect(record.autoPausedAt).toBe(model.autoPausedAt);
  expect(record.checkFailures).toEqual(model.checkFailures);

  const actualFailures = new Map((record.failures ?? []).map((entry) => [entry.key, entry]));
  expect(actualFailures.size).toBe((record.failures ?? []).length);
  expect(actualFailures).toEqual(model.failures);
  if (model.failures.size === 0) expect(record.failures).toBeUndefined();

  const actualOutOfRange = new Map((record.outOfRange ?? []).map((entry) => [entry.key, entry.before]));
  expect(actualOutOfRange.size).toBe((record.outOfRange ?? []).length);
  expect(actualOutOfRange).toEqual(model.outOfRange);
  if (model.outOfRange.size === 0) expect(record.outOfRange).toBeUndefined();

  for (const cutoffOffset of [-24 * HOUR, 0, 12 * HOUR, 48 * HOUR]) {
    const since = new Date(model.nowMs + cutoffOffset).toISOString();
    const expectedExcluded = new Set<string>();
    for (const [key, before] of model.outOfRange) {
      if (before <= since) expectedExcluded.add(key);
    }
    for (const entry of model.failures.values()) {
      if (entry.skipped) expectedExcluded.add(entry.key);
    }
    expect(excludedItems(record, since)).toEqual(expectedExcluded);
  }
}

class CheckEndCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(
    private readonly ok: boolean,
    private readonly counted: boolean,
    private readonly failureClass: FailureClass,
    private readonly deltaMs: number,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    model.nowMs += this.deltaMs;
    const at = new Date(model.nowMs).toISOString();
    const error = { code: `err_${this.failureClass}`, message: 'check failed' };
    const end: CheckEnd = this.ok
      ? { at, ok: true, counted: this.counted }
      : { at, ok: false, error, failureClass: this.failureClass, counted: this.counted };

    const result = progressAfterCheckEnd(real.record, end);
    if (result.patch) real.record = applySubscriptionPatch(real.record, result.patch);

    if (!model.lastCheckedAt || model.lastCheckedAt < at) {
      model.lastCheckedAt = at;
    }

    let expectedAutoPaused: CheckFailures | null = null;
    if (this.ok) {
      if (this.counted && model.checkFailures !== null) {
        model.checkFailures = null;
      }
    } else if (this.counted && this.failureClass !== 'login_required') {
      const nextFailures: CheckFailures = {
        count: (model.checkFailures?.count ?? 0) + 1,
        since: model.checkFailures?.since ?? at,
        error,
      };
      model.checkFailures = nextFailures;
      const elapsed = Date.parse(at) - Date.parse(nextFailures.since);
      if (model.enabled && nextFailures.count >= AUTO_PAUSE_FAILURES && elapsed >= AUTO_PAUSE_AFTER_MS) {
        model.enabled = false;
        model.nextCheckAt = null;
        model.autoPausedAt = at;
        expectedAutoPaused = nextFailures;
      }
    }

    expect(result.autoPaused).toEqual(expectedAutoPaused);
    assertMatches(model, real);
  }

  toString(): string {
    return `checkEnd(ok=${this.ok}, counted=${this.counted}, class=${this.failureClass}, +${this.deltaMs}ms)`;
  }
}

class ItemFailedCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(
    private readonly key: string,
    private readonly title: string | null,
    private readonly failureClass: FailureClass,
    private readonly keepsUrl: boolean,
    private readonly deltaMs: number,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    model.nowMs += this.deltaMs;
    const now = new Date(model.nowMs);
    const url = `https://example.com/${this.key}`;
    const error = { code: `item_${this.failureClass}`, message: 'item failed' };

    const result = progressAfterItemFailed(
      real.record,
      { key: this.key, title: this.title, url },
      error,
      this.failureClass,
      { now, keepsUrl: this.keepsUrl },
    );

    if (this.failureClass === 'login_required' || this.failureClass === 'rate_limited') {
      expect(result).toBeNull();
    } else {
      expect(result).not.toBeNull();
      const previous = model.failures.get(this.key);
      const attempts = (previous?.attempts ?? 0) + 1;
      const expectedEntry: ItemFailureEntry = {
        key: this.key,
        title: this.title ?? previous?.title ?? '',
        attempts,
        errorCode: error.code,
        failedAt: now.toISOString(),
        skipped: this.failureClass === 'skip' || attempts >= MAX_CHECK_ATTEMPTS,
        url: this.keepsUrl ? url : null,
      };
      model.failures.set(this.key, expectedEntry);
      expect(result!.entry).toEqual(expectedEntry);
      real.record = applySubscriptionPatch(real.record, result!.patch);
    }

    assertMatches(model, real);
  }

  toString(): string {
    return `itemFailed(${this.key}, class=${this.failureClass}, keepsUrl=${this.keepsUrl})`;
  }
}

class ItemCollectedCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(private readonly key: string) {}

  check(): boolean {
    return true;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    const patch = progressAfterItemCollected(real.record, this.key);
    const existed = model.failures.delete(this.key);
    if (!existed) {
      expect(patch).toBeNull();
    } else {
      expect(patch).not.toBeNull();
      real.record = applySubscriptionPatch(real.record, patch!);
    }
    assertMatches(model, real);
  }

  toString(): string {
    return `itemCollected(${this.key})`;
  }
}

class ItemOutOfRangeCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(
    private readonly key: string,
    private readonly beforeOffsetMs: number,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    const before = new Date(model.nowMs + this.beforeOffsetMs).toISOString();
    const patch = progressAfterItemOutOfRange(real.record, this.key, before);
    real.record = applySubscriptionPatch(real.record, patch);
    model.outOfRange.set(this.key, before);
    assertMatches(model, real);
  }

  toString(): string {
    return `itemOutOfRange(${this.key}, offset=${this.beforeOffsetMs}ms)`;
  }
}

class AfterCheckCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(
    private readonly candidates: readonly string[],
    private readonly collecting: readonly string[],
  ) {}

  check(): boolean {
    return true;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    const candidateSet = new Set(this.candidates);
    const collectingSet = new Set(this.collecting);
    const patch = progressAfterCheck(real.record, { candidates: candidateSet, collecting: collectingSet });

    let changed = false;
    for (const key of [...model.outOfRange.keys()]) {
      if (!candidateSet.has(key)) {
        model.outOfRange.delete(key);
        changed = true;
      }
    }
    for (const [key, entry] of [...model.failures.entries()]) {
      const keep = candidateSet.has(key) && (entry.skipped || collectingSet.has(key));
      if (!keep) {
        model.failures.delete(key);
        changed = true;
      }
    }

    if (!changed) {
      expect(patch).toBeNull();
    } else {
      expect(patch).not.toBeNull();
      real.record = applySubscriptionPatch(real.record, patch!);
    }
    assertMatches(model, real);
  }

  toString(): string {
    return `afterCheck(candidates=[${this.candidates.join(',')}], collecting=[${this.collecting.join(',')}])`;
  }
}

class ToggleSubscriptionCommand implements fc.Command<ProgressModel, ProgressReal> {
  constructor(private readonly enable: boolean) {}

  check(model: Readonly<ProgressModel>): boolean {
    return model.enabled !== this.enable;
  }

  run(model: ProgressModel, real: ProgressReal): void {
    if (this.enable) {
      const nextCheckAt = new Date(model.nowMs + HOUR).toISOString();
      model.enabled = true;
      model.checkFailures = null;
      model.autoPausedAt = null;
      model.nextCheckAt = nextCheckAt;
      real.record = applySubscriptionPatch(real.record, {
        enabled: true,
        checkFailures: null,
        autoPausedAt: null,
        nextCheckAt,
      });
    } else {
      model.enabled = false;
      model.nextCheckAt = null;
      model.autoPausedAt = null;
      real.record = applySubscriptionPatch(real.record, {
        enabled: false,
        nextCheckAt: null,
        autoPausedAt: null,
      });
    }
    assertMatches(model, real);
  }

  toString(): string {
    return this.enable ? 'resumeSubscription()' : 'pauseSubscription()';
  }
}

const keyArb = fc.constantFrom(...ITEM_KEYS);
const deltaArb = fc.oneof(
  { weight: 5, arbitrary: fc.constant(0) },
  { weight: 5, arbitrary: fc.constant(6 * HOUR) },
  { weight: 2, arbitrary: fc.constant(12 * HOUR) },
  { weight: 2, arbitrary: fc.constant(24 * HOUR) },
  { weight: 1, arbitrary: fc.constant(10 * MINUTE) },
);
const itemDeltaArb = fc.oneof(
  { weight: 6, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.constant(10 * MINUTE) },
  { weight: 1, arbitrary: fc.constant(6 * HOUR) },
);
const subsetArb = fc.subarray([...ITEM_KEYS]);

const checkEndCommandArb = fc.oneof(
  {
    weight: 13,
    arbitrary: fc.tuple(fc.constantFrom<FailureClass>('retry_next_check', 'skip', 'rate_limited'), deltaArb)
      .map(([failureClass, deltaMs]) => new CheckEndCommand(false, true, failureClass, deltaMs)),
  },
  {
    weight: 3,
    arbitrary: fc.tuple(fc.boolean(), deltaArb)
      .map(([counted, deltaMs]) => new CheckEndCommand(true, counted, 'retry_next_check', deltaMs)),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(fc.constantFrom<FailureClass>('retry_next_check', 'skip'), deltaArb)
      .map(([failureClass, deltaMs]) => new CheckEndCommand(false, false, failureClass, deltaMs)),
  },
  {
    weight: 2,
    arbitrary: deltaArb.map((deltaMs) => new CheckEndCommand(false, true, 'login_required', deltaMs)),
  },
);

const itemFailureClassArb = fc.oneof(
  { weight: 11, arbitrary: fc.constant<FailureClass>('retry_next_check') },
  { weight: 3, arbitrary: fc.constant<FailureClass>('skip') },
  { weight: 3, arbitrary: fc.constant<FailureClass>('login_required') },
  { weight: 3, arbitrary: fc.constant<FailureClass>('rate_limited') },
);

const weightedCommandArb: fc.Arbitrary<fc.Command<ProgressModel, ProgressReal>> = fc.oneof(
  { weight: 10, arbitrary: checkEndCommandArb },
  {
    weight: 8,
    arbitrary: fc.tuple(keyArb, fc.option(fc.constantFrom('標題甲', 'Title B'), { nil: null }), itemFailureClassArb, fc.boolean(), itemDeltaArb)
      .map(([key, title, failureClass, keepsUrl, deltaMs]) => new ItemFailedCommand(key, title, failureClass, keepsUrl, deltaMs)),
  },
  { weight: 2, arbitrary: keyArb.map((key) => new ItemCollectedCommand(key)) },
  {
    weight: 2,
    arbitrary: fc.tuple(keyArb, fc.constantFrom(-12 * HOUR, 0, 12 * HOUR, 36 * HOUR))
      .map(([key, offset]) => new ItemOutOfRangeCommand(key, offset)),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(subsetArb, subsetArb)
      .map(([candidates, collecting]) => new AfterCheckCommand(candidates, collecting)),
  },
  { weight: 1, arbitrary: fc.boolean().map((enable) => new ToggleSubscriptionCommand(enable)) },
);

const commandArb = fc.commands([weightedCommandArb], { maxCommands: 60, size: 'max' });

describe('collection-progress stateful model', () => {
  it('maintains auto-pause thresholds, failure counters, skip graduation, check pruning, and excludedItems across arbitrary sequences', async () => {
    await fc.assert(
      fc.property(commandArb, (commands) => {
        fc.modelRun(initialState, commands);
      }),
      propertyOptions(150),
    );
  });
});
