// Broken, subscriptions miscount failures, flicker active state while settling, emit job completion before saving check end, fail to auto-pause, or lose interrupted checks on restart.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeFeed } from '../../../../src/app/runtime/change-feed.js';
import { openJobRecords } from '../../../../src/app/runtime/job-records.js';
import { vaultEventRecorder } from '../../../../src/domain/activity/vault-events.js';
import { JsonSubscriptionStore, type SubscriptionPatch, type SubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { ChangeBatch } from '../../../../src/shared/api/changes.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { AUTO_PAUSE_AFTER_MS, AUTO_PAUSE_FAILURES } from '../../../../src/shared/subscriptions/subscription-limits.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { createFakePlugin, FAKE, FAKE_DEFAULTS, FakeSource } from '../../../support/fake-source-plugin.js';
import { TestResources, waitForJobSettled } from '../../../support/job-harness.js';
import { createdSubscription, createJobManager } from '../../../support/job-manager.js';
import { memoryJobRecords } from '../../../support/job-records.js';
import { recordingLog } from '../../../support/log.js';
import { productSourcesWith } from '../../../support/product-sources.js';
import { attachSubscriptionCoordinator } from '../../../support/subscription-harness.js';
import { eventually, flushMicrotasks } from '../../../support/wait.js';

const SOURCES = productSourcesWith(FAKE);
const T0 = new Date('2026-10-15T04:00:00.000Z');
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

interface StoreHook {
  onBeforeUpdateWith?: (
    patches: Map<string, SubscriptionPatch>,
    proceed: () => Promise<SubscriptionRecord[]>,
  ) => Promise<SubscriptionRecord[]>;
}

function wrapStore(inner: SubscriptionStore, hook: StoreHook): SubscriptionStore {
  return {
    list: () => inner.list(),
    get: (id) => inner.get(id),
    add: (record) => inner.add(record),
    update: (id, patch) => inner.update(id, patch),
    remove: (id) => inner.remove(id),
    ...(inner.removals ? { removals: () => inner.removals!() } : {}),
    async updateWith(change) {
      let captured = new Map<string, SubscriptionPatch>();
      const proceed = () => inner.updateWith((records) => {
        captured = change(records);
        return captured;
      });
      if (!hook.onBeforeUpdateWith) return proceed();
      const preview = change(await inner.list());
      return hook.onBeforeUpdateWith(preview, proceed);
    },
  };
}

async function createWorld(options: {
  persistentJobs?: boolean;
  onAutoPaused?: (record: SubscriptionRecord) => void | Promise<void>;
  storeHook?: StoreHook;
  noteChange?: (change: Parameters<ChangeFeed['note']>[0]) => void;
} = {}) {
  const root = await resources.tempDir('xr-coordinator-');
  const jobsDir = options.persistentJobs ? await resources.tempDir('xr-coordinator-jobs-') : null;
  const clock = { now: new Date(T0) };
  const now = () => clock.now;
  const source = new FakeSource('fake');
  resources.onDispose(() => {
    source.held.clear();
    for (const id of source.holds.running()) source.release(id);
  });
  const plugin = createFakePlugin(FAKE, source);

  const boot = async () => {
    const records = resources.trackStore(
      jobsDir
        ? await openJobRecords(jobsDir, SOURCES, { log: recordingLog(), now, ...(options.noteChange ? { noteChange: options.noteChange } : {}) })
        : memoryJobRecords(SOURCES, { log: recordingLog(), now, ...(options.noteChange ? { noteChange: options.noteChange } : {}) }),
    );
    const documents = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now }), undefined, { log: recordingLog() });
    const baseStore = new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now });
    const store = options.storeHook ? wrapStore(baseStore, options.storeHook) : baseStore;
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, records.jobs);
    const manager = resources.track(createJobManager({
      log: recordingLog(),
      sources: SOURCES,
      vaultPath: root,
      vaultId: 'vault-id',
      store: records.jobs,
      plugins: [plugin],
      documents,
      now,
      retry: { maxAttempts: 1 },
    }));
    const coordinatorLog = recordingLog();
    const coordinator = attachSubscriptionCoordinator({
      type: 'fake',
      sources: SOURCES,
      store,
      jobs: manager,
      documents,
      plugin,
      recordEvent,
      log: coordinatorLog,
      now,
      ...(options.onAutoPaused ? { onAutoPaused: options.onAutoPaused } : {}),
    });
    const events = async (jobId?: string) => (
      await records.views.query({ ...(jobId ? { jobId } : {}), limit: 50 }, { vaultPath: root })
    ).events;
    return { root, records, store, manager, coordinator, coordinatorLog, events, jobsDir };
  };

  return { clock, source, boot };
}

function seedRecord(id: string): SubscriptionRecord {
  return {
    id,
    title: id,
    url: `https://fake.example/feed/${id}`,
    enabled: true,
    addedAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    settings: { ...FAKE_DEFAULTS, documentStatus: 'published' },
    lastCheckedAt: null,
    lastDispatchedAt: null,
    nextCheckAt: null,
    checkFailures: null,
    autoPausedAt: null,
  };
}

describe('SubscriptionJobCoordinator', () => {
  it.each<[string, string]>([
    ['login_needed', '需要重新登入。'],
    ['jobs_write_failed', '無法寫入工作紀錄。'],
  ])('records no item failure and emits no item failure event when an item fails with %s', async (code, message) => {
    const world = await createWorld();
    const { store, manager, coordinator, events } = await world.boot();
    const target = await store.add(seedRecord('f'));
    const [key] = world.source.addFeed('f', world.clock.now, [0]);
    world.source.fail(key!, new CollectorError(code, message));

    const check = await waitForJobSettled(manager, (await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check.items).toEqual([expect.objectContaining({ sourceId: key, state: 'failed' })]);
    expect((await store.get('f'))?.failures).toBeUndefined();
    const types = (await events()).map((event) => event.eventType);
    expect(types).not.toContain('subscription.item_failed');
    expect(types).not.toContain('subscription.item_skipped');
  });

  it.each<[string, string]>([
    ['login_needed', '需要重新登入。'],
    ['jobs_write_failed', '無法寫入工作紀錄。'],
  ])('records check time without incrementing consecutive failures when a check fails with %s', async (code, message) => {
    const world = await createWorld();
    const { store, manager, coordinator } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, [0]);
    world.source.listFailures.push(new CollectorError(code, message));

    const check = await waitForJobSettled(manager, (await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check).toMatchObject({ state: 'failed', error: { code } });
    expect(await store.get('f')).toMatchObject({ lastCheckedAt: check.finishedAt, checkFailures: null });
  });

  it('keeps an item running in active job views and capturing true while its onBeforeSettle store write is in flight, then emits subscription.item_failed before job.failed', async () => {
    let entered!: () => void;
    let release: () => void = () => undefined;
    resources.onDispose(() => release());
    const writeEntered = new Promise<void>((resolve) => { entered = resolve; });
    const world = await createWorld({
      storeHook: {
        onBeforeUpdateWith: async (patches, proceed) => {
          const writesFailure = [...patches.values()].some((patch) => patch.failures !== undefined);
          if (writesFailure) {
            entered();
            await new Promise<void>((resolve) => { release = resolve; });
          }
          return proceed();
        },
      },
    });
    const { store, manager, coordinator, events } = await world.boot();
    const target = await store.add(seedRecord('f'));
    const [key] = world.source.addFeed('f', world.clock.now, [0]);
    world.source.fail(key!, new CollectorError('capture_failed', '擷取失敗。'));

    const checkSubmission = await coordinator.submitCheck(target, 'manual');
    await writeEntered;

    const active = manager.list({ state: 'active' }).jobs;
    const checkView = active.find((job) => job.id === checkSubmission.job.id);
    expect(checkView?.items).toEqual([expect.objectContaining({ sourceId: key, state: 'running' })]);
    expect(coordinator.work().subscriptions.get('f')?.capturing).toBe(true);

    const itemJobId = checkView!.items![0]!.jobId!;
    let itemSettled = false;
    const itemSettledPromise = waitForJobSettled(manager, itemJobId).then((job) => { itemSettled = true; return job; });
    await flushMicrotasks();
    expect(itemSettled).toBe(false);

    release();
    await itemSettledPromise;
    expect((await store.get('f'))?.failures).toEqual([
      expect.objectContaining({ key, attempts: 1, errorCode: 'capture_failed', skipped: false, url: null }),
    ]);

    await waitForJobSettled(manager, checkSubmission.job.id);
    const itemEvents = (await events(itemJobId)).reverse().map((event) => event.eventType);
    const itemFailedIndex = itemEvents.indexOf('subscription.item_failed');
    const jobFailedIndex = itemEvents.indexOf('job.failed');
    expect(itemFailedIndex).toBeGreaterThanOrEqual(0);
    expect(jobFailedIndex).toBeGreaterThanOrEqual(0);
    expect(itemFailedIndex).toBeLessThan(jobFailedIndex);
  });

  it('keeps a check running without job.completed until lastCheckedAt is written, deduplicates until paused, and emits subscription change before job completion', async () => {
    const changes = new ChangeFeed({ log: recordingLog(), defer: () => undefined });
    const batches: ChangeBatch[] = [];
    changes.subscribe((batch) => batches.push(batch));
    let entered!: () => void;
    let release: () => void = () => undefined;
    resources.onDispose(() => release());
    const writeEntered = new Promise<void>((resolve) => { entered = resolve; });
    let held = false;

    const world = await createWorld({
      noteChange: changes.note,
      storeHook: {
        onBeforeUpdateWith: async (patches, proceed) => {
          const writesCheckEnd = [...patches.values()].some((patch) => 'lastCheckedAt' in patch);
          if (writesCheckEnd && !held) {
            held = true;
            entered();
            await new Promise<void>((resolve) => { release = resolve; });
          }
          const updated = await proceed();
          if (writesCheckEnd) {
            for (const id of patches.keys()) changes.note({ kind: 'subscription', type: 'fake', id });
          }
          return updated;
        },
      },
    });
    const { root, records, store, manager, coordinator, events } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, []);

    const submission = await coordinator.submitCheck(target, 'manual');
    const settled = waitForJobSettled(manager, submission.job.id);
    await writeEntered;
    changes.flush();

    expect(manager.get(submission.job.id).state).toBe('running');
    expect(records.jobs.list(root, 'vault-id')[0]?.state).toBe('running');
    expect((await store.get('f'))?.lastCheckedAt).toBeNull();

    const again = await coordinator.submitCheck(target, 'manual');
    expect(again).toMatchObject({ deduplicated: true, job: { id: submission.job.id } });

    coordinator.stopSubscription('f', 'subscription_paused');
    const resumed = await coordinator.submitCheck(target, 'resume');
    expect(resumed.deduplicated).toBe(false);
    expect(resumed.job.id).not.toBe(submission.job.id);
    expect((await events()).map((event) => event.eventType)).not.toContain('job.completed');
    expect(batches.flatMap((batch) => batch.changes)).not.toContainEqual(expect.objectContaining({ kind: 'job', id: submission.job.id, state: 'completed' }));

    release();
    const job = await settled;
    await waitForJobSettled(manager, resumed.job.id);
    changes.flush();

    expect(job.state).toBe('completed');
    expect((await store.get('f'))?.lastCheckedAt).toBe(job.finishedAt);
    const order = batches.flatMap((batch) => batch.changes);
    const recorded = order.findIndex((change) => change.kind === 'subscription' && change.id === 'f');
    const finished = order.findIndex((change) => change.kind === 'job' && change.id === job.id && change.state === 'completed');
    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(finished).toBeGreaterThan(recorded);
    expect((await events(job.id)).map((event) => event.eventType)).toContain('job.completed');
  });

  it('auto-pauses a subscription after repeated failures spanning the threshold and notifies onAutoPaused', async () => {
    const onAutoPaused = vi.fn();
    const world = await createWorld({ onAutoPaused });
    const { store, manager, coordinator, events } = await world.boot();
    world.source.addFeed('f', world.clock.now, []);
    const added = await waitForJobSettled(manager, (await coordinator.submitAdd('https://fake.example/feed/f')).job.id);
    await waitForJobSettled(manager, createdSubscription(added).followUpJobId);

    for (let attempt = 1; attempt <= AUTO_PAUSE_FAILURES; attempt += 1) {
      if (attempt === AUTO_PAUSE_FAILURES) {
        world.clock.now = new Date(world.clock.now.getTime() + AUTO_PAUSE_AFTER_MS);
      }
      world.source.listFailures.push(new CollectorError('feed_gone', '動態已不存在。'));
      const current = (await store.get('f'))!;
      const [submission] = await coordinator.dispatchChecks([current], 'manual');
      await waitForJobSettled(manager, submission!.job.id);
    }

    expect(await store.get('f')).toMatchObject({
      enabled: false,
      autoPausedAt: world.clock.now.toISOString(),
      checkFailures: { count: AUTO_PAUSE_FAILURES, error: { code: 'feed_gone' } },
    });
    expect(onAutoPaused).toHaveBeenCalledWith(expect.objectContaining({ id: 'f', enabled: false }));
    expect((await events()).map((event) => event.eventType)).toContain('subscription.auto_paused');
  });

  it('resumes interrupted checks once attached before resume(), and skips checks whose subscription was paused while stopped', async () => {
    const world = await createWorld({ persistentJobs: true });
    const first = await world.boot();
    world.source.addFeed('active', world.clock.now, [0]);
    world.source.addFeed('paused', world.clock.now, [0]);
    const activeTarget = await first.store.add(seedRecord('active'));
    const pausedTarget = await first.store.add(seedRecord('paused'));

    const release = await first.manager.hold();
    const activeCheck = await first.coordinator.submitCheck(activeTarget, 'manual');
    const pausedCheck = await first.coordinator.submitCheck(pausedTarget, 'manual');
    release();
    await first.manager.close();
    await first.records.close();

    const second = await world.boot();
    await second.store.update('paused', { enabled: false });
    await second.manager.resume();

    expect(await waitForJobSettled(second.manager, activeCheck.job.id)).toMatchObject({ state: 'completed', progress: { created: 1 } });
    expect(second.manager.get(pausedCheck.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
  });

  it('logs an error and keeps the check in waiting_children when updating subscription progress fails after children are flushed', async () => {
    const world = await createWorld({
      storeHook: {
        onBeforeUpdateWith: async (patches, proceed) => {
          const prunesFailures = [...patches.values()].some((patch) => Array.isArray(patch.failures) && patch.failures.length === 0);
          if (prunesFailures) throw new Error('subscription file unwritable');
          return proceed();
        },
      },
    });
    const { store, manager, coordinator, coordinatorLog } = await world.boot();
    const target = await store.add({
      ...seedRecord('f'),
      failures: [{
        key: 'stale-item',
        title: '舊文章',
        attempts: 1,
        errorCode: 'capture_failed',
        failedAt: T0.toISOString(),
        skipped: false,
        url: null,
      }],
    });
    const [key] = world.source.addFeed('f', world.clock.now, [0]);
    world.source.held.add(key!);

    const checkSubmission = await coordinator.submitCheck(target, 'manual');
    await world.source.holds.started(key!);
    await eventually(() => expect(coordinatorLog.records).toContainEqual(expect.objectContaining({ level: 'error', source: 'subscriptions' })));

    expect(manager.liveView(manager.get(checkSubmission.job.id))).toMatchObject({
      state: 'running',
      items: [expect.objectContaining({ sourceId: key, state: 'running' })],
    });

    world.source.release(key!);
    expect(await waitForJobSettled(manager, checkSubmission.job.id)).toMatchObject({
      state: 'completed',
      progress: { total: 1, done: 1, created: 1 },
    });
  });

  it('logs an error without breaking item or check settlement when recording an out-of-range item fails to write', async () => {
    const world = await createWorld({
      storeHook: {
        onBeforeUpdateWith: async (patches, proceed) => {
          const writesOutOfRange = [...patches.values()].some((patch) => patch.outOfRange !== undefined);
          if (writesOutOfRange) throw new Error('disk full');
          return proceed();
        },
      },
    });
    const { store, manager, coordinator, coordinatorLog } = await world.boot();
    const target = await store.add(seedRecord('f'));
    const [key] = world.source.addFeed('f', world.clock.now, [60]);
    world.source.item(key!)!.listedAt = null;

    const check = await waitForJobSettled(manager, (await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check).toMatchObject({
      state: 'completed',
      items: [expect.objectContaining({ sourceId: key, state: 'completed', outcome: 'skipped', skipReason: 'out_of_range' })],
    });
    expect(coordinatorLog.records).toContainEqual(expect.objectContaining({ level: 'error', source: 'subscriptions' }));
  });

  it('rolls back a retried subscription check without advancing dispatch timestamps, notifying changes, or starting discovery when jobs.json commit fails, then succeeds once writes recover', async () => {
    const changes: Array<{ kind: string; id?: string }> = [];
    const world = await createWorld({ persistentJobs: true, noteChange: (change) => changes.push(change) });
    const { store, manager, coordinator, records, jobsDir } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, [0]);
    world.source.listFailures.push(new CollectorError('feed_gone', '動態已不存在。'));

    const failed = await waitForJobSettled(manager, (await coordinator.submitCheck(target, 'manual')).job.id);
    expect(failed.state).toBe('failed');
    await records.jobs.flush();
    await records.activity.flush();

    world.clock.now = new Date(world.clock.now.getTime() + 10 * 60_000);
    const listingsBefore = world.source.listings;
    const recordBefore = await store.get('f');
    const eventSpy = vi.spyOn(records.jobs, 'event');
    changes.length = 0;

    await rm(jobsDir!, { recursive: true, force: true });
    await writeFile(jobsDir!, '');
    await expect(manager.retry(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });

    expect(manager.get(failed.id).retriedBy).toBeNull();
    expect(manager.unfinishedJobs()).toEqual([]);
    expect(manager.isBusy()).toBe(false);
    expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
    expect(world.source.listings).toBe(listingsBefore);
    expect(await store.get('f')).toMatchObject({
      lastDispatchedAt: recordBefore?.lastDispatchedAt ?? null,
      nextCheckAt: recordBefore?.nextCheckAt ?? null,
    });
    expect(eventSpy).not.toHaveBeenCalled();
    expect(changes).toEqual([]);

    await rm(jobsDir!, { force: true });
    await mkdir(jobsDir!);
    const retried = await manager.retry(failed.id);
    expect(retried.deduplicated).toBe(false);
    expect(manager.get(failed.id).retriedBy).toBe(retried.job.id);
    expect(changes.map((entry) => entry.id)).toEqual(expect.arrayContaining([retried.job.id, failed.id]));
    expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({
      state: 'completed',
      progress: { total: 1, done: 1, created: 1 },
    });
    expect(await store.get('f')).toMatchObject({
      lastDispatchedAt: world.clock.now.toISOString(),
    });
    expect((await store.get('f'))?.nextCheckAt).not.toBeNull();
    expect(eventSpy.mock.calls.map(([entry]) => entry.eventType).slice(0, 3)).toEqual([
      'job.accepted',
      'job.retry_requested',
      'job.started',
    ]);
  });

  it('logs an error and still runs the committed retry check when updating dispatch timestamps fails after jobs.json flush succeeds', async () => {
    const world = await createWorld({
      storeHook: {
        onBeforeUpdateWith: async (patches, proceed) => {
          const writesDispatch = [...patches.values()].some((patch) => patch.lastDispatchedAt !== undefined);
          if (writesDispatch) throw new Error('subscription file unwritable');
          return proceed();
        },
      },
    });
    const { store, manager, coordinator, coordinatorLog } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, [0]);
    world.source.listFailures.push(new CollectorError('feed_gone', '動態已不存在。'));

    const failed = await waitForJobSettled(manager, (await coordinator.submitCheck(target, 'manual')).job.id);
    const retried = await manager.retry(failed.id);
    expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({
      state: 'completed',
      progress: { total: 1, done: 1, created: 1 },
    });
    expect(coordinatorLog.records).toContainEqual(expect.objectContaining({
      level: 'error',
      source: 'subscriptions',
      message: 'Subscription dispatch record update failed',
    }));
  });
});
