// Broken, the same video or subscription check runs twice at once, a displaced job frees a key
// held by another job, or a paused subscription stays blocked by an old stopped check.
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
}

function createModel(): JobKeysModel {
  return {
    nextId: 1,
    knownJobs: [],
    keyOf: new Map(),
    holderOf: new Map(),
  };
}

function takeInModel(model: JobKeysModel, id: string, key: string): void {
  const previousKey = model.keyOf.get(id);
  if (previousKey !== undefined) model.holderOf.delete(previousKey);
  const previousHolder = model.holderOf.get(key);
  if (previousHolder !== undefined) model.keyOf.delete(previousHolder);
  model.keyOf.set(id, key);
  model.holderOf.set(key, id);
}

function assertInvariants(model: JobKeysModel, real: JobKeys): void {
  expect(model.keyOf.size).toBe(model.holderOf.size);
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
  for (const [id, key] of model.keyOf) {
    expect(model.holderOf.get(key)).toBe(id);
    expect(real.holder(key)).toBe(id);
  }
}

class TakeNewCommand implements fc.Command<JobKeysModel, JobKeys> {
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
    takeInModel(model, id, this.key);

    real.take(id, this.key);
    assertInvariants(model, real);
  }

  toString(): string {
    return `take(${this.assignedId ?? '?'}, ${this.key})`;
  }
}

class TakeExistingCommand implements fc.Command<JobKeysModel, JobKeys> {
  private pickedId: string | null = null;
  constructor(
    private readonly indexSeed: number,
    private readonly key: string,
  ) {}

  check(model: Readonly<JobKeysModel>): boolean {
    return model.knownJobs.length > 0;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const id = model.knownJobs[this.indexSeed % model.knownJobs.length]!;
    this.pickedId = id;
    takeInModel(model, id, this.key);

    real.take(id, this.key);
    assertInvariants(model, real);
  }

  toString(): string {
    return `takeExisting(${this.pickedId ?? `#${this.indexSeed}`}, ${this.key})`;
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

    real.release(id);

    if (heldBefore !== undefined) {
      model.keyOf.delete(id);
      model.holderOf.delete(heldBefore);
    }
    assertInvariants(model, real);
  }

  toString(): string {
    return `release(${this.pickedId ?? `#${this.indexSeed}`})`;
  }
}

class YieldStoppedCheckCommand implements fc.Command<JobKeysModel, JobKeys> {
  constructor(private readonly key: string) {}

  check(): boolean {
    return true;
  }

  run(model: JobKeysModel, real: JobKeys): void {
    const previousHolder = model.holderOf.get(this.key);
    if (previousHolder !== undefined) {
      model.holderOf.delete(this.key);
      model.keyOf.delete(previousHolder);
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
    keyArb.map((key) => new TakeNewCommand(key)),
    fc.tuple(indexArb, keyArb).map(([index, key]) => new TakeExistingCommand(index, key)),
    indexArb.map((index) => new ReleaseCommand(index)),
    keyArb.map((key) => new YieldStoppedCheckCommand(key)),
  ],
  { maxCommands: 60, size: 'max' },
);

describe('JobKeys stateful model', () => {
  it('preserves strict one-to-one ownership, overwrite isolation, and stopped-check yielding across arbitrary command sequences', async () => {
    await fc.assert(
      fc.property(commandArb, (commands) => {
        fc.modelRun(() => ({ model: createModel(), real: new JobKeys() }), commands);
      }),
      propertyOptions(150),
    );
  });
});
