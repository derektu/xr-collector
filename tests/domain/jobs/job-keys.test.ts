// Broken, the same video or check runs twice at once, a paused subscription cannot be checked again
// until its old check ends, or a displaced job releases a key held by a newer job.
import { describe, expect, it } from 'vitest';
import { JobKeys } from '../../../src/domain/jobs/job-keys.js';

type Step = (keys: JobKeys) => void;

const take = (id: string, key: string): Step => (keys) => keys.take(id, key);
const release = (id: string): Step => (keys) => keys.release(id);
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
    ['retaking the same key keeps the same holder', [take('a', 'k'), take('a', 'k')], 'a'],
    ['taking an occupied key replaces the holder and isolates the displaced job', [take('a', 'k'), take('b', 'k'), release('a')], 'b'],
  ])('%s', (_name, steps, holder) => {
    expect(holderAfter(steps, 'k')).toBe(holder);
  });

  it('frees the previous key when the same job takes another key', () => {
    const keys = new JobKeys();
    keys.take('a', 'k1');
    keys.take('a', 'k2');
    expect(keys.holder('k1')).toBeUndefined();
    expect(keys.holder('k2')).toBe('a');
    keys.release('a');
    expect(keys.holder('k2')).toBeUndefined();
  });

  it('keeps one-to-one ownership when a job switches onto another job\'s key and the displaced job leaves', () => {
    const keys = new JobKeys();
    keys.take('a', 'k1');
    keys.take('b', 'k2');
    keys.take('a', 'k2');
    keys.release('b');
    expect(keys.holder('k1')).toBeUndefined();
    expect(keys.holder('k2')).toBe('a');
  });
});

describe('pausing or removing a subscription makes its check in progress yield the key', () => {
  it.each<[string, Step[], string | undefined]>([
    ['a running check yields', [take('c', 'k'), yieldStoppedCheck('k')], undefined],
    ['yielding an unheld key leaves it free', [yieldStoppedCheck('k')], undefined],
    ['a new check takes the key while the old one still runs', [take('c', 'k'), yieldStoppedCheck('k'), take('d', 'k')], 'd'],
    ['the old check leaving keeps the new one', [take('c', 'k'), yieldStoppedCheck('k'), take('d', 'k'), release('c')], 'd'],
  ])('%s', (_name, steps, holder) => {
    expect(holderAfter(steps, 'k')).toBe(holder);
  });
});
