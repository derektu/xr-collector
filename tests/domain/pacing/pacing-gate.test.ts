// Broken, YouTube blocks collection for requests sent too fast or during a cooldown, a cooldown is forgotten on restart,
// or one RSS feed's limit holds back the others.
import { EMPTY_LISTING } from '../../support/document-vault-stubs.js';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import {
  type PacingEvent,
  waitRangeFromEnv,
  PacingGate,
  type PacingGateOptions,
} from '../../../src/domain/pacing/pacing-gate.js';
import { rssDefinition } from '../../../src/domain/sources/rss/server.js';
import { YOUTUBE_PACING } from '../../../src/domain/sources/youtube/server.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import type { SubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { timersAfter } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const T0 = Date.parse('2026-10-15T06:00:00.000Z');
const MINUTE = 60_000;
const MIDDLE_OF_RANGE = 0.5;

interface Timer { at: number; callback: () => void; cancelled: boolean }

function harness() {
  let now = T0;
  const timers: Timer[] = [];
  const options: PacingGateOptions = {
    log: recordingLog(),
    waitRangeMs: { min: 4_000, max: 12_000 },
    now: () => new Date(now),
    random: () => MIDDLE_OF_RANGE,
    timers: timersAfter((ms, callback) => {
      const timer = { at: now + ms, callback, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    }),
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      await settle();
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      due.cancelled = true;
      due.callback();
      await settle();
    }
    now = target;
    await settle();
  };
  return {
    options,
    advance,
    clock: () => now,
    activeTimers: () => timers.filter((timer) => !timer.cancelled).length,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

function controlled<T>() {
  let finish!: (value: T) => void;
  let fail!: (error: unknown) => void;
  let started = false;
  const promise = new Promise<T>((resolve, reject) => { finish = resolve; fail = reject; });
  return {
    request: () => { started = true; return promise; },
    get started() { return started; },
    finish: (value: T) => finish(value),
    fail: (error: unknown) => fail(error),
  };
}

const limited = () => new CollectorError('rate_limited', 'YouTube 暫時限制連線。', { detail: 'ERROR: HTTP Error 429: Too Many Requests' });

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('YouTube request channel (P-T3)', () => {
  it('runs one request at a time and spaces requests by a random wait from the end of the previous one', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const first = controlled<string>();
    const second = controlled<string>();
    const results = [gate.run('background', first.request), gate.run('background', second.request)];
    await settle();
    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(gate.status().state).toBe('busy');

    await h.advance(30_000);
    expect(second.started).toBe(false);
    first.finish('a');
    await settle();
    await h.advance(7_999);
    expect(second.started).toBe(false);
    await h.advance(1);
    expect(second.started).toBe(true);
    second.finish('b');
    expect(await Promise.all(results)).toEqual(['a', 'b']);
    expect(gate.status()).toEqual({ state: 'idle', level: 0, waitRangeMs: { min: 4_000, max: 12_000 } });
  });

  it('draws each wait anywhere in the range', async () => {
    const h = harness();
    const draws = [0, 0.999999];
    const gate = await PacingGate.open(YOUTUBE_PACING, { ...h.options, random: () => draws.shift() ?? 0 });
    const starts: number[] = [];
    const request = async () => { starts.push(h.clock()); };
    const all = [gate.run('background', request), gate.run('background', request), gate.run('background', request)];
    await h.advance(20_000);
    await Promise.all(all);
    expect(starts.map((at) => at - T0)).toEqual([0, 4_000, 16_000]);
  });

  it('sends a request at once after the channel was idle longer than the wait', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    await gate.run('background', async () => 'first');
    await h.advance(13_000);
    const next = controlled<string>();
    const result = gate.run('background', next.request);
    await settle();
    expect(next.started).toBe(true);
    next.finish('second');
    expect(await result).toBe('second');
  });

  it('puts an interactive request before queued background work', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const order: string[] = [];
    const running = controlled<void>();
    const all = [
      gate.run('background', running.request),
      gate.run('background', async () => { order.push('background-1'); }),
      gate.run('background', async () => { order.push('background-2'); }),
    ];
    await settle();
    all.push(gate.run('interactive', async () => { order.push('preview'); }));
    running.finish();
    await h.advance(60_000);
    await Promise.all(all);
    expect(order).toEqual(['preview', 'background-1', 'background-2']);
  });

  it('removes a request whose signal aborts while it waits, and keeps the running one', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const running = controlled<string>();
    const abort = new AbortController();
    const reason = new Error('hold');
    const first = gate.run('background', running.request, abort.signal);
    const waiting = gate.run('background', async () => 'never', abort.signal);
    await settle();
    abort.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    running.finish('done');
    expect(await first).toBe('done');
    await expect(gate.run('background', async () => 'x', abort.signal)).rejects.toBe(reason);
  });

  it.each([
    { reason: 'times out', trigger: (fireTimeout: () => void) => fireTimeout(), code: 'network_error' },
    { reason: 'is cancelled', trigger: (_fireTimeout: () => void, abort: AbortController) => abort.abort(new CollectorError('vault_busy', 'stopping')), code: 'vault_busy' },
  ])('drops a channel preview that $reason while it waits for its turn, so it is never sent', async ({ trigger, code }) => {
    const gate = await PacingGate.open(YOUTUBE_PACING, { log: recordingLog(), waitRangeMs: { min: 0, max: 0 } });
    let finishRunning!: () => void;
    const running = gate.run('background', () => new Promise<void>((resolve) => { finishRunning = resolve; }));
    let previewRequests = 0;
    const timeouts: Array<{ ms: number; run: () => void }> = [];
    const store = { list: async () => [] } as unknown as SubscriptionStore;
    const subscriptions = new SubscriptionService('youtube', store, {} as never, {
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      recordEvent: () => undefined,
      autoCollection: async () => true,
      documents: EMPTY_LISTING,
      deleteDocument: async () => undefined,
      timers: timersAfter((ms, run) => { timeouts.push({ ms, run }); return () => undefined; }),
      resolveTarget: (url, signal) => gate.run('interactive', async () => {
        previewRequests += 1;
        return { id: 'UCabcdefghijklmnopqrstuv', title: '頻道', url };
      }, signal),
    });

    const abort = new AbortController();
    const preview = subscriptions.preview('https://www.youtube.com/@example', abort.signal);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]!.ms).toBe(60_000);
    trigger(timeouts[0]!.run, abort);
    await expect(preview).rejects.toMatchObject({ code });
    expect(gate.status().state).toBe('busy');
    finishRunning();
    await running;
    await gate.run('background', async () => undefined);
    expect(previewRequests).toBe(0);
    expect(gate.status().state).toBe('idle');
  });
});

describe('cooldown after YouTube limits requests (P-T4)', () => {
  it('pauses every request, doubles the cooldown with each consecutive limit up to 60 minutes', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const events: PacingEvent[] = [];
    gate.subscribe((event) => events.push(event));
    const durations: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      const started = h.clock();
      const error = await gate.run('background', async () => { throw limited(); }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'rate_limited' });
      const until = (error as CollectorError).retryAt!;
      durations.push((Date.parse(until) - started) / MINUTE);
      expect(gate.status()).toMatchObject({ state: 'cooldown', cooldownUntil: until, level: index + 1 });
      await expect(gate.run('interactive', async () => 'preview')).rejects.toMatchObject({ code: 'rate_limited', retryAt: until });
      await h.advance(Date.parse(until) - h.clock());
      expect(gate.status().state).toBe('idle');
    }
    expect(durations).toEqual([5, 10, 20, 40, 60, 60]);
    expect(events.filter((event) => event.type === 'rate_limited').map((event) => event.type === 'rate_limited' && event.level))
      .toEqual([1, 2, 3, 4, 5, 6]);
    expect(events.filter((event) => event.type === 'cooldown_ended')).toHaveLength(6);
    expect(events[0]).toMatchObject({ type: 'rate_limited', detail: 'ERROR: HTTP Error 429: Too Many Requests' });
  });

  it('starts over at 5 minutes after a successful request', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    await gate.run('background', async () => { throw limited(); }).catch(() => undefined);
    await h.advance(5 * MINUTE);
    await gate.run('background', async () => { throw limited(); }).catch(() => undefined);
    expect(gate.status().level).toBe(2);
    await h.advance(10 * MINUTE);
    await gate.run('background', async () => 'ok');
    expect(gate.status().level).toBe(0);
    await h.advance(20_000);
    const error = await gate.run('background', async () => { throw limited(); }).catch((caught: unknown) => caught as CollectorError);
    expect(Date.parse(error.retryAt!) - h.clock()).toBe(5 * MINUTE);
  });

  it('starts over at 5 minutes when the previous limit was more than 2 hours ago', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    await gate.run('background', async () => { throw limited(); }).catch(() => undefined);
    await h.advance(2 * 60 * MINUTE + 1);
    const error = await gate.run('background', async () => { throw limited(); }).catch((caught: unknown) => caught as CollectorError);
    expect(gate.status().level).toBe(1);
    expect(Date.parse(error.retryAt!) - h.clock()).toBe(5 * MINUTE);
  });

  it('rejects requests already waiting for their turn when a cooldown starts', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const running = controlled<string>();
    const first = gate.run('background', running.request);
    const waiting = gate.run('background', async () => 'later');
    await settle();
    running.fail(limited());
    await expect(first).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(waiting).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('keeps the cooldown across restarts in its state file, and ends one that ran out while stopped', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-youtube-gate-'));
    directories.push(directory);
    const statePath = path.join(directory, 'youtube-pacing.json');
    const h = harness();
    const first = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    const error = await first.run('background', async () => { throw limited(); }).catch((caught: unknown) => caught as CollectorError);
    await first.close();
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toMatchObject({ cooldownUntil: error.retryAt, level: 1 });

    const reopened = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    expect(reopened.status()).toMatchObject({ state: 'cooldown', cooldownUntil: error.retryAt, level: 1 });
    await h.advance(5 * MINUTE);
    expect(reopened.status().state).toBe('idle');

    await reopened.close();
    await writeFile(statePath, JSON.stringify({ cooldownUntil: new Date(h.clock() - 1).toISOString(), level: 3, lastLimitedAt: null }));
    const later = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    expect(later.status()).toEqual({ state: 'idle', level: 3, waitRangeMs: { min: 4_000, max: 12_000 } });

    await later.close();
    await writeFile(statePath, '{');
    const broken = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    expect(broken.status()).toMatchObject({ state: 'idle', level: 0 });
    await broken.close();
  });

  it('rejects non-finite level, non-object JSON and invalid lastLimitedAt when opening state', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-youtube-gate-invalid-'));
    directories.push(directory);
    const statePath = path.join(directory, 'youtube-pacing.json');
    const h = harness();

    await writeFile(statePath, '{"cooldownUntil":null,"level":1e309,"lastLimitedAt":"not-a-date"}');
    const invalidFields = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    expect(invalidFields.status()).toMatchObject({ state: 'idle', level: 0 });
    const nextError = await invalidFields.run('background', async () => { throw limited(); }).catch((caught: unknown) => caught as CollectorError);
    expect(invalidFields.status().level).toBe(1);
    expect(Date.parse(nextError.retryAt!) - h.clock()).toBe(5 * MINUTE);
    await invalidFields.close();

    await writeFile(statePath, '[]');
    const arrayJson = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });
    expect(arrayJson.status()).toMatchObject({ state: 'idle', level: 0 });
    await arrayJson.close();
  });

  it('does not deadlock when request throws synchronously, whether started immediately or after waiting', async () => {
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, h.options);
    const syncError = new Error('sync boom');

    await expect(gate.run('background', () => { throw syncError; })).rejects.toBe(syncError);
    expect(gate.status().state).toBe('idle');

    const queuedSync = gate.run('background', () => { throw new Error('queued sync boom'); });
    const afterQueued = gate.run('background', async () => 'recovered');
    await h.advance(30_000);
    await expect(queuedSync).rejects.toThrow('queued sync boom');
    await expect(afterQueued).resolves.toBe('recovered');
    expect(gate.status().state).toBe('idle');
    await gate.close();
  });

  it('cancels wait and cooldown timers on close, awaits pending writes, and cancels a wait timer when the last waiter aborts', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-youtube-gate-close-'));
    directories.push(directory);
    const statePath = path.join(directory, 'youtube-pacing.json');
    const h = harness();
    const gate = await PacingGate.open(YOUTUBE_PACING, { ...h.options, statePath });

    await gate.run('background', async () => 'first');
    const abort = new AbortController();
    const aborted = gate.run('background', async () => 'aborted', abort.signal);
    expect(h.activeTimers()).toBe(1);
    abort.abort(new Error('cancelled'));
    await expect(aborted).rejects.toThrow('cancelled');
    expect(h.activeTimers()).toBe(0);

    await h.advance(12_000);
    await gate.run('background', async () => { throw limited(); }).catch(() => undefined);
    expect(h.activeTimers()).toBe(1);
    await gate.close();
    expect(h.activeTimers()).toBe(0);
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toMatchObject({ level: 1 });

    const waitingGate = await PacingGate.open(YOUTUBE_PACING, h.options);
    await waitingGate.run('background', async () => 'done');
    const queued = waitingGate.run('background', async () => 'queued');
    expect(h.activeTimers()).toBe(1);
    await waitingGate.close();
    expect(h.activeTimers()).toBe(0);
    await expect(queued).rejects.toMatchObject({ code: 'vault_busy' });
    await expect(waitingGate.run('background', async () => 'after-close')).rejects.toMatchObject({ code: 'vault_busy' });
  });

  it('reads the acceptance override of the wait range', () => {
    expect(waitRangeFromEnv('100,300')).toEqual({ min: 100, max: 300 });
    expect(waitRangeFromEnv(' 0 , 0 ')).toEqual({ min: 0, max: 0 });
    expect(waitRangeFromEnv('300,100')).toBeUndefined();
    expect(waitRangeFromEnv('fast')).toBeUndefined();
    expect(waitRangeFromEnv(undefined)).toBeUndefined();
  });
});

describe('a group without cooldowns (RSS)', () => {
  it('fails only the limited request: no cooldown, no event, no state file, and the next request goes out after the usual wait', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-rss-gate-'));
    directories.push(directory);
    const statePath = path.join(directory, 'rss-pacing.json');
    const h = harness();
    const gate = await PacingGate.open(rssDefinition.urlCollection.pacing!, { ...h.options, statePath });
    const events: PacingEvent[] = [];
    gate.subscribe((event) => events.push(event));

    const siteLimit = new CollectorError('rate_limited', '這個網站暫時限制連線。');
    const running = controlled<string>();
    const first = gate.run('background', running.request);
    const waiting = gate.run('background', async () => 'other feed');
    await settle();
    running.fail(siteLimit);
    await expect(first).rejects.toBe(siteLimit);
    expect(siteLimit.retryAt).toBeUndefined();
    expect(gate.status()).toEqual({ state: 'waiting', level: 0, waitRangeMs: { min: 4_000, max: 12_000 } });
    await h.advance(8_000);
    await expect(waiting).resolves.toBe('other feed');
    expect(events).toEqual([]);
    await gate.close();
    expect(existsSync(statePath)).toBe(false);
  });
});
