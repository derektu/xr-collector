// Broken, subscriptions miscount failures, flicker active state while settling, fail to auto-pause, or lose interrupted checks on restart.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openJobRecords } from '../../../../src/app/runtime/job-records.js';
import { vaultEventRecorder } from '../../../../src/domain/activity/vault-events.js';
import { SubscriptionJobCoordinator } from '../../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { JsonSubscriptionStore, type SubscriptionPatch, type SubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { AUTO_PAUSE_AFTER_MS, AUTO_PAUSE_FAILURES } from '../../../../src/shared/subscriptions/subscription-limits.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { createFakePlugin, FAKE, FAKE_DEFAULTS, FakeSource } from '../../../support/fake-source-plugin.js';
import { createdSubscription, createJobManager } from '../../../support/job-manager.js';
import { recordingLog } from '../../../support/log.js';
import { productSourcesWith } from '../../../support/product-sources.js';

const SOURCES = productSourcesWith(FAKE);
const T0 = new Date('2026-10-15T04:00:00.000Z');
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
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

async function persistentWorld(options: {
  onAutoPaused?: (record: SubscriptionRecord) => void | Promise<void>;
  storeHook?: StoreHook;
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-coordinator-'));
  const jobsDir = await mkdtemp(path.join(tmpdir(), 'xr-coordinator-jobs-'));
  roots.push(root, jobsDir);
  const clock = { now: new Date(T0) };
  const now = () => clock.now;
  const source = new FakeSource('fake');
  const plugin = createFakePlugin(FAKE, source);

  const boot = async () => {
    const records = await openJobRecords(jobsDir, SOURCES, { log: recordingLog(), now });
    const documents = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now }), undefined, { log: recordingLog() });
    const baseStore = new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now });
    const store = options.storeHook ? wrapStore(baseStore, options.storeHook) : baseStore;
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, records.jobs);
    const manager = createJobManager({
      log: recordingLog(),
      sources: SOURCES,
      vaultPath: root,
      vaultId: 'vault-id',
      store: records.jobs,
      plugins: [plugin],
      documents,
      now,
      retry: { maxAttempts: 1 },
    });
    const coordinator = new SubscriptionJobCoordinator({
      type: 'fake',
      sources: SOURCES,
      store,
      jobs: manager,
      log: recordingLog(),
      recordEvent,
      resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
      listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
      isKnownDocument: (key) => documents.isKnown({ sourceType: 'fake', sourceId: key }),
      now,
      ...(options.onAutoPaused ? { onAutoPaused: options.onAutoPaused } : {}),
    });
    coordinator.attach();
    const events = async (jobId?: string) => (
      await records.views.query({ ...(jobId ? { jobId } : {}), limit: 50 }, { vaultPath: root })
    ).events;
    return { records, store, manager, coordinator, events };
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
  it('records no item failure and emits no item failure event when a source requires sign-in', async () => {
    const world = await persistentWorld();
    const { store, manager, coordinator, records, events } = await world.boot();
    const target = await store.add(seedRecord('f'));
    const [key] = world.source.addFeed('f', world.clock.now, [0]);
    world.source.fail(key!, new CollectorError('login_needed', '需要重新登入。'));

    const check = await manager.whenSettled((await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check.state).toBe('completed');
    expect((await store.get('f'))?.failures).toBeUndefined();
    const types = (await events()).map((event) => event.eventType);
    expect(types).not.toContain('subscription.item_failed');
    expect(types).not.toContain('subscription.item_skipped');
    await manager.close();
    await records.close();
  });

  it('records check time without incrementing consecutive failures when a check fails due to login_required', async () => {
    const world = await persistentWorld();
    const { store, manager, coordinator, records } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, [0]);
    world.source.listFailures.push(new CollectorError('login_needed', '需要重新登入。'));

    const check = await manager.whenSettled((await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check).toMatchObject({ state: 'failed', error: { code: 'login_needed' } });
    expect(await store.get('f')).toMatchObject({ lastCheckedAt: check.finishedAt, checkFailures: null });
    await manager.close();
    await records.close();
  });

  it('records no item failure and emits no item failure event when an item fails with jobs_write_failed', async () => {
    const world = await persistentWorld();
    const { store, manager, coordinator, records, events } = await world.boot();
    const target = await store.add(seedRecord('f'));
    const [key] = world.source.addFeed('f', world.clock.now, [0]);
    world.source.fail(key!, new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));

    const check = await manager.whenSettled((await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check.items).toEqual([expect.objectContaining({ sourceId: key, state: 'failed' })]);
    expect((await store.get('f'))?.failures).toBeUndefined();
    const types = (await events()).map((event) => event.eventType);
    expect(types).not.toContain('subscription.item_failed');
    expect(types).not.toContain('subscription.item_skipped');
    await manager.close();
    await records.close();
  });

  it('records check time without incrementing consecutive failures when a check fails with jobs_write_failed', async () => {
    const world = await persistentWorld();
    const { store, manager, coordinator, records } = await world.boot();
    const target = await store.add(seedRecord('f'));
    world.source.addFeed('f', world.clock.now, [0]);
    world.source.listFailures.push(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));

    const check = await manager.whenSettled((await coordinator.submitCheck(target, 'manual')).job.id);
    expect(check).toMatchObject({ state: 'failed', error: { code: 'jobs_write_failed' } });
    expect(await store.get('f')).toMatchObject({ lastCheckedAt: check.finishedAt, checkFailures: null });
    await manager.close();
    await records.close();
  });

  it('keeps an item running in active job views and capturing true while its onBeforeSettle store write is in flight, then emits subscription.item_failed before job.failed', async () => {
    let entered!: () => void;
    let release!: () => void;
    const writeEntered = new Promise<void>((resolve) => { entered = resolve; });
    const world = await persistentWorld({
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
    const { store, manager, coordinator, records, events } = await world.boot();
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
    const itemSettledPromise = manager.whenSettled(itemJobId).then((job) => { itemSettled = true; return job; });
    expect(itemSettled).toBe(false);

    release();
    await itemSettledPromise;
    expect((await store.get('f'))?.failures).toEqual([
      expect.objectContaining({ key, attempts: 1, errorCode: 'capture_failed', skipped: false, url: null }),
    ]);

    await manager.whenSettled(checkSubmission.job.id);
    const itemEvents = (await events(itemJobId)).reverse().map((event) => event.eventType);
    const itemFailedIndex = itemEvents.indexOf('subscription.item_failed');
    const jobFailedIndex = itemEvents.indexOf('job.failed');
    expect(itemFailedIndex).toBeGreaterThanOrEqual(0);
    expect(jobFailedIndex).toBeGreaterThanOrEqual(0);
    expect(itemFailedIndex).toBeLessThan(jobFailedIndex);
    await manager.close();
    await records.close();
  });

  it('auto-pauses a subscription after repeated failures spanning the threshold and notifies onAutoPaused', async () => {
    const onAutoPaused = vi.fn();
    const world = await persistentWorld({ onAutoPaused });
    const { store, manager, coordinator, records, events } = await world.boot();
    world.source.addFeed('f', world.clock.now, []);
    const added = await manager.whenSettled((await coordinator.submitAdd('https://fake.example/feed/f')).job.id);
    await manager.whenSettled(createdSubscription(added).followUpJobId);

    for (let attempt = 1; attempt <= AUTO_PAUSE_FAILURES; attempt += 1) {
      if (attempt === AUTO_PAUSE_FAILURES) {
        world.clock.now = new Date(world.clock.now.getTime() + AUTO_PAUSE_AFTER_MS);
      }
      world.source.listFailures.push(new CollectorError('feed_gone', '動態已不存在。'));
      const current = (await store.get('f'))!;
      const [submission] = await coordinator.dispatchChecks([current], 'manual');
      await manager.whenSettled(submission!.job.id);
    }

    const updated = await store.get('f');
    expect(updated).toMatchObject({
      enabled: false,
      autoPausedAt: world.clock.now.toISOString(),
      checkFailures: { count: AUTO_PAUSE_FAILURES, error: { code: 'feed_gone' } },
    });
    expect(onAutoPaused).toHaveBeenCalledWith(expect.objectContaining({ id: 'f', enabled: false }));
    expect((await events()).map((event) => event.eventType)).toContain('subscription.auto_paused');
    await manager.close();
    await records.close();
  });

  it('resumes interrupted checks once attached before resume(), and skips checks whose subscription was paused while stopped', async () => {
    const world = await persistentWorld();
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

    expect(await second.manager.whenSettled(activeCheck.job.id)).toMatchObject({ state: 'completed', progress: { created: 1 } });
    expect(second.manager.get(pausedCheck.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    await second.manager.close();
    await second.records.close();
  });
});
