// Broken, the same video or check runs twice at once, a check that just ended starts again before its
// subscription recorded the end, or a paused subscription cannot be checked again until its old check ends.
import { describe, expect, it } from 'vitest';
import { JobKeys } from '../../../src/domain/jobs/job-keys.js';

type Step = (keys: JobKeys) => void;

const take = (id: string, key: string): Step => (keys) => keys.take(id, key);
const release = (id: string): Step => (keys) => keys.release(id);
const holdUntilRecorded = (id: string): Step => (keys) => keys.holdUntilRecorded(id);
const recorded = (id: string): Step => (keys) => keys.recorded(id);
const yieldStoppedCheck = (key: string): Step => (keys) => keys.yieldStoppedCheck(key);

function holderAfter(steps: Step[], key: string): string | undefined {
  const keys = new JobKeys();
  for (const step of steps) step(keys);
  return keys.holder(key);
}

describe('one job in progress per key', () => {
  it.each<[string, Step[], string | undefined]>([
    ['a key nobody took is free', [], undefined],
    ['a job holds its key while in progress', [take('a', 'k')], 'a'],
    ['a job that left frees its key', [take('a', 'k'), release('a')], undefined],
    ['a job leaving does not free a key another job holds', [take('a', 'k'), yieldStoppedCheck('k'), take('b', 'k'), release('a')], 'b'],
    ['other keys are not affected', [take('a', 'k'), take('b', 'other'), release('b')], 'a'],
  ])('%s', (_name, steps, holder) => {
    expect(holderAfter(steps, 'k')).toBe(holder);
  });
});

describe('a check that ended holds its key until its subscription record is written', () => {
  it.each<[string, Step[], string | undefined]>([
    ['leaving the run does not free the key', [take('c', 'k'), holdUntilRecorded('c'), release('c')], 'c'],
    ['the key is freed once recorded and left', [take('c', 'k'), holdUntilRecorded('c'), release('c'), recorded('c'), release('c')], undefined],
  ])('%s', (_name, steps, holder) => {
    expect(holderAfter(steps, 'k')).toBe(holder);
  });

  it('counts as awaiting its record until recorded', () => {
    const keys = new JobKeys();
    keys.take('c', 'k');
    expect(keys.awaitsRecord('c')).toBe(false);
    keys.holdUntilRecorded('c');
    expect(keys.awaitsRecord('c')).toBe(true);
    keys.recorded('c');
    expect(keys.awaitsRecord('c')).toBe(false);
  });
});

describe('pausing or removing a subscription makes its check in progress yield the key', () => {
  it.each<[string, Step[], string | undefined]>([
    ['a running check yields', [take('c', 'k'), yieldStoppedCheck('k')], undefined],
    ['a check awaiting its record yields', [take('c', 'k'), holdUntilRecorded('c'), release('c'), yieldStoppedCheck('k')], undefined],
    ['a new check takes the key while the old one still runs', [take('c', 'k'), yieldStoppedCheck('k'), take('d', 'k')], 'd'],
    ['the old check leaving keeps the new one', [take('c', 'k'), yieldStoppedCheck('k'), take('d', 'k'), release('c')], 'd'],
    ['the old check ending and recorded keeps the new one', [take('c', 'k'), yieldStoppedCheck('k'), take('d', 'k'), holdUntilRecorded('c'), release('c'), recorded('c'), release('c')], 'd'],
    ['an old check ending after it yielded does not reclaim the free key', [take('c', 'k'), yieldStoppedCheck('k'), holdUntilRecorded('c'), release('c')], undefined],
  ])('%s', (_name, steps, holder) => {
    expect(holderAfter(steps, 'k')).toBe(holder);
  });

  it('keeps tracking awaitsRecord for a yielded check until recorded', () => {
    const keys = new JobKeys();
    keys.take('c', 'k');
    keys.yieldStoppedCheck('k');
    keys.holdUntilRecorded('c');
    keys.release('c');
    expect(keys.awaitsRecord('c')).toBe(true);
    keys.recorded('c');
    expect(keys.awaitsRecord('c')).toBe(false);
  });
});
