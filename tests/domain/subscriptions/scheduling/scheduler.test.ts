// Broken, subscriptions are checked late, twice, fail to record dispatch errors, or run while paused, offline or asleep.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connectivity } from '../../../../src/domain/jobs/connectivity.js';
import type { CollectionPolicy } from '../../../../src/domain/sources/youtube/settings.js';
import { CollectionScheduler, type ScheduledRunner, type ScheduleStore, type StoredSchedule } from '../../../../src/domain/subscriptions/scheduling/scheduler.js';
import { JsonScheduleStore } from '../../../../src/domain/subscriptions/storage/schedule-store.js';
import type { StartRunRequest } from '../../../../src/domain/subscriptions/subscription-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { VaultEvent } from '../../../../src/shared/activity/activity-types.js';
import { eventSpec } from '../../../../src/shared/activity/event-catalog.js';
import { CollectionPause } from '../../../../src/shared/jobs/collection-pause.js';
import type { JobSubmission } from '../../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { isRecord } from '../../../../src/shared/lib/records.js';
import type { SubscriptionRecord, SubscriptionSettings } from '../../../../src/shared/subscriptions/subscription-types.js';
import { TestResources } from '../../../support/job-harness.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { createYouTubeSubscriptionWorld } from '../../../support/subscription-harness.js';
import { eventually, flushMicrotasks } from '../../../support/wait.js';

const MINUTE = 60_000;
const DAY_POLL = 24 * 60 * MINUTE;
const T0 = '2026-10-15T04:00:00.000Z';
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

class MemoryScheduleStore implements ScheduleStore {
  saves: StoredSchedule[] = [];
  constructor(private value: StoredSchedule = { enabled: true }) {}
  async load(): Promise<StoredSchedule> { return structuredClone(this.value); }
  async save(value: StoredSchedule): Promise<void> {
    this.value = structuredClone(value);
    this.saves.push(structuredClone(value));
  }
}

function stubRecord(id: string, overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id, title: `訂閱 ${id}`, url: `https://example.com/${id}`, enabled: true, addedAt: T0, updatedAt: T0,
    settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
    nextCheckAt: T0, lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null,
    ...overrides,
  };
}

function stubRunner(
  type: string,
  records: SubscriptionRecord[],
  hooks: {
    onStartRun?: (request: StartRunRequest) => Promise<JobSubmission[]>;
    onPlanChecks?: (plan: { overdue: boolean }) => Promise<void>;
    onList?: () => Promise<SubscriptionRecord[]>;
  } = {},
) {
  const runs: StartRunRequest[] = [];
  const plans: Array<{ overdue: boolean }> = [];
  const runner: ScheduledRunner = {
    type,
    list: () => (hooks.onList ? hooks.onList() : Promise.resolve(records)),
    startRun: async (request) => { runs.push(request); return hooks.onStartRun ? hooks.onStartRun(request) : []; },
    planChecks: async (plan) => { plans.push(plan); if (hooks.onPlanChecks) await hooks.onPlanChecks(plan); },
  };
  return { runner, runs, plans, records };
}

function createStubScheduler(options: {
  runners?: ScheduledRunner[];
  enabled?: boolean;
  store?: ScheduleStore;
  now?: Date;
  pause?: CollectionPause;
} = {}) {
  const store = options.store ?? new MemoryScheduleStore({ enabled: options.enabled ?? true });
  const log = recordingLog();
  const events: Array<VaultEvent & { severity: string }> = [];
  const scheduler = resources.track(new CollectionScheduler(options.runners ?? [], store, {
    log,
    pollIntervalMs: DAY_POLL,
    ...(options.now ? { now: () => options.now! } : {}),
    pause: options.pause ?? new CollectionPause(),
    recordEvent: (entry) => events.push({ ...entry, severity: entry.severity ?? eventSpec(entry.eventType)!.severity }),
  }));
  return { scheduler, store, log, events, eventTypes: () => events.map((entry) => entry.eventType) };
}

async function realWorld(schedule: StoredSchedule = { enabled: true }, pause?: CollectionPause, connectivity?: Connectivity) {
  let scheduler!: CollectionScheduler;
  const w = await createYouTubeSubscriptionWorld(resources, {
    discovery: 2, capture: 4,
    ...(pause ? { pause } : {}),
    ...(connectivity ? { connectivity } : {}),
    autoCollection: () => scheduler.isEnabled(),
  });
  const scheduleStore = new MemoryScheduleStore(schedule);
  const events: Array<VaultEvent & { severity: string }> = [];
  scheduler = resources.track(new CollectionScheduler([w.channels], scheduleStore, {
    log: recordingLog(), now: w.now, pollIntervalMs: DAY_POLL,
    recordEvent: (entry) => events.push({ ...entry, severity: entry.severity ?? eventSpec(entry.eventType)!.severity }),
    pause: pause ?? new CollectionPause(),
  }));
  const runs = vi.spyOn(w.channels, 'startRun');
  const idle = async () => {
    await scheduler.idle();
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    (await w.jobs.hold())();
  };
  return {
    ...w, scheduler, scheduleStore, events, runs, idle,
    eventTypes: () => events.map((entry) => entry.eventType),
    async start() { await scheduler.start(); await scheduler.idle(); },
    async poll() { await scheduler.checkNow(); await idle(); },
    async subscribeChannel(name: string, settings: Partial<CollectionPolicy & SubscriptionSettings>): Promise<string> {
      const id = w.source.addChannel(name);
      w.source.publish(id, name.slice(0, 1), w.clock.now, [1]);
      return (await w.subscribe(name, settings)).id;
    },
    scheduledChecks(id: string): number {
      return w.jobs.list({ limit: 100 }).jobs.filter((job) => job.kind === 'youtube.channel' && job.source.id === id && job.scope?.trigger === 'scheduled').length;
    },
    async channel(id: string) { return (await w.channelStore.list()).find((channel) => channel.id === id)!; },
  };
}

describe('scheduler coordination with stub runners', () => {
  it('reports the newest check and the earliest enabled due check, omitting nextCheck when disabled', async () => {
    const records = [
      stubRecord('first', { title: '頻道一', lastCheckedAt: '2026-10-15T04:00:00.000Z', nextCheckAt: '2026-10-15T05:00:00.000Z' }),
      stubRecord('second', { title: '頻道二', lastCheckedAt: '2026-10-15T04:05:00.000Z', nextCheckAt: '2026-10-15T04:20:00.000Z' }),
    ];
    const { scheduler } = createStubScheduler({ runners: [stubRunner('youtube', records).runner] });

    expect(await scheduler.getSchedule()).toEqual({
      enabled: true,
      lastCheck: { type: 'youtube', subscriptionId: 'second', title: '頻道二', at: '2026-10-15T04:05:00.000Z' },
      nextCheck: { type: 'youtube', subscriptionId: 'second', title: '頻道二', at: '2026-10-15T04:20:00.000Z' },
    });

    records[1] = { ...records[1]!, enabled: false, nextCheckAt: null };
    expect(await scheduler.getSchedule()).toEqual({
      enabled: true,
      lastCheck: { type: 'youtube', subscriptionId: 'second', title: '頻道二', at: '2026-10-15T04:05:00.000Z' },
      nextCheck: { type: 'youtube', subscriptionId: 'first', title: '頻道一', at: '2026-10-15T05:00:00.000Z' },
    });

    await scheduler.updateSchedule({ enabled: false });
    expect(await scheduler.getSchedule()).toEqual({
      enabled: false,
      lastCheck: { type: 'youtube', subscriptionId: 'second', title: '頻道二', at: '2026-10-15T04:05:00.000Z' },
    });
  });

  it('runs only enabled runners on runNow and rejects when no subscription of any type is enabled', async () => {
    const fakeSubmission: JobSubmission = {
      deduplicated: false,
      job: {
        id: 'job-1', kind: 'youtube.channel', state: 'queued', phase: 'discover', vaultPath: '/vault', vaultId: 'vault-id',
        parentId: null, source: { type: 'youtube', id: 'a', url: 'https://example.com/a', title: '訂閱 a', publisher: null },
        createdAt: T0, startedAt: null, finishedAt: null, updatedAt: T0, progress: null, scope: { trigger: 'manual' },
        publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null, retry: null, wait: null,
        recovery: null, retryOf: null, dismissedAt: null, retriedBy: null,
      },
    };
    const active = stubRunner('youtube', [stubRecord('a', { enabled: true })], { onStartRun: async () => [fakeSubmission] });
    const paused = stubRunner('rss', [stubRecord('b', { enabled: false })]);
    const { scheduler } = createStubScheduler({ runners: [active.runner, paused.runner], enabled: false });

    expect(await scheduler.runNow()).toEqual([fakeSubmission]);
    expect(active.runs).toEqual([{ trigger: 'manual' }]);
    expect(paused.runs).toEqual([]);

    active.records[0] = { ...active.records[0]!, enabled: false };
    await expect(scheduler.runNow()).rejects.toMatchObject({ code: 'invalid_request', message: '沒有可檢查的訂閱。' });
  });

  it('plans enabled subscriptions missing nextCheckAt without dispatching them immediately', async () => {
    const records = [stubRecord('unplanned', { nextCheckAt: null })];
    const youtube = stubRunner('youtube', records, {
      onPlanChecks: async () => { records[0] = { ...records[0]!, nextCheckAt: '2026-10-15T05:05:00.000Z' }; },
    });
    const { scheduler } = createStubScheduler({ runners: [youtube.runner], now: new Date('2026-10-15T04:05:00.000Z') });

    await scheduler.checkNow();
    expect(youtube.plans).toEqual([{ overdue: false }]);
    expect(youtube.runs).toEqual([]);
  });

  it('records each pause reason transition once and stops listening after close', async () => {
    const pause = new CollectionPause();
    const { scheduler, events } = createStubScheduler({ pause });
    await scheduler.start();
    pause.set('sleep', true);
    pause.set('sleep', true);
    pause.set('sleep', false);
    pause.set('sleep', false);
    await scheduler.close();
    pause.set('sleep', true);

    expect(events.map(({ severity, eventType, pauseReason, message }) => ({ severity, eventType, pauseReason, message }))).toEqual([
      { severity: 'info', eventType: 'collection.paused', pauseReason: 'sleep', message: '系統進入睡眠，暫停收集。' },
      { severity: 'info', eventType: 'collection.resumed', pauseReason: 'sleep', message: '系統已喚醒，恢復收集。' },
    ]);
  });

  it('records schedule.failed with errorCode for CollectorError, generic message for unknown errors, logs both, and still dispatches remaining runners', async () => {
    const first = stubRunner('youtube', [stubRecord('a')], {
      onStartRun: async () => { throw new CollectorError('queue_full', '工作佇列已滿。'); },
    });
    const second = stubRunner('rss', [stubRecord('b')], {
      onStartRun: async () => { throw new Error('disk unreachable'); },
    });
    const third = stubRunner('web', [stubRecord('c')]);
    const { scheduler, log, events } = createStubScheduler({ runners: [first.runner, second.runner, third.runner], now: new Date(T0) });

    await scheduler.checkNow();

    expect(third.runs).toEqual([{ trigger: 'scheduled', subscriptionIds: ['c'] }]);
    const failed = events.filter((entry) => entry.eventType === 'schedule.failed');
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({ eventType: 'schedule.failed', severity: 'error', errorCode: 'queue_full', message: '定時檢查無法派工：工作佇列已滿。' });
    expect(failed[1]).toMatchObject({ eventType: 'schedule.failed', severity: 'error', message: '定時檢查無法派工。' });
    expect(failed[1]).not.toHaveProperty('errorCode');
    expect(log.records.filter((record) => record.level === 'error' && record.message === 'Scheduled subscription check failed')).toHaveLength(2);
  });
});

describe('schedule persistence failures and concurrent toggles (#500)', () => {
  it('keeps auto-collection disabled, skips due dispatch, and allows retrying after a failed enable save', async () => {
    const store = new MemoryScheduleStore({ enabled: false });
    const due = stubRunner('youtube', [stubRecord('a')]);
    const { scheduler, eventTypes } = createStubScheduler({ runners: [due.runner], store, now: new Date('2026-10-15T04:30:00.000Z') });
    await scheduler.start();

    const realSave = store.save.bind(store);
    const saveSpy = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full')).mockImplementation(realSave);

    await expect(scheduler.updateSchedule({ enabled: true })).rejects.toThrow('disk full');
    expect(await scheduler.isEnabled()).toBe(false);
    expect(await scheduler.getSchedule()).toMatchObject({ enabled: false });
    expect(await scheduler.getSchedule()).not.toHaveProperty('nextCheck');
    expect(await store.load()).toEqual({ enabled: false });
    expect(eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(0);

    await scheduler.checkNow();
    expect(due.runs).toEqual([]);

    expect(await scheduler.updateSchedule({ enabled: true })).toMatchObject({ enabled: true });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await scheduler.isEnabled()).toBe(true);
    expect(store.saves).toEqual([{ enabled: true }]);
    expect(eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(1);

    await scheduler.checkNow();
    expect(due.runs).toEqual([{ trigger: 'scheduled', subscriptionIds: ['a'] }]);
  });

  it('keeps auto-collection enabled after a failed disable save and allows retrying', async () => {
    const store = new MemoryScheduleStore({ enabled: true });
    const { scheduler, eventTypes } = createStubScheduler({ store });
    await scheduler.start();

    const realSave = store.save.bind(store);
    const saveSpy = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('permission denied')).mockImplementation(realSave);

    await expect(scheduler.updateSchedule({ enabled: false })).rejects.toThrow('permission denied');
    expect(await scheduler.isEnabled()).toBe(true);
    expect(eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(0);

    expect(await scheduler.updateSchedule({ enabled: false })).toMatchObject({ enabled: false });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await scheduler.isEnabled()).toBe(false);
    expect(eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(1);
  });

  it('serializes concurrent disable and enable toggles in order with JsonScheduleStore', async () => {
    const root = await resources.tempDir('xr-scheduler-concurrent-');
    const files = new VaultFileWriter(root, PRODUCT_SOURCES);
    const written: boolean[] = [];
    const realWriteJson = files.writeJson.bind(files);
    vi.spyOn(files, 'writeJson').mockImplementation(async (relativePath, value) => {
      if (relativePath === files.sources.schedule.file && isRecord(value) && typeof value.enabled === 'boolean') written.push(value.enabled);
      await realWriteJson(relativePath, value);
    });
    const store = new JsonScheduleStore(files);
    await store.save({ enabled: true });
    written.length = 0;

    const { scheduler, events } = createStubScheduler({ store });
    const [first, second] = await Promise.all([
      scheduler.updateSchedule({ enabled: false }),
      scheduler.updateSchedule({ enabled: true }),
    ]);

    expect([first.enabled, second.enabled]).toEqual([false, true]);
    expect(written).toEqual([false, true]);
    expect(events.filter((entry) => entry.eventType === 'schedule.updated').map((entry) => entry.message)).toEqual(['已關閉自動檢查。', '已開啟自動檢查。']);
    expect(await store.load()).toEqual({ enabled: true });
    expect(await scheduler.isEnabled()).toBe(true);
  });

  it('still persists a queued toggle after an earlier concurrent toggle fails to save', async () => {
    const store = new MemoryScheduleStore({ enabled: false });
    const { scheduler, eventTypes } = createStubScheduler({ store });
    await scheduler.start();

    const realSave = store.save.bind(store);
    const saveSpy = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('transient io error')).mockImplementation(realSave);

    const [first, second] = await Promise.allSettled([
      scheduler.updateSchedule({ enabled: true }),
      scheduler.updateSchedule({ enabled: true }),
    ]);

    expect(first.status).toBe('rejected');
    expect(second).toMatchObject({ status: 'fulfilled', value: { enabled: true } });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await scheduler.isEnabled()).toBe(true);
    expect(store.saves).toEqual([{ enabled: true }]);
    expect(eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(1);
  });

  it('does not overwrite a saved update when a slower initial load resolves afterward', async () => {
    const resolvers: Array<(value: StoredSchedule) => void> = [];
    resources.onDispose(() => { for (const resolve of resolvers.splice(0)) resolve({ enabled: true }); });
    const saved: StoredSchedule[] = [];
    const store: ScheduleStore = {
      load: () => new Promise((resolve) => { resolvers.push(resolve); }),
      save: async (value) => { saved.push({ enabled: value.enabled }); },
    };
    const { scheduler } = createStubScheduler({ store });

    const slowRead = scheduler.isEnabled();
    const toggle = scheduler.updateSchedule({ enabled: false });
    await eventually(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!({ enabled: true });
    expect((await toggle).enabled).toBe(false);
    resolvers[0]!({ enabled: true });
    expect(await slowRead).toBe(false);
    expect(saved).toEqual([{ enabled: false }]);
    expect(await scheduler.isEnabled()).toBe(false);
  });

  it('skips dispatch when automatic collection is disabled while listing due subscriptions', async () => {
    let releaseList: () => void = () => undefined;
    resources.onDispose(() => releaseList());
    let listEntered!: () => void;
    const listStarted = new Promise<void>((resolve) => { listEntered = resolve; });
    const records = [stubRecord('a')];
    let holdNextList = true;
    const due = stubRunner('youtube', records, {
      onList: async () => {
        if (holdNextList) {
          holdNextList = false;
          listEntered();
          await new Promise<void>((resolve) => { releaseList = resolve; });
        }
        return records;
      },
    });
    const { scheduler } = createStubScheduler({ runners: [due.runner], now: new Date(T0) });

    const check = scheduler.checkNow();
    await listStarted;
    await scheduler.updateSchedule({ enabled: false });
    releaseList();
    await check;

    expect(due.runs).toEqual([]);
  });

  it('waits for an in-flight schedule save to finish before close resolves', async () => {
    let releaseSave: () => void = () => undefined;
    resources.onDispose(() => releaseSave());
    let saveEntered!: () => void;
    const saveStarted = new Promise<void>((resolve) => { saveEntered = resolve; });
    const store: ScheduleStore = {
      load: async () => ({ enabled: true }),
      save: async () => { saveEntered(); await new Promise<void>((resolve) => { releaseSave = resolve; }); },
    };
    const { scheduler } = createStubScheduler({ store });
    await scheduler.start();

    const update = scheduler.updateSchedule({ enabled: false });
    await saveStarted;
    let closed = false;
    const closing = scheduler.close().then(() => { closed = true; });
    await flushMicrotasks();
    expect(closed).toBe(false);

    releaseSave();
    await update;
    await closing;
    expect(closed).toBe(true);
  });

  it('idle waits for a check already listing its subscriptions', async () => {
    let releaseList: () => void = () => undefined;
    resources.onDispose(() => releaseList());
    const listed = new Promise<void>((resolve) => { releaseList = resolve; });
    const due = stubRunner('youtube', [stubRecord('a')], {
      onList: async () => {
        await listed;
        return [stubRecord('a')];
      },
    });
    const { scheduler } = createStubScheduler({ runners: [due.runner], now: new Date(T0) });

    const check = scheduler.checkNow();
    let idled = false;
    const idling = scheduler.idle().then(() => { idled = true; });
    await flushMicrotasks();
    expect(idled).toBe(false);

    releaseList();
    await Promise.all([check, idling]);
    expect(due.runs).toHaveLength(1);
  });

  it('keeps auto-collection disabled without saving or emitting events when the first or second runner fails planChecks, then enables on retry', async () => {
    const store = new MemoryScheduleStore({ enabled: false });
    let failFirst = true;
    let failSecond = true;
    const planCalls: string[] = [];
    const makeRunner = (type: string, shouldFail: () => boolean) => stubRunner(type, [], {
      onPlanChecks: async ({ overdue }) => {
        planCalls.push(`${type}:${String(overdue)}`);
        if (shouldFail()) throw new Error(`${type} plan failed`);
      },
    }).runner;
    const { scheduler, eventTypes } = createStubScheduler({
      runners: [makeRunner('youtube', () => failFirst), makeRunner('rss', () => failSecond)],
      store,
    });

    await expect(scheduler.updateSchedule({ enabled: true })).rejects.toThrow('youtube plan failed');
    expect(planCalls).toEqual(['youtube:true']);
    expect(store.saves).toEqual([]);
    expect(await scheduler.isEnabled()).toBe(false);
    expect(eventTypes()).toEqual([]);

    failFirst = false;
    await expect(scheduler.updateSchedule({ enabled: true })).rejects.toThrow('rss plan failed');
    expect(planCalls).toEqual(['youtube:true', 'youtube:true', 'rss:true']);
    expect(store.saves).toEqual([]);
    expect(await scheduler.isEnabled()).toBe(false);
    expect(eventTypes()).toEqual([]);

    failSecond = false;
    expect(await scheduler.updateSchedule({ enabled: true })).toMatchObject({ enabled: true });
    expect(store.saves).toEqual([{ enabled: true }]);
    expect(await scheduler.isEnabled()).toBe(true);
    expect(eventTypes()).toEqual(['schedule.updated']);
  });
});

describe('scheduler wired to real SubscriptionService', () => {
  it('checks each subscription on its own interval, batches subscriptions due together, and preserves rhythm across late polls', async () => {
    const w = await realWorld();
    const quarter = await w.subscribeChannel('quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribeChannel('hourly', { intervalMinutes: 60 });
    const daily = await w.subscribeChannel('daily', { intervalMinutes: 1440 });
    await w.start();
    w.runs.mockClear();

    w.advance(15 * MINUTE + 7_000);
    await w.poll();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter] }]]);
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T04:30:00.000Z' });

    w.runs.mockClear();
    w.advance(45 * MINUTE);
    await w.poll();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly), w.scheduledChecks(daily)]).toEqual([2, 1, 0]);
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T05:15:00.000Z' });
    expect(await w.channel(hourly)).toMatchObject({ nextCheckAt: '2026-10-15T06:00:00.000Z' });
    expect(await w.channel(daily)).toMatchObject({ nextCheckAt: '2026-10-16T04:00:00.000Z' });
  });

  it('joins a check still running and starts a fresh one once a previous check has finished', async () => {
    const w = await realWorld();
    const id = await w.subscribeChannel('slow', { intervalMinutes: 15 });
    await w.start();
    w.source.holdCaptures = true;
    const [video] = w.source.publish(id, 'n', w.clock.now, [0.001], 5);

    w.advance(15 * MINUTE);
    await w.scheduler.checkNow();
    await w.source.holds.reach([video!]);
    w.advance(15 * MINUTE);
    await w.scheduler.checkNow();
    expect(w.scheduledChecks(id)).toBe(1);
    expect(await w.channel(id)).toMatchObject({ nextCheckAt: '2026-10-15T04:45:00.000Z' });

    w.source.holdCaptures = false;
    w.source.release(video!);
    await w.idle();

    w.advance(15 * MINUTE);
    await w.poll();
    expect(w.scheduledChecks(id)).toBe(2);
    expect(await w.channel(id)).toMatchObject({ nextCheckAt: '2026-10-15T05:00:00.000Z' });
  });

  it('skips paused subscriptions and disabled auto-collection, keeping future checks and rescheduling overdue ones on re-enable', async () => {
    const w = await realWorld();
    const quarter = await w.subscribeChannel('quarter', { intervalMinutes: 15 });
    const daily = await w.subscribeChannel('daily', { intervalMinutes: 1440 });
    const paused = await w.subscribeChannel('paused', { intervalMinutes: 15 });
    await w.channels.setEnabled(paused, false);
    expect(await w.channel(paused)).toMatchObject({ nextCheckAt: null });
    await w.start();

    w.advance(15 * MINUTE);
    await w.poll();
    expect([w.scheduledChecks(quarter), w.scheduledChecks(daily), w.scheduledChecks(paused)]).toEqual([1, 0, 0]);

    const disabled = await w.scheduler.updateSchedule({ enabled: false });
    expect(disabled).toMatchObject({ enabled: false });
    expect(disabled).not.toHaveProperty('nextCheck');
    w.advance(60 * MINUTE);
    await w.poll();
    expect(w.scheduledChecks(quarter)).toBe(1);

    await w.scheduler.updateSchedule({ enabled: true });
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T05:30:00.000Z' });
    expect(await w.channel(daily)).toMatchObject({ nextCheckAt: '2026-10-16T04:00:00.000Z' });
    expect(await w.channel(paused)).toMatchObject({ nextCheckAt: null });
    await w.poll();
    expect([w.scheduledChecks(quarter), w.scheduledChecks(daily), w.scheduledChecks(paused)]).toEqual([1, 0, 0]);
    expect(w.scheduleStore.saves).toEqual([{ enabled: false }, { enabled: true }]);
    expect(w.eventTypes().filter((event) => event === 'schedule.updated')).toHaveLength(2);
    await expect(w.scheduler.updateSchedule({ enabled: 'yes' } as never)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('dispatches nothing during system sleep and checks each due subscription once on wake (#97)', async () => {
    const pause = new CollectionPause();
    const w = await realWorld({ enabled: true }, pause);
    const quarter = await w.subscribeChannel('sleep-quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribeChannel('sleep-hourly', { intervalMinutes: 60 });
    await w.start();
    w.runs.mockClear();

    pause.set('sleep', true);
    for (let step = 0; step < 4; step += 1) {
      w.advance(15 * MINUTE + 7_000);
      await w.poll();
    }
    expect(w.runs).not.toHaveBeenCalled();
    expect(w.eventTypes()).toEqual(['collection.paused']);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly)]).toEqual([0, 0]);

    pause.set('sleep', false);
    await eventually(() => expect(w.eventTypes()).toContain('schedule.dispatched'));
    await w.idle();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly)]).toEqual([1, 1]);
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T05:15:00.000Z' });
    await w.poll();
    expect(w.eventTypes()).toEqual(['collection.paused', 'collection.resumed', 'schedule.dispatched']);
    expect(w.events.find((event) => event.eventType === 'schedule.dispatched')).toMatchObject({ severity: 'debug' });
  });

  it('pauses on a check that finds no network, dispatches nothing while offline, then checks each due subscription once on reconnect (#128)', async () => {
    const pause = new CollectionPause();
    const network = { online: true };
    const connectivity = resources.track(new Connectivity({ pause, probe: async () => network.online }));
    const w = await realWorld({ enabled: true }, pause, connectivity);
    const quarter = await w.subscribeChannel('net-quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribeChannel('net-hourly', { intervalMinutes: 60 });
    await w.start();
    w.runs.mockClear();
    w.events.splice(0);

    network.online = false;
    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。');
    w.advance(15 * MINUTE);
    await w.scheduler.checkNow();
    await eventually(() => expect(pause.has('offline')).toBe(true));
    const [stalled] = w.jobs.list({ limit: 100 }).jobs.filter((job) => job.scope?.trigger === 'scheduled');
    await eventually(() => expect(w.jobs.get(stalled!.id).state).toBe('queued'));
    expect(w.jobs.get(stalled!.id).retry).toBeNull();
    expect(w.runs).toHaveBeenCalledTimes(1);

    w.runs.mockClear();
    for (let step = 0; step < 4; step += 1) {
      w.advance(15 * MINUTE);
      await w.scheduler.checkNow();
    }
    expect(w.runs).not.toHaveBeenCalled();
    expect(w.eventTypes()).toEqual(['schedule.dispatched', 'collection.paused']);
    const offlineEvents = (await w.records.views.query({ jobId: stalled!.id, limit: 50 }, { vaultPath: w.root })).events.map((event) => event.eventType);
    expect(offlineEvents).not.toContain('job.failed');
    expect(offlineEvents).not.toContain('job.retry_scheduled');

    network.online = true;
    w.source.discoveryFailure = null;
    expect(await connectivity.check()).toBe('online');
    await eventually(() => expect(w.eventTypes()).toEqual(['schedule.dispatched', 'collection.paused', 'collection.resumed', 'schedule.dispatched']));
    await w.idle();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect(w.jobs.get(stalled!.id)).toMatchObject({ state: 'completed' });
    expect(w.scheduledChecks(hourly)).toBe(1);
    const completedEvents = (await w.records.views.query({ jobId: stalled!.id, limit: 50 }, { vaultPath: w.root })).events.map((event) => event.eventType);
    expect(completedEvents).toContain('job.completed');
    expect(completedEvents).not.toContain('job.failed');
    expect(completedEvents).not.toContain('job.retry_scheduled');
  });
});
