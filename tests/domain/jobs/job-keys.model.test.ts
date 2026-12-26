// Broken, the same video or subscription check runs twice at once, a finished check starts again before
// its subscription records the result, or a paused subscription stays blocked by an old stopped check.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { JobKeys } from '../../../src/domain/jobs/job-keys.js';
import { propertyOptions } from '../../support/property.js';

const KEY_POOL = ['check:yt:c1', 'check:yt:c2', 'item:yt:v1'] as const;

interface JobKeysModel {
  nextId: number;
  knownJobs: string[];
  keyOf: Map<string, string>;
  holderOf: Map<string, string>;
  ending: Set<string>;
  yieldedOldKey: Map<string, string>;
}

function createModel(): JobKeysModel {
  return {
    nextId: 1,
    knownJobs: [],
    keyOf: new Map(),
    holderOf: new Map(),
    ending: new Set(),
    yieldedOldKey: new Map(),
  };
}

function assertInvariants(model: JobKeysModel, real: JobKeys): void {
  const seenHolders = new Map<string, string>();
  for (const key of KEY_POOL) {
    const actualHolder = real.holder(key);
    const expectedHolder = model.holderOf.get(key);
    expect(actualHolder).toBe(expectedHolder);
    if (actualHolder !== undefined) {
      expect(seenHolders.has(actualHolder)).toBe(false);
      seenHolders.set(actualHolder, key);
      expect(model.keyOf.get(actualHolder)).toBe(key);
    }
  }
  for (const id of model.knownJobs) {
    expect(real.awaitsRecord(id)).toBe(model.ending.has(id));
    const heldKey = model.keyOf.get(id);
    if (model.ending.has(id) && heldKey !== undefined && model.holderOf.get(heldKey) === id) {
      expect(real.holder(heldKey)).toBe(id);
    }
    const yieldedKey = model.yieldedOldKey.get(id);
    if (yieldedKey !== undefined) {
      expect(real.holder(yieldedKey)).not.toBe(id);
    }
  }
}

class TakeCommand implements fc.Command<JobKeysModel, JobKeys> {
  private assignedId: string | null = null;
  constructor(private readonly key: string) {}

  check(): boolean {
    return true;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const id = `job-${model.nextId}`;
    model.nextId += 1;
    this.assignedId = id;
    model.knownJobs.push(id);
    model.keyOf.set(id, this.key);
    model.holderOf.set(this.key, id);

    real.take(id, this.key);
    assertInvariants(model, real);
  }

  toString(): string {
    return `take(${this.assignedId ?? '?'}, ${this.key})`;
  }
}

class ReleaseCommand implements fc.Command<JobKeysModel, JobKeys> {
  private pickedId: string | null = null;
  constructor(private readonly indexSeed: number) {}

  check(model: Readonly<JobKeysModel>): boolean {
    return model.knownJobs.length > 0;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const id = model.knownJobs[this.indexSeed % model.knownJobs.length]!;
    this.pickedId = id;
    const heldBefore = model.keyOf.get(id);
    const currentHolderBefore = heldBefore !== undefined ? model.holderOf.get(heldBefore) : undefined;
    const wasEnding = model.ending.has(id);

    real.release(id);

    if (!wasEnding) {
      model.keyOf.delete(id);
      if (heldBefore !== undefined && currentHolderBefore === id) {
        model.holderOf.delete(heldBefore);
      }
    } else if (heldBefore !== undefined && currentHolderBefore === id) {
      expect(real.holder(heldBefore)).toBe(id);
    }
    if (heldBefore !== undefined && currentHolderBefore !== undefined && currentHolderBefore !== id) {
      expect(real.holder(heldBefore)).toBe(currentHolderBefore);
    }
    assertInvariants(model, real);
  }

  toString(): string {
    return `release(${this.pickedId ?? `#${this.indexSeed}`})`;
  }
}

class HoldUntilRecordedCommand implements fc.Command<JobKeysModel, JobKeys> {
  private pickedId: string | null = null;
  constructor(private readonly indexSeed: number) {}

  check(model: Readonly<JobKeysModel>): boolean {
    return model.knownJobs.length > 0;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const id = model.knownJobs[this.indexSeed % model.knownJobs.length]!;
    this.pickedId = id;
    const key = model.keyOf.get(id);
    const holderBefore = key !== undefined ? model.holderOf.get(key) : undefined;
    if (key !== undefined && holderBefore === undefined) {
      model.holderOf.set(key, id);
    }
    model.ending.add(id);

    real.holdUntilRecorded(id);
    expect(real.awaitsRecord(id)).toBe(true);
    if (key !== undefined && holderBefore !== undefined && holderBefore !== id) {
      expect(real.holder(key)).toBe(holderBefore);
    }
    if (key !== undefined && holderBefore === undefined) {
      expect(real.holder(key)).toBe(id);
    }
    assertInvariants(model, real);
  }

  toString(): string {
    return `holdUntilRecorded(${this.pickedId ?? `#${this.indexSeed}`})`;
  }
}

class RecordedCommand implements fc.Command<JobKeysModel, JobKeys> {
  private pickedId: string | null = null;
  constructor(private readonly indexSeed: number) {}

  check(model: Readonly<JobKeysModel>): boolean {
    return model.knownJobs.length > 0;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const id = model.knownJobs[this.indexSeed % model.knownJobs.length]!;
    this.pickedId = id;
    model.ending.delete(id);

    real.recorded(id);
    expect(real.awaitsRecord(id)).toBe(false);
    assertInvariants(model, real);
  }

  toString(): string {
    return `recorded(${this.pickedId ?? `#${this.indexSeed}`})`;
  }
}

class YieldStoppedCheckCommand implements fc.Command<JobKeysModel, JobKeys> {
  constructor(private readonly key: string) {}

  check(): boolean {
    return true;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const previousHolder = model.holderOf.get(this.key);
    model.holderOf.delete(this.key);
    if (previousHolder !== undefined && model.keyOf.get(previousHolder) === this.key) {
      model.keyOf.delete(previousHolder);
      model.yieldedOldKey.set(previousHolder, this.key);
    }

    real.yieldStoppedCheck(this.key);
    expect(real.holder(this.key)).toBeUndefined();
    assertInvariants(model, real);
  }

  toString(): string {
    return `yieldStoppedCheck(${this.key})`;
  }
}

const keyArb = fc.constantFrom(...KEY_POOL);
const indexArb = fc.integer({ min: 0, max: 32 });

const commandArb = fc.commands(
  [
    keyArb.map((key) => new TakeCommand(key)),
    indexArb.map((index) => new ReleaseCommand(index)),
    indexArb.map((index) => new HoldUntilRecordedCommand(index)),
    indexArb.map((index) => new RecordedCommand(index)),
    keyArb.map((key) => new YieldStoppedCheckCommand(key)),
  ],
  { maxCommands: 60, size: 'max' },
);

describe('JobKeys stateful model', () => {
  it('preserves single-holder semantics, overwrite isolation, ending-hold protection, and yielded-check non-reclaim across arbitrary command sequences', async () => {
    await fc.assert(
      fc.property(commandArb, (commands) => {
        fc.modelRun(() => ({ model: createModel(), real: new JobKeys() }), commands);
      }),
      propertyOptions(150),
    );
  });
});
