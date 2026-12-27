// Broken, subscriptions are checked late, twice, or while paused, offline or asleep.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionJobCoordinator } from '../../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../../src/domain/subscriptions/subscription-service.js';
import { CollectionScheduler, type ScheduledRunner, type ScheduleStore, type StoredSchedule } from '../../../../src/domain/subscriptions/scheduling/scheduler.js';
import { JsonScheduleStore } from '../../../../src/domain/subscriptions/storage/schedule-store.js';
import { JsonSubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { JobManager } from '../../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../../support/job-manager.js';
import { CollectionPause } from '../../../../src/shared/jobs/collection-pause.js';
import { Connectivity } from '../../../../src/domain/jobs/connectivity.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { isRecord } from '../../../../src/shared/lib/records.js';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import { memoryJobRecords } from '../../../support/job-records.js';
import { MemoryDocuments, SyntheticYouTube } from '../../../support/synthetic-youtube.js';
import type { CollectionPolicy } from '../../../../src/domain/sources/youtube/settings.js';
import type { SubscriptionSettings } from '../../../../src/shared/subscriptions/subscription-types.js';
import { youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { eventually, flushMicrotasks } from '../../../support/wait.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { eventSpec } from '../../../../src/shared/activity/event-catalog.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { recordingLog } from '../../../support/log.js';

const MINUTE = 60_000;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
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

async function world(schedule: StoredSchedule = { enabled: true }, pause?: CollectionPause, connectivity?: Connectivity) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-scheduler-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const source = new SyntheticYouTube();
  const documents = new MemoryDocuments(now);
  const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
  const documentService = new DocumentService(documents, undefined, { log: recordingLog() });
  const plugin = youtubePlugin(source);
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: root, vaultId: 'vault-id', store: memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now }).jobs, plugins: [plugin], documents: documentService, now,
    limits: { discovery: 2, capture: 4 }, retry: { maxAttempts: 1 }, ...(pause ? { pause } : {}), ...(connectivity ? { connectivity } : {}),
  });
  const scheduleStore = new MemoryScheduleStore(schedule);
  const events: string[] = [];
  const eventRecords: Array<{ eventType: string; severity: string }> = [];
  let scheduler!: CollectionScheduler;
  const vaultEvents: string[] = [];
  const recordEvent = (entry: { eventType: string }) => { vaultEvents.push(entry.eventType); };
  const coordinator = new SubscriptionJobCoordinator({
    type: 'youtube',
    sources: PRODUCT_SOURCES,
    store: channelStore,
    jobs,
    log: recordingLog(),
    recordEvent,
    resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
    listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
    isKnownDocument: (key) => documentService.isKnown({ sourceType: 'youtube', sourceId: key }),
    now,
  });
  coordinator.attach();
  const channels = new SubscriptionService('youtube', channelStore, coordinator, {
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    recordEvent,
    autoCollection: () => scheduler.isEnabled(), resolveTarget: (url) => source.resolveChannel(url), documents: documentService, deleteDocument: (id) => documentService.delete(id), now,
  });
  scheduler = new CollectionScheduler([channels], scheduleStore, {
    log: recordingLog(),
    now, pollIntervalMs: 24 * 60 * MINUTE, recordEvent: (entry) => { events.push(entry.eventType); eventRecords.push({ ...entry, severity: entry.severity ?? eventSpec(entry.eventType)!.severity }); }, ...(pause ? { pause } : {}),
  });
  const runs = vi.spyOn(channels, 'startRun');
  return {
    root, clock, source, jobs, channels, channelStore, scheduler, scheduleStore, events, eventRecords, runs,
    vaultEvents: () => vaultEvents,
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
    async start() {
      await scheduler.start();
      await scheduler.idle();
    },
    async idle() {
      await scheduler.idle();
      await eventually(() => expect(jobs.isBusy()).toBe(false));
      (await jobs.hold())();
    },
    async subscribe(name: string, settings: Partial<CollectionPolicy & SubscriptionSettings>): Promise<string> {
      const id = source.addChannel(name);
      source.publish(id, name.slice(0, 1), clock.now, [1]);
      const added = await jobs.whenSettled((await channels.add(`@${name}`, settings)).job.id);
      await jobs.whenSettled(createdSubscription(added).followUpJobId);
      return id;
    },
    scheduledChecks(id: string): number {
      return jobs.list({ limit: 100 }).jobs.filter((job) => job.kind === 'youtube.channel' && job.source.id === id && job.scope?.trigger === 'scheduled').length;
    },
    async channel(id: string) { return (await channelStore.list()).find((channel) => channel.id === id)!; },
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function poll(w: World): Promise<void> {
  await w.scheduler.checkNow();
  await w.idle();
}

describe('per-subscription scheduling (A2)', () => {
  it('checks each subscription on its own interval', async () => {
    const w = await world();
    const quarter = await w.subscribe('quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribe('hourly', { intervalMinutes: 60 });
    const daily = await w.subscribe('daily', { intervalMinutes: 1440 });
    await w.start();
    for (let step = 0; step < 8; step += 1) {
      w.advance(15 * MINUTE);
      await poll(w);
    }
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly), w.scheduledChecks(daily)]).toEqual([8, 2, 0]);
    expect(await w.channel(daily)).toMatchObject({ nextCheckAt: '2026-10-16T04:00:00.000Z' });
    await w.scheduler.close();
  });

  it('submits the subscriptions due in one poll together, one job each', async () => {
    const w = await world();
    const quarter = await w.subscribe('together-a', { intervalMinutes: 15 });
    const hourly = await w.subscribe('together-b', { intervalMinutes: 60 });
    await w.start();
    w.runs.mockClear();
    w.advance(60 * MINUTE);
    await poll(w);
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly)]).toEqual([1, 1]);
    expect(await w.channel(quarter)).toMatchObject({ lastDispatchedAt: '2026-10-15T05:00:00.000Z', nextCheckAt: '2026-10-15T05:15:00.000Z' });
    expect(await w.channel(hourly)).toMatchObject({ lastDispatchedAt: '2026-10-15T05:00:00.000Z', nextCheckAt: '2026-10-15T06:00:00.000Z' });
    await w.scheduler.close();
  });

  it('joins a job still running and moves the next check without a second job', async () => {
    const w = await world();
    const id = await w.subscribe('slow', { intervalMinutes: 15 });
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
    await w.scheduler.close();
  });

  it('starts a new check when the one before it started listing before the subscription came due', async () => {
    const w = await world();
    const id = await w.subscribe('long', { intervalMinutes: 15 });
    await w.start();
    w.source.holdCaptures = true;
    const [video] = w.source.publish(id, 'l', w.clock.now, [0.001], 5);
    w.advance(15 * MINUTE);
    await w.scheduler.checkNow();
    await w.source.holds.reach([video!]);
    w.advance(15 * MINUTE);
    w.source.holdCaptures = false;
    w.source.release(video!);
    await w.idle();
    await poll(w);
    expect(w.scheduledChecks(id)).toBe(2);
    expect(await w.channel(id)).toMatchObject({ nextCheckAt: '2026-10-15T04:45:00.000Z' });
    await w.scheduler.close();
  });

  it('never checks a paused subscription, and checks nothing while automatic collection is off', async () => {
    const w = await world();
    const active = await w.subscribe('active', { intervalMinutes: 15 });
    const paused = await w.subscribe('paused', { intervalMinutes: 15 });
    await w.channels.setEnabled(paused, false);
    expect(await w.channel(paused)).toMatchObject({ nextCheckAt: null });
    await w.start();
    w.advance(15 * MINUTE);
    await poll(w);
    expect([w.scheduledChecks(active), w.scheduledChecks(paused)]).toEqual([1, 0]);

    const disabled = await w.scheduler.updateSchedule({ enabled: false });
    expect(disabled).toMatchObject({ enabled: false });
    expect(disabled).not.toHaveProperty('status');
    expect(disabled).not.toHaveProperty('nextCheck');
    w.advance(120 * MINUTE);
    await poll(w);
    expect(w.scheduledChecks(active)).toBe(1);

    await w.scheduler.updateSchedule({ enabled: true });
    expect(await w.channel(active)).toMatchObject({ nextCheckAt: '2026-10-15T06:30:00.000Z' });
    expect(await w.channel(paused)).toMatchObject({ nextCheckAt: null });
    await poll(w);
    expect(w.scheduledChecks(active)).toBe(1);
    expect(w.scheduleStore.saves).toEqual([{ enabled: false }, { enabled: true }]);
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(2);
    await expect(w.scheduler.updateSchedule({ enabled: 'yes' } as never)).rejects.toMatchObject({ code: 'invalid_request' });
    await w.scheduler.close();
  });

  it('keeps the next checks still ahead when automatic collection is turned back on, and counts the overdue ones from then', async () => {
    const w = await world();
    const quarter = await w.subscribe('quarter', { intervalMinutes: 15 });
    const daily = await w.subscribe('daily', { intervalMinutes: 1440 });
    const paused = await w.subscribe('paused', { intervalMinutes: 15 });
    await w.channels.setEnabled(paused, false);
    await w.start();
    w.advance(15 * MINUTE);
    await poll(w);
    expect(await w.channel(daily)).toMatchObject({ nextCheckAt: '2026-10-16T04:00:00.000Z' });

    await w.scheduler.updateSchedule({ enabled: false });
    w.advance(60 * MINUTE);
    await w.scheduler.updateSchedule({ enabled: true });
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T05:30:00.000Z' });
    expect(await w.channel(daily)).toMatchObject({ nextCheckAt: '2026-10-16T04:00:00.000Z' });
    expect(await w.channel(paused)).toMatchObject({ nextCheckAt: null });
    await poll(w);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(daily), w.scheduledChecks(paused)]).toEqual([1, 0, 0]);
    await w.scheduler.close();
  });

  it('writes the next check a new interval gives, keeps it for other settings, and starts nothing', async () => {
    const w = await world();
    const id = await w.subscribe('interval', { intervalMinutes: 180 });
    w.advance(40 * MINUTE);
    expect(await w.channels.updateSettings(id, { intervalMinutes: 60 })).toMatchObject({ nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(await w.channels.updateSettings(id, { backfillDays: 60 })).toMatchObject({ nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(w.jobs.list({ limit: 100 }).jobs).toHaveLength(2);
    await expect(w.channels.updateSettings(id, { backfillMaxItems: 101 })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(w.vaultEvents().filter((event) => event === 'subscription.settings_updated')).toHaveLength(2);
  });

  it('keeps each subscription on its own rhythm however late the poll that dispatches it', async () => {
    const w = await world();
    const id = await w.subscribe('rhythm', { intervalMinutes: 15 });
    await w.start();
    for (const next of ['04:30', '04:45', '05:00']) {
      w.advance(15 * MINUTE + 7_000);
      await poll(w);
      expect(await w.channel(id)).toMatchObject({ nextCheckAt: `2026-10-15T${next}:00.000Z` });
    }
    expect(w.scheduledChecks(id)).toBe(3);
    w.advance(100 * MINUTE);
    await poll(w);
    expect(await w.channel(id)).toMatchObject({ nextCheckAt: '2026-10-15T06:30:00.000Z' });
    await poll(w);
    expect(w.scheduledChecks(id)).toBe(4);
    await w.scheduler.close();
  });

  it('moves the next check of every subscription a manual check reaches', async () => {
    const w = await world({ enabled: false });
    const id = await w.subscribe('manual', { intervalMinutes: 30 });
    w.advance(10 * MINUTE);
    const submissions = await w.scheduler.runNow();
    expect(submissions).toHaveLength(1);
    await w.idle();
    expect(await w.channel(id)).toMatchObject({ lastDispatchedAt: '2026-10-15T04:10:00.000Z', nextCheckAt: '2026-10-15T04:40:00.000Z' });
  });

  it('refuses a manual check when no subscription of any type is enabled', async () => {
    const w = await world({ enabled: false });
    const id = await w.subscribe('paused', { intervalMinutes: 30 });
    await w.channelStore.update(id, { enabled: false });
    await expect(w.scheduler.runNow()).rejects.toMatchObject({ code: 'invalid_request', message: '沒有可檢查的訂閱。' });
  });

  it('plans subscriptions without a next check one interval from the first poll', async () => {
    const w = await world();
    const id = await w.subscribe('unplanned', { intervalMinutes: 60 });
    await w.channelStore.update(id, { nextCheckAt: null });
    w.advance(5 * MINUTE);
    await w.start();
    await w.scheduler.checkNow();
    expect(await w.channel(id)).toMatchObject({ nextCheckAt: '2026-10-15T05:05:00.000Z' });
    expect(w.scheduledChecks(id)).toBe(0);
    await w.scheduler.close();
  });

  it('reports the newest check and the subscription due first by name', async () => {
    const w = await world();
    const first = await w.subscribe('first', { intervalMinutes: 60 });
    w.advance(5 * MINUTE);
    const second = await w.subscribe('second', { intervalMinutes: 15 });
    expect(await w.scheduler.getSchedule()).toEqual({
      enabled: true,
      lastCheck: { type: 'youtube', subscriptionId: second, title: '合成頻道 second', at: '2026-10-15T04:05:00.000Z' },
      nextCheck: { type: 'youtube', subscriptionId: second, title: '合成頻道 second', at: '2026-10-15T04:20:00.000Z' },
    });
    await w.channels.setEnabled(second, false);
    const afterPause = await w.scheduler.getSchedule();
    expect(afterPause).toEqual({
      enabled: true,
      lastCheck: { type: 'youtube', subscriptionId: second, title: '合成頻道 second', at: '2026-10-15T04:05:00.000Z' },
      nextCheck: { type: 'youtube', subscriptionId: first, title: '合成頻道 first', at: '2026-10-15T05:00:00.000Z' },
    });
    await w.scheduler.updateSchedule({ enabled: false });
    expect(await w.scheduler.getSchedule()).toEqual({
      enabled: false,
      lastCheck: { type: 'youtube', subscriptionId: second, title: '合成頻道 second', at: '2026-10-15T04:05:00.000Z' },
    });
  });
});

describe('system sleep (#97)', () => {
  it('dispatches nothing from suspend to resume, then checks each due subscription once', async () => {
    const pause = new CollectionPause();
    const w = await world({ enabled: true }, pause);
    const quarter = await w.subscribe('sleep-quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribe('sleep-hourly', { intervalMinutes: 60 });
    await w.start();
    w.runs.mockClear();
    pause.set('sleep', true);
    for (let step = 0; step < 4; step += 1) {
      w.advance(15 * MINUTE + 7_000);
      await poll(w);
    }
    expect(w.runs).not.toHaveBeenCalled();
    expect(w.events).toEqual(['collection.paused']);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly)]).toEqual([0, 0]);

    pause.set('sleep', false);
    await eventually(() => expect(w.events).toContain('schedule.dispatched'));
    await w.idle();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect([w.scheduledChecks(quarter), w.scheduledChecks(hourly)]).toEqual([1, 1]);
    expect(await w.channel(quarter)).toMatchObject({ nextCheckAt: '2026-10-15T05:15:00.000Z' });
    await poll(w);
    expect(w.events).toEqual(['collection.paused', 'collection.resumed', 'schedule.dispatched']);
    expect(w.eventRecords.find((event) => event.eventType === 'schedule.dispatched')).toMatchObject({ severity: 'debug' });
    await w.scheduler.close();
  });

  it('records each pause reason that comes into force or lifts, and nothing when it is already so', async () => {
    const pause = new CollectionPause();
    const entries: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = [];
    const w = await world({ enabled: true }, pause);
    const scheduler = new CollectionScheduler([w.channels], w.scheduleStore, {
      log: recordingLog(),
      now: () => w.clock.now, pollIntervalMs: 24 * 60 * MINUTE, pause, recordEvent: (entry) => entries.push(entry),
    });
    await scheduler.start();
    pause.set('sleep', true);
    pause.set('sleep', true);
    pause.set('sleep', false);
    pause.set('sleep', false);
    await scheduler.close();
    pause.set('sleep', true);
    expect(entries.map(({ severity, eventType, pauseReason, message }) => ({ severity, eventType, pauseReason, message }))).toEqual([
      { severity: 'info', eventType: 'collection.paused', pauseReason: 'sleep', message: '系統進入睡眠，暫停收集。' },
      { severity: 'info', eventType: 'collection.resumed', pauseReason: 'sleep', message: '系統已喚醒，恢復收集。' },
    ]);
  });

  it('keeps checking on schedule when the system never suspends', async () => {
    const w = await world({ enabled: true }, new CollectionPause());
    const id = await w.subscribe('awake', { intervalMinutes: 15 });
    await w.start();
    for (let step = 0; step < 3; step += 1) {
      w.advance(15 * MINUTE);
      await poll(w);
    }
    expect(w.scheduledChecks(id)).toBe(3);
    await w.scheduler.close();
  });
});

describe('lost network (#128)', () => {
  async function offlineWithStalledCheck() {
    const pause = new CollectionPause();
    const network = { online: true };
    const connectivity = new Connectivity({ pause, probe: async () => network.online });
    const w = await world({ enabled: true }, pause, connectivity);
    const quarter = await w.subscribe('net-quarter', { intervalMinutes: 15 });
    const hourly = await w.subscribe('net-hourly', { intervalMinutes: 60 });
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
    const reconnect = async () => {
      network.online = true;
      w.source.discoveryFailure = null;
      expect(await connectivity.check()).toBe('online');
    };
    return { w, connectivity, quarter, hourly, stalled: stalled!.id, reconnect };
  }

  it('pauses on a check that finds no network, dispatches nothing while offline, then checks each due subscription once', async () => {
    const { w, connectivity, quarter, hourly, stalled, reconnect } = await offlineWithStalledCheck();

    expect(w.events).toEqual(['schedule.dispatched', 'collection.paused']);
    expect(w.vaultEvents()).not.toContain('job.failed');
    expect(w.vaultEvents()).not.toContain('job.retry_scheduled');

    await reconnect();
    await eventually(() => expect(w.events).toEqual(['schedule.dispatched', 'collection.paused', 'collection.resumed', 'schedule.dispatched']));
    await w.idle();
    expect(w.runs.mock.calls).toEqual([[{ trigger: 'scheduled', subscriptionIds: [quarter, hourly] }]]);
    expect(w.jobs.get(stalled)).toMatchObject({ state: 'completed' });
    expect(w.scheduledChecks(hourly)).toBe(1);
    connectivity.close();
    await w.scheduler.close();
  });
});

describe('concurrent changes of one subscription (A5)', () => {
  it('keeps every concurrent settings change and computes the next check from the newest interval', async () => {
    const w = await world();
    const id = await w.subscribe('busy', { intervalMinutes: 30 });
    const other = await w.subscribe('apply-target', {});
    w.advance(10 * MINUTE);
    await Promise.all([
      w.channels.updateSettings(id, { intervalMinutes: 180 }),
      w.channels.updateSettings(id, { backfillDays: 60 }),
      w.channels.updateSettings(id, { backfillMaxItems: 50 }),
      w.channels.applySettingsToAll(id),
    ]);
    const settings = { intervalMinutes: 180, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'published' };
    expect(await w.channel(id)).toMatchObject({ settings });
    expect(await w.channel(other)).toMatchObject({ settings });

    w.advance(10 * MINUTE);
    await Promise.all([w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] }), w.channels.updateSettings(id, { intervalMinutes: 1440 })]);
    expect(await w.channel(id)).toMatchObject({
      settings: { ...settings, intervalMinutes: 1440 }, lastDispatchedAt: '2026-10-15T04:20:00.000Z', nextCheckAt: '2026-10-16T04:20:00.000Z',
    });
    await w.idle();
  });
});

describe('apply settings to the same type (A5)', () => {
  it('gives every other subscription the settings, keeps paused ones paused and starts nothing', async () => {
    const w = await world();
    const source = await w.subscribe('source', { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' });
    const other = await w.subscribe('other', {});
    const paused = await w.subscribe('resting', {});
    await w.channels.setEnabled(paused, false);
    const jobsBefore = w.jobs.list({ limit: 100 }).jobs.length;
    w.advance(10 * MINUTE);

    expect(await w.channels.applySettingsToAll(source)).toEqual({ updated: 2, paused: 1 });
    const settings = { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' };
    expect(await w.channel(other)).toMatchObject({ settings, enabled: true, nextCheckAt: '2026-10-15T05:00:00.000Z' });
    expect(await w.channel(paused)).toMatchObject({ settings, enabled: false, nextCheckAt: null });
    expect(w.jobs.list({ limit: 100 }).jobs).toHaveLength(jobsBefore);
    expect(w.vaultEvents()).toContain('subscription.settings_applied');
    await expect(w.channels.applySettingsToAll('UCmissing')).rejects.toMatchObject({ code: 'subscription_not_found' });
  });
});

describe('schedule persistence failures and concurrent toggles (#500)', () => {
  it('keeps auto-collection disabled, skips due dispatch, and allows retrying after a failed enable save', async () => {
    const w = await world({ enabled: false });
    const id = await w.subscribe('retry-enable', { intervalMinutes: 15 });
    await w.start();
    w.advance(30 * MINUTE);

    const realSave = w.scheduleStore.save.bind(w.scheduleStore);
    const saveSpy = vi.spyOn(w.scheduleStore, 'save')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementation(realSave);

    await expect(w.scheduler.updateSchedule({ enabled: true })).rejects.toThrow('disk full');
    expect(await w.scheduler.isEnabled()).toBe(false);
    expect(await w.scheduler.getSchedule()).toMatchObject({ enabled: false });
    expect(await w.scheduler.getSchedule()).not.toHaveProperty('nextCheck');
    expect(await w.scheduleStore.load()).toEqual({ enabled: false });
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(0);

    await poll(w);
    expect(w.scheduledChecks(id)).toBe(0);

    const enabled = await w.scheduler.updateSchedule({ enabled: true });
    expect(enabled).toMatchObject({ enabled: true });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await w.scheduler.isEnabled()).toBe(true);
    expect(await w.scheduleStore.load()).toEqual({ enabled: true });
    expect(w.scheduleStore.saves).toEqual([{ enabled: true }]);
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(1);

    w.advance(15 * MINUTE);
    await poll(w);
    expect(w.scheduledChecks(id)).toBe(1);
    await w.scheduler.close();
  });

  it('keeps auto-collection enabled after a failed disable save and allows retrying', async () => {
    const w = await world({ enabled: true });
    await w.start();

    const realSave = w.scheduleStore.save.bind(w.scheduleStore);
    const saveSpy = vi.spyOn(w.scheduleStore, 'save')
      .mockRejectedValueOnce(new Error('permission denied'))
      .mockImplementation(realSave);

    await expect(w.scheduler.updateSchedule({ enabled: false })).rejects.toThrow('permission denied');
    expect(await w.scheduler.isEnabled()).toBe(true);
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(0);

    const disabled = await w.scheduler.updateSchedule({ enabled: false });
    expect(disabled).toMatchObject({ enabled: false });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await w.scheduler.isEnabled()).toBe(false);
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(1);
    await w.scheduler.close();
  });

  it('serializes concurrent disable and enable toggles in order with JsonScheduleStore', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-scheduler-concurrent-'));
    roots.push(root);
    const files = new VaultFileWriter(root, PRODUCT_SOURCES);
    const written: boolean[] = [];
    const realWriteJson = files.writeJson.bind(files);
    vi.spyOn(files, 'writeJson').mockImplementation(async (relativePath, value) => {
      if (relativePath === files.sources.schedule.file && isRecord(value) && typeof value.enabled === 'boolean') {
        written.push(value.enabled);
      }
      await realWriteJson(relativePath, value);
    });
    const store = new JsonScheduleStore(files);
    await store.save({ enabled: true });
    written.length = 0;

    const messages: string[] = [];
    const scheduler = new CollectionScheduler([], store, {
      log: recordingLog(),
      pollIntervalMs: 24 * 60 * MINUTE,
      recordEvent: (entry) => {
        if (entry.eventType === 'schedule.updated') messages.push(entry.message);
      },
    });

    const [first, second] = await Promise.all([
      scheduler.updateSchedule({ enabled: false }),
      scheduler.updateSchedule({ enabled: true }),
    ]);

    expect([first.enabled, second.enabled]).toEqual([false, true]);
    expect(written).toEqual([false, true]);
    expect(messages).toEqual(['已關閉自動檢查。', '已開啟自動檢查。']);
    expect(await store.load()).toEqual({ enabled: true });
    expect(await scheduler.isEnabled()).toBe(true);
    await scheduler.close();
  });

  it('still persists a queued toggle after an earlier concurrent toggle fails to save', async () => {
    const w = await world({ enabled: false });
    await w.start();

    const realSave = w.scheduleStore.save.bind(w.scheduleStore);
    const saveSpy = vi.spyOn(w.scheduleStore, 'save')
      .mockRejectedValueOnce(new Error('transient io error'))
      .mockImplementation(realSave);

    const [first, second] = await Promise.allSettled([
      w.scheduler.updateSchedule({ enabled: true }),
      w.scheduler.updateSchedule({ enabled: true }),
    ]);

    expect(first.status).toBe('rejected');
    expect(second).toMatchObject({ status: 'fulfilled', value: { enabled: true } });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(await w.scheduler.isEnabled()).toBe(true);
    expect(w.scheduleStore.saves).toEqual([{ enabled: true }]);
    expect(w.events.filter((event) => event === 'schedule.updated')).toHaveLength(1);
    await w.scheduler.close();
  });

  it('does not overwrite a saved update when a slower initial load resolves afterward', async () => {
    const resolvers: Array<(value: StoredSchedule) => void> = [];
    const saved: StoredSchedule[] = [];
    const store: ScheduleStore = {
      load() {
        return new Promise((resolve) => { resolvers.push(resolve); });
      },
      async save(value) {
        saved.push({ enabled: value.enabled });
      },
    };
    const scheduler = new CollectionScheduler([], store, { log: recordingLog(), pollIntervalMs: 24 * 60 * MINUTE });

    const slowRead = scheduler.isEnabled();
    const toggle = scheduler.updateSchedule({ enabled: false });
    await eventually(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!({ enabled: true });
    expect((await toggle).enabled).toBe(false);
    resolvers[0]!({ enabled: true });
    expect(await slowRead).toBe(false);
    expect(saved).toEqual([{ enabled: false }]);
    expect(await scheduler.isEnabled()).toBe(false);
    await scheduler.close();
  });

  it('skips dispatch when automatic collection is disabled while listing due subscriptions', async () => {
    const w = await world({ enabled: true });
    const id = await w.subscribe('mid-check-disable', { intervalMinutes: 15 });
    await w.start();
    w.advance(15 * MINUTE);

    let releaseList!: () => void;
    let listEntered!: () => void;
    const listStarted = new Promise<void>((resolve) => { listEntered = resolve; });
    const realList = w.channels.list.bind(w.channels);
    vi.spyOn(w.channels, 'list').mockImplementationOnce(async () => {
      listEntered();
      await new Promise<void>((resolve) => { releaseList = resolve; });
      return realList();
    });
    w.runs.mockClear();

    const check = w.scheduler.checkNow();
    await listStarted;
    await w.scheduler.updateSchedule({ enabled: false });
    releaseList();
    await check;

    expect(w.runs).not.toHaveBeenCalled();
    expect(w.scheduledChecks(id)).toBe(0);
    await w.scheduler.close();
  });

  it('waits for an in-flight schedule save to finish before close resolves', async () => {
    let releaseSave!: () => void;
    let saveEntered!: () => void;
    const saveStarted = new Promise<void>((resolve) => { saveEntered = resolve; });
    const store: ScheduleStore = {
      async load() { return { enabled: true }; },
      async save() {
        saveEntered();
        await new Promise<void>((resolve) => { releaseSave = resolve; });
      },
    };
    const scheduler = new CollectionScheduler([], store, { log: recordingLog(), pollIntervalMs: 24 * 60 * MINUTE });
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

  it('keeps auto-collection disabled without saving or emitting events when the first or second runner fails planChecks, then enables on retry', async () => {
    const store = new MemoryScheduleStore({ enabled: false });
    const events: string[] = [];
    let failFirst = true;
    let failSecond = true;
    const planCalls: string[] = [];
    const makeRunner = (type: string, shouldFail: () => boolean): ScheduledRunner => ({
      type,
      list: async () => [],
      startRun: async () => [],
      planChecks: async ({ overdue }) => {
        planCalls.push(`${type}:${String(overdue)}`);
        if (shouldFail()) throw new Error(`${type} plan failed`);
      },
    });
    const scheduler = new CollectionScheduler(
      [makeRunner('youtube', () => failFirst), makeRunner('rss', () => failSecond)],
      store,
      {
        log: recordingLog(),
        pollIntervalMs: 24 * 60 * MINUTE,
        recordEvent: (entry) => events.push(entry.eventType),
      },
    );

    await expect(scheduler.updateSchedule({ enabled: true })).rejects.toThrow('youtube plan failed');
    expect(planCalls).toEqual(['youtube:true']);
    expect(store.saves).toEqual([]);
    expect(await store.load()).toEqual({ enabled: false });
    expect(await scheduler.isEnabled()).toBe(false);
    expect(events).toEqual([]);

    failFirst = false;
    await expect(scheduler.updateSchedule({ enabled: true })).rejects.toThrow('rss plan failed');
    expect(planCalls).toEqual(['youtube:true', 'youtube:true', 'rss:true']);
    expect(store.saves).toEqual([]);
    expect(await store.load()).toEqual({ enabled: false });
    expect(await scheduler.isEnabled()).toBe(false);
    expect(events).toEqual([]);

    failSecond = false;
    const enabled = await scheduler.updateSchedule({ enabled: true });
    expect(enabled).toMatchObject({ enabled: true });
    expect(store.saves).toEqual([{ enabled: true }]);
    expect(await store.load()).toEqual({ enabled: true });
    expect(await scheduler.isEnabled()).toBe(true);
    expect(events).toEqual(['schedule.updated']);
    await scheduler.close();
  });
});
