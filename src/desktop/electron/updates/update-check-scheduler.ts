import { systemTimers, type Timers } from '../../../shared/lib/time.js';

export const updateCheckTiming = {
  startupDelayMs: 30_000,
  intervalMs: 24 * 60 * 60 * 1_000,
} as const;

export interface UpdateCheckSchedulerOptions {
  check(): Promise<unknown>;
  lastAttemptAt(): string | null;
  available(): boolean;
  timers?: Timers;
  now?: () => number;
}

export function startUpdateCheckScheduler(options: UpdateCheckSchedulerOptions): { wake(): Promise<boolean>; stop(): void } {
  const timers = options.timers ?? systemTimers;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let stopped = false;
  let running: Promise<unknown> | null = null;
  let cancelTimer: (() => void) | null = null;

  const isStopped = () => stopped;
  const attempt = async (): Promise<boolean> => {
    if (isStopped() || !options.available() || running) return false;
    running = options.check();
    try { await running; } finally { running = null; if (!isStopped()) arm(updateCheckTiming.intervalMs); }
    return true;
  };
  const arm = (delay: number, startup = false) => {
    cancelTimer?.();
    cancelTimer = timers.after(delay, () => {
      cancelTimer = null;
      const lastAttempt = attemptTime();
      if (startup && (lastAttempt === null || lastAttempt < startedAt)) {
        void attempt().catch(() => {});
        return;
      }
      const remaining = dueIn();
      if (remaining > 0) { arm(remaining); return; }
      void attempt().catch(() => {});
    });
  };
  const attemptTime = (): number | null => {
    const value = options.lastAttemptAt();
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const dueIn = () => {
    const value = attemptTime();
    if (value === null) return 0;
    return Math.max(0, updateCheckTiming.intervalMs - (now() - value));
  };

  arm(updateCheckTiming.startupDelayMs, true);
  return {
    wake: async () => dueIn() === 0 ? attempt() : false,
    stop: () => { stopped = true; cancelTimer?.(); cancelTimer = null; },
  };
}
