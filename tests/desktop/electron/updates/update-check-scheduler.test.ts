// Broken, the App stops checking for updates, or checks more often than it should.
import { expect, it, vi } from 'vitest';
import { startUpdateCheckScheduler, updateCheckTiming } from '../../../../src/desktop/electron/updates/update-check-scheduler.js';
import { timersAfter } from '../../../support/timers.js';
import { flushMicrotasks } from '../../../support/wait.js';

interface ScheduledTimer {
  at: number;
  callback: () => void;
  cancelled: boolean;
}

function clock(initialIso = '2026-10-28T00:00:00.000Z') {
  let current = Date.parse(initialIso);
  const scheduled: ScheduledTimer[] = [];
  const timers = timersAfter((ms, callback) => {
    const timer: ScheduledTimer = { at: current + ms, callback, cancelled: false };
    scheduled.push(timer);
    return () => { timer.cancelled = true; };
  });
  const advance = async (ms: number) => {
    const target = current + ms;
    for (;;) {
      await flushMicrotasks();
      const due = scheduled.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      current = Math.max(current, due.at);
      due.cancelled = true;
      due.callback();
      await flushMicrotasks();
    }
    current = target;
    await flushMicrotasks();
  };
  return {
    timers,
    now: () => current,
    setNow: (ms: number) => { current = ms; },
    advance,
  };
}

it('checks after 30 seconds, then waits 24 hours', async () => {
  const c = clock();
  let lastAttempt: string | null = null;
  const check = vi.fn(async () => { lastAttempt = new Date(c.now()).toISOString(); });
  const scheduler = startUpdateCheckScheduler({ check, lastAttemptAt: () => lastAttempt, available: () => true, timers: c.timers, now: c.now });
  await c.advance(updateCheckTiming.startupDelayMs - 1);
  expect(check).not.toHaveBeenCalled();
  await c.advance(1);
  expect(check).toHaveBeenCalledTimes(1);
  await c.advance(updateCheckTiming.intervalMs - 1);
  expect(check).toHaveBeenCalledTimes(1);
  await c.advance(1);
  expect(check).toHaveBeenCalledTimes(2);
  scheduler.stop();
});

it('runs the startup check even when the previous process attempted an hour ago', async () => {
  const c = clock('2026-10-28T00:00:00.000Z');
  let lastAttempt: string | null = new Date(c.now() - 60 * 60 * 1_000).toISOString();
  const check = vi.fn(async () => { lastAttempt = new Date(c.now()).toISOString(); });
  const scheduler = startUpdateCheckScheduler({ check, lastAttemptAt: () => lastAttempt, available: () => true, timers: c.timers, now: c.now });
  await c.advance(updateCheckTiming.startupDelayMs);
  expect(check).toHaveBeenCalledTimes(1);
  await c.advance(updateCheckTiming.intervalMs - 1);
  expect(check).toHaveBeenCalledTimes(1);
  scheduler.stop();
});

it('wake retries only when the last attempt is due, including after a failed check', async () => {
  const c = clock('2026-10-28T00:00:00.000Z');
  let lastAttempt = new Date(c.now() - updateCheckTiming.intervalMs).toISOString();
  const check = vi.fn(async () => { lastAttempt = new Date(c.now()).toISOString(); throw new Error('offline'); });
  const scheduler = startUpdateCheckScheduler({ check, lastAttemptAt: () => lastAttempt, available: () => true, timers: c.timers, now: c.now });
  await expect(scheduler.wake()).rejects.toThrow('offline');
  expect(check).toHaveBeenCalledTimes(1);
  expect(await scheduler.wake()).toBe(false);
  c.setNow(c.now() + updateCheckTiming.intervalMs);
  await expect(scheduler.wake()).rejects.toThrow('offline');
  expect(check).toHaveBeenCalledTimes(2);
  scheduler.stop();
});

it('re-arms startup and interval timers from a newer manual attempt instead of checking early', async () => {
  const c = clock('2026-10-28T00:00:00.000Z');
  let lastAttempt: string | null = null;
  const check = vi.fn(async () => undefined);
  const scheduler = startUpdateCheckScheduler({ check, lastAttemptAt: () => lastAttempt, available: () => true, timers: c.timers, now: c.now });
  lastAttempt = new Date(c.now()).toISOString();
  await c.advance(updateCheckTiming.startupDelayMs);
  expect(check).not.toHaveBeenCalled();
  await c.advance(updateCheckTiming.intervalMs - updateCheckTiming.startupDelayMs);
  expect(check).toHaveBeenCalledTimes(1);
  c.setNow(c.now() + updateCheckTiming.intervalMs - 60 * 60 * 1_000);
  lastAttempt = new Date(c.now()).toISOString();
  await c.advance(60 * 60 * 1_000);
  expect(check).toHaveBeenCalledTimes(1);
  await c.advance(updateCheckTiming.intervalMs - 60 * 60 * 1_000);
  expect(check).toHaveBeenCalledTimes(2);
  scheduler.stop();
});

it('contains a rejected timer check and continues scheduling', async () => {
  const c = clock();
  let attempts = 0; let lastAttempt: string | null = null;
  const scheduler = startUpdateCheckScheduler({
    check: async () => { attempts += 1; lastAttempt = new Date(c.now()).toISOString(); throw new Error('save failed'); },
    lastAttemptAt: () => lastAttempt, available: () => true, timers: c.timers, now: c.now,
  });
  await c.advance(updateCheckTiming.startupDelayMs);
  expect(attempts).toBe(1);
  await c.advance(updateCheckTiming.intervalMs);
  expect(attempts).toBe(2);
  scheduler.stop();
});
