// Broken, queued writes overlap or stall after a failed task, or teardown silently drops the first error.
import { describe, expect, it } from 'vitest';
import { SerialQueue, throwFirstRejection } from '../../../src/shared/lib/serial.js';
import { flushMicrotasks } from '../../support/wait.js';

describe('SerialQueue', () => {
  it('runs queued tasks strictly in FIFO order and continues after a rejection', async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    let releaseFirst!: () => void;

    const first = queue.run(async () => {
      events.push('first:start');
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      events.push('first:fail');
      throw new Error('first failed');
    });
    const second = queue.run(async () => {
      events.push('second:run');
      return 42;
    });

    await flushMicrotasks();
    expect(events).toEqual(['first:start']);

    releaseFirst();
    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBe(42);
    await queue.idle();
    expect(events).toEqual(['first:start', 'first:fail', 'second:run']);
  });
});

describe('throwFirstRejection', () => {
  it('does nothing when every settled result succeeded and re-throws the first rejection reason otherwise', () => {
    expect(() => throwFirstRejection([{ status: 'fulfilled', value: 1 }])).not.toThrow();
    const first = new Error('first');
    const second = new Error('second');
    expect(() => throwFirstRejection([
      { status: 'fulfilled', value: 'ok' },
      { status: 'rejected', reason: first },
      { status: 'rejected', reason: second },
    ])).toThrow(first);
  });
});
