// Broken, subscriptions miscount failures, pause when they should not, or collect items out of range.
import { memoryCatalogVault } from '../../support/document-vault-stubs.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import type { SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { openJobRecords } from '../../../src/app/runtime/job-records.js';
import { CollectionScheduler, type ScheduleStore, type StoredSchedule } from '../../../src/domain/subscriptions/scheduling/scheduler.js';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { SubscriptionServices } from '../../../src/domain/subscriptions/subscription-services.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { createFakePlugin, FAKE, FAKE2, FakeSource } from '../../support/fake-source-plugin.js';
import { productSourcesWith } from '../../support/product-sources.js';
import { readEventFiles } from '../../support/event-files.js';
import { eventually } from '../../support/wait.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { stoppedTimers } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const SOURCES = productSourcesWith(FAKE, FAKE2);

const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;
const INTERVAL = 60 * MINUTE;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
});

class MemoryScheduleStore implements ScheduleStore {
  private value: StoredSchedule = { enabled: true };
  async load(): Promise<StoredSchedule> { return { ...this.value }; }
  async save(value: StoredSchedule): Promise<void> { this.value = { ...value }; }
}

type FakeType = 'fake' | 'fake2';

async function world(onAutoPaused?: (type: FakeType, subscription: SubscriptionRecord) => void | Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscription-writer-'));
  const jobsDirectory = await mkdtemp(path.join(tmpdir(), 'xr-subscription-writer-jobs-'));
  roots.push(root, jobsDirectory);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const sources = { fake: new FakeSource('fake'), fake2: new FakeSource('fake2') };
  const plugins = [createFakePlugin(FAKE, sources.fake), createFakePlugin(FAKE2, sources.fake2)];
  const scheduleStore = new MemoryScheduleStore();
  const log = recordingLog();
  const build = async () => {
    const records = await openJobRecords(jobsDirectory, SOURCES, { log: recordingLog(), now });
    const store = records.jobs;
    const documents = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now }), undefined, { log: recordingLog() });
    const stores = { fake: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now }), fake2: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake2', { now }) };
    const jobs: JobManager = createJobManager({
      log: recordingLog(),
      sources: SOURCES,
      vaultPath: root, vaultId: 'vault-id', store, plugins, documents, now,
      limits: { discovery: 1, capture: 1 }, retry: { maxAttempts: 1 }, timers: stoppedTimers,
    });
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
    const service = (type: FakeType) => {
      const plugin = plugins.find((candidate) => candidate.id === type)!;
      const coordinator = new SubscriptionJobCoordinator({
        type,
        sources: SOURCES,
        store: stores[type],
        jobs,
        log,
        recordEvent,
        resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
        listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
        isKnownDocument: (key) => documents.isKnown({ sourceType: type, sourceId: key }),
        now,
        ...(onAutoPaused ? { onAutoPaused: (subscription: SubscriptionRecord) => onAutoPaused(type, subscription) } : {}),
      });
      coordinator.attach();
      return new SubscriptionService(type, stores[type], coordinator, {
        log,
        sources: SOURCES,
        recordEvent,
        autoCollection: async () => true,
        resolveTarget: (url, signal) => plugin.urlCollection.subscription.resolveTarget(url, { priority: 'interactive', signal }),
        documents,
        deleteDocument: (id) => documents.delete(id),
        now,
      });
    };
    const services = new SubscriptionServices(SOURCES, [service('fake'), service('fake2')]);
    const scheduler = new CollectionScheduler(services.all(), scheduleStore, { log: recordingLog(), now, pollIntervalMs: DAY });
    return { records, store, jobs, services, stores, scheduler };
  };
  let current = await build();
  return {
    clock, sources, log,
    async events() {
      await current.records.activity.flush();
      return readEventFiles(jobsDirectory);
    },
    get jobs() { return current.jobs; },
    get services() { return current.services; },
    get scheduler() { return current.scheduler; },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
    async record(type: FakeType, id: string): Promise<SubscriptionRecord> {
      return (await current.stores[type].list()).find((record) => record.id === id)!;
    },
    async patch(type: FakeType, id: string, patch: Partial<SubscriptionRecord>): Promise<void> {
      await current.stores[type].updateWith(() => new Map([[id, patch]]));
    },
    async subscribe(type: FakeType, id: string, settings?: Record<string, number>): Promise<JobView> {
      const added = await current.jobs.whenSettled((await current.services.of(type)!.add(`https://${type}.example/feed/${id}`, settings)).job.id);
      expect(added.result).toMatchObject({ outcome: 'created' });
      return current.jobs.whenSettled(createdSubscription(added).followUpJobId);
    },
    async checkNow(type: FakeType, id: string): Promise<JobView> {
      const [submission] = await current.services.of(type)!.startRun({ trigger: 'manual', subscriptionIds: [id] });
      return current.jobs.whenSettled(submission!.job.id);
    },
    async crash(): Promise<void> {
      await current.store.flush();
      current = await build();
      await current.jobs.resume();
    },
  };
}

const itemsOf = (job: JobView) => job.items!.map((item) => [item.sourceId, item.outcome === 'skipped' ? item.skipReason : item.outcome]);

const dispatchTimes = (record: SubscriptionRecord) => ({
  lastDispatchedAt: record.lastDispatchedAt, nextCheckAt: record.nextCheckAt, lastCheckedAt: record.lastCheckedAt,
});

describe('failed items across checks', () => {
  it('records the failed items a check reports, and leaves a skipped one out of the next checks, which find nothing new once only it is left', async () => {
    const w = await world();
    const [, retried, gone] = w.sources.fake.addFeed('f', w.clock.now, [1, 2, 3]);
    w.sources.fake.fail(retried!, new CollectorError('capture_failed', '收集失敗。'));
    w.sources.fake.fail(gone!, new CollectorError('video_unavailable', '文章不存在。'));

    await w.subscribe('fake', 'f');
    expect((await w.record('fake', 'f')).failures).toEqual([
      expect.objectContaining({ key: retried, attempts: 1, skipped: false, url: null }),
      expect.objectContaining({ key: gone, attempts: 1, errorCode: 'video_unavailable', skipped: true, url: null }),
    ]);

    const captures = w.sources.fake.captures.length;
    await w.checkNow('fake', 'f');
    expect(w.sources.fake.captures.slice(captures)).toEqual([retried]);

    const third = await w.checkNow('fake', 'f');
    expect(w.sources.fake.captures).toHaveLength(captures + 1);
    expect(third.result).toMatchObject({ outcome: 'empty' });
  });

  it('forgets a failed item once it is collected, and once it leaves the collection range', async () => {
    const w = await world();
    const [recovers, leaves] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.fail(recovers!, new CollectorError('capture_failed', '收集失敗。'));
    w.sources.fake.fail(leaves!, new CollectorError('capture_failed', '收集失敗。'), new CollectorError('capture_failed', '收集失敗。'));
    await w.subscribe('fake', 'f');
    expect((await w.record('fake', 'f')).failures?.map((entry) => entry.key)).toEqual([recovers, leaves]);

    const feed = w.sources.fake.feed('f');
    feed.items.unshift(...[1, 2, 3, 4, 5].map((index) => ({ key: `new-${index}`, title: `新的 ${index}`, publishedAt: new Date(w.clock.now.getTime() - index * MINUTE).toISOString() })));
    await w.checkNow('fake', 'f');
    expect((await w.record('fake', 'f')).failures).toBeUndefined();
  });
  it('counts no attempt for an item whose source needs a new sign-in', async () => {
    const w = await world();
    const [signIn, ok] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.fail(signIn!, new CollectorError('login_needed', '需要重新登入。'));
    const first = await w.subscribe('fake', 'f');
    expect(itemsOf(first)).toEqual([[signIn, null], [ok, 'created']]);
    expect((await w.record('fake', 'f')).failures).toBeUndefined();
  });

  it('keeps a skipped item in the newest N without taking an older one, and keeps the records of two types apart', async () => {
    const w = await world();
    const keys = w.sources.fake.addFeed('n', w.clock.now, [1, 2, 3]);
    w.sources.fake2.addFeed('n', w.clock.now, [1, 2]);
    w.sources.fake.fail(keys[0]!, new CollectorError('video_unavailable', '文章不存在。'));
    const first = await w.subscribe('fake', 'n', { maxItems: 2 });
    expect(itemsOf(first)).toEqual([[keys[0], null], [keys[1], 'created']]);
    w.advance(MINUTE);
    expect(itemsOf(await w.checkNow('fake', 'n'))).toEqual([]);
    expect(w.sources.fake.captures).not.toContain(keys[2]);

    const other = await w.subscribe('fake2', 'n', { maxItems: 2 });
    expect(other.progress).toMatchObject({ created: 2, failed: 0 });
    expect((await w.record('fake2', 'n')).failures).toBeUndefined();
    expect((await w.record('fake', 'n')).failures?.map((entry) => entry.key)).toEqual([keys[0]]);
  });

  it('completes a check whose items all fail without an error status, and still fails a check whose listing fails', async () => {
    const w = await world();
    const [only] = w.sources.fake.addFeed('a', w.clock.now, [1]);
    w.sources.fake.fail(only!, new CollectorError('no_subtitles', '沒有內文。'));
    const first = await w.subscribe('fake', 'a');
    expect(first).toMatchObject({ state: 'completed', result: { outcome: 'partial' }, error: null });
    const listed = async () => (await w.services.of('fake')!.listSubscriptions()).find((entry) => entry.id === 'a')!;
    expect(await listed()).toMatchObject({ status: 'tracking', lastError: null });

    w.advance(MINUTE);
    w.sources.fake.listFailures.push(new CollectorError('capture_failed', '收集失敗。'));
    expect(await w.checkNow('fake', 'a')).toMatchObject({ state: 'failed', error: { code: 'capture_failed' } });
    expect(await listed()).toMatchObject({ status: 'error', lastError: { code: 'capture_failed' } });
  });
});

describe('out-of-range items', () => {
  it('leaves an item out of every check whose range starts no earlier than the one that found it out of range', async () => {
    const w = await world();
    const [late] = w.sources.fake.addFeed('f', w.clock.now, [40]);
    w.sources.fake.feed('f').items[0]!.listedAt = new Date(w.clock.now.getTime() - DAY).toISOString();
    await w.subscribe('fake', 'f');
    const record = await w.record('fake', 'f');
    expect(record.outOfRange).toEqual([{ key: late, before: new Date(w.clock.now.getTime() - 30 * DAY).toISOString() }]);
    expect(w.sources.fake.captures).toEqual([late]);

    w.advance(MINUTE);
    const next = await w.checkNow('fake', 'f');
    expect(w.sources.fake.captures).toEqual([late]);
    expect(next.result).toMatchObject({ outcome: 'empty' });
  });
});

describe('dispatch times', () => {
  it('moves them with the first check of a new subscription, a manual check and a scheduled check', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    const subscribedAt = w.clock.now.toISOString();
    await w.subscribe('fake', 'f');
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual({
      lastDispatchedAt: subscribedAt, nextCheckAt: new Date(w.clock.now.getTime() + INTERVAL).toISOString(), lastCheckedAt: subscribedAt,
    });

    w.advance(10 * MINUTE);
    const manualAt = w.clock.now;
    await w.checkNow('fake', 'f');
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual({
      lastDispatchedAt: manualAt.toISOString(), nextCheckAt: new Date(manualAt.getTime() + INTERVAL).toISOString(), lastCheckedAt: manualAt.toISOString(),
    });

    const due = new Date(manualAt.getTime() + INTERVAL);
    w.advance(INTERVAL + 2 * MINUTE);
    await w.scheduler.checkNow();
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual({
      lastDispatchedAt: w.clock.now.toISOString(), nextCheckAt: new Date(due.getTime() + INTERVAL).toISOString(), lastCheckedAt: w.clock.now.toISOString(),
    });
  });

  it('keeps them when a check interrupted by a restart starts over, and records the check time when it ends', async () => {
    const w = await world();
    const [held, queued] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.held.add(held!);
    const added = await w.jobs.whenSettled((await w.services.of('fake')!.add('https://fake.example/feed/f')).job.id);
    const check = createdSubscription(added).followUpJobId;
    await w.sources.fake.holds.reach([held!]);
    const before = dispatchTimes(await w.record('fake', 'f'));
    expect(before.lastCheckedAt).toBeNull();

    w.sources.fake.held.delete(held!);
    w.advance(10 * MINUTE);
    await w.crash();
    const resumed = await w.jobs.whenSettled(check);
    expect(resumed.result).toMatchObject({ outcome: 'created' });
    expect(resumed.items?.map((item) => item.sourceId)).toEqual([held, queued]);
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual({ ...before, lastCheckedAt: resumed.finishedAt });
  });

  it('records the check time when the last item ends, and keeps a later one', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    const first = await w.subscribe('fake', 'f');
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(first.finishedAt);

    const [, held] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.held.add(held!);
    w.advance(10 * MINUTE);
    const [accepted] = await w.services.of('fake')!.startRun({ trigger: 'manual', subscriptionIds: ['f'] });
    await w.sources.fake.holds.reach([held!]);
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(first.finishedAt);
    w.advance(5 * MINUTE);
    w.sources.fake.release(held!);
    const second = await w.jobs.whenSettled(accepted!.job.id);
    expect(second.finishedAt).toBe(w.clock.now.toISOString());
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(second.finishedAt);

    const later = new Date(w.clock.now.getTime() + 60 * MINUTE).toISOString();
    await w.patch('fake', 'f', { lastCheckedAt: later });
    await w.checkNow('fake', 'f');
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(later);
  });
});

describe('failed checks in a row', () => {
  const gone = () => new CollectorError('feed_gone', '這個動態已不存在。');

  it('records the check time of a failed check, counts failures in a row and clears them on a success', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    const service = w.services.of('fake')!;

    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(gone());
    const first = await w.checkNow('fake', 'f');
    expect(first.state).toBe('failed');
    expect(await w.record('fake', 'f')).toMatchObject({
      lastCheckedAt: first.finishedAt, checkFailures: { count: 1, since: first.finishedAt, error: { code: 'feed_gone' } },
    });
    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(new CollectorError('network_error', '無法連線。'), gone());
    await w.checkNow('fake', 'f');
    w.advance(10 * MINUTE);
    const third = await w.checkNow('fake', 'f');
    expect(await w.record('fake', 'f')).toMatchObject({
      lastCheckedAt: third.finishedAt, checkFailures: { count: 3, since: first.finishedAt, error: { code: 'feed_gone' } },
    });
    expect((await service.listSubscriptions())[0]).toMatchObject({
      status: 'error', lastError: { code: 'feed_gone' }, checkFailures: { count: 3 }, autoPausedAt: null,
      checkStatus: { state: 'failing', failures: 3 },
    });
    expect((await w.jobs.overview()).failed.map((entry) => entry.jobId)).not.toContain(third.id);

    w.advance(10 * MINUTE);
    const success = await w.checkNow('fake', 'f');
    expect(success.state).toBe('completed');
    const record = await w.record('fake', 'f');
    expect(record.checkFailures).toBeNull();
    expect(record.lastCheckedAt).toBe(success.finishedAt);
    expect((await service.listSubscriptions())[0]).toMatchObject({ status: 'tracking', lastError: null, checkFailures: null });
  });

  it('does not count a source that needs a new sign-in, a check a pause stopped, or a source that limits requests', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    await w.subscribe('fake', 'f');
    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(gone());
    const failed = await w.checkNow('fake', 'f');

    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(new CollectorError('login_needed', '需要重新登入。'));
    const signIn = await w.checkNow('fake', 'f');
    expect(signIn.state).toBe('failed');
    expect(await w.record('fake', 'f')).toMatchObject({ lastCheckedAt: signIn.finishedAt, checkFailures: { count: 1, since: failed.finishedAt } });

    w.advance(10 * MINUTE);
    const [, , added] = w.sources.fake.addFeed('f', w.clock.now, [0, 1, 2]);
    w.sources.fake.held.add(added!);
    const [accepted] = await w.services.of('fake')!.startRun({ trigger: 'manual', subscriptionIds: ['f'] });
    await w.sources.fake.holds.count(1);
    await w.services.of('fake')!.setEnabled('f', false);
    w.sources.fake.release(added!);
    const stopped = await w.jobs.whenSettled(accepted!.job.id);
    expect(stopped.state).toBe('completed');
    expect(await w.record('fake', 'f')).toMatchObject({ lastCheckedAt: stopped.finishedAt, checkFailures: { count: 1 } });

    w.sources.fake.listFailures.push(gone());
    const resumed = await w.services.of('fake')!.setEnabled('f', true);
    expect(await w.jobs.whenSettled(resumed.submission!.job.id)).toMatchObject({ state: 'failed' });
    const settled = await w.record('fake', 'f');
    expect(settled.checkFailures).toMatchObject({ count: 1 });
    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(new CollectorError('rate_limited', '限制連線。'));
    const [limited] = await w.services.of('fake')!.startRun({ trigger: 'manual', subscriptionIds: ['f'] });
    await eventually(() => expect(w.jobs.get(limited!.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited' } }));
    const after = await w.record('fake', 'f');
    expect({ lastCheckedAt: after.lastCheckedAt, checkFailures: after.checkFailures })
      .toEqual({ lastCheckedAt: settled.lastCheckedAt, checkFailures: settled.checkFailures });
  });

  it('pauses itself despite a notification that fails to send, then resumes and checks', async () => {
    const autoPauses: Array<{ type: FakeType; subscription: SubscriptionRecord }> = [];
    const w = await world(async (type, subscription) => {
      autoPauses.push({ type, subscription });
      throw new Error('system notification failed');
    });
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    const service = w.services.of('fake')!;
    const failNext = async () => {
      w.advance(10 * MINUTE);
      w.sources.fake.listFailures.push(gone());
      return w.checkNow('fake', 'f');
    };

    await w.patch('fake', 'f', { checkFailures: { count: 4, since: new Date(w.clock.now.getTime() - DAY).toISOString(), error: { code: 'feed_gone', message: '這個動態已不存在。' } } });
    const fifth = await failNext();
    const paused = await w.record('fake', 'f');
    expect(paused).toMatchObject({ enabled: false, nextCheckAt: null, autoPausedAt: fifth.finishedAt, checkFailures: { count: 5 } });
    expect((await service.listSubscriptions())[0]).toMatchObject({
      status: 'paused', autoPausedAt: fifth.finishedAt, checkStatus: { state: 'auto_paused', failures: 5 },
    });
    expect((await w.events()).filter((event) => event.eventType === 'subscription.auto_paused'))
      .toEqual([expect.objectContaining({ severity: 'warning', subscriptionId: 'f', errorCode: 'feed_gone' })]);
    expect(autoPauses).toEqual([{ type: 'fake', subscription: expect.objectContaining({
      id: 'f', enabled: false, autoPausedAt: fifth.finishedAt, checkFailures: expect.objectContaining({ count: 5 }),
    }) }]);
    expect(w.log.records).toEqual([expect.objectContaining({
      level: 'warn', message: 'Unable to send auto-pause notification', error: expect.objectContaining({ message: 'system notification failed' }),
    })]);
    await expect(service.startRun({ trigger: 'manual', subscriptionIds: ['f'] })).rejects.toMatchObject({ code: 'subscription_paused' });

    const resumed = await service.setEnabled('f', true);
    expect(resumed.subscription.checkFailures).toBeNull();
    expect(resumed.subscription.autoPausedAt).toBeNull();
    const check = await w.jobs.whenSettled(resumed.submission!.job.id);
    expect(check).toMatchObject({ state: 'completed', scope: { trigger: 'resume' } });
    expect(await w.record('fake', 'f')).toMatchObject({ enabled: true, lastCheckedAt: check.finishedAt });
  });
});

describe('checking listed subscriptions', () => {
  it('starts manual checks across types and rejects unknown types with subscription_not_found', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    w.sources.fake2.addFeed('g', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    await w.subscribe('fake2', 'g');

    await expect(w.services.startChecks([{ type: 'rss', id: 'missing' }]))
      .rejects.toMatchObject({ code: 'subscription_not_found' });

    w.advance(MINUTE);
    const submissions = await w.services.startChecks([{ type: 'fake', id: 'f' }, { type: 'fake2', id: 'g' }]);
    expect(submissions).toMatchObject([
      { job: { source: { type: 'fake', id: 'f' }, scope: { trigger: 'manual' } } },
      { job: { source: { type: 'fake2', id: 'g' }, scope: { trigger: 'manual' } } },
    ]);
    await Promise.all(submissions.map(({ job }) => w.jobs.whenSettled(job.id)));
  });

  it('refuses a request across types with a paused subscription before any job starts', async () => {
    const w = await world();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    w.sources.fake2.addFeed('g', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    await w.subscribe('fake2', 'g');
    await w.services.of('fake2')!.setEnabled('g', false);
    const before = dispatchTimes(await w.record('fake', 'f'));
    const jobs = w.jobs.list({ state: 'all', limit: 100 }).jobs.length;

    w.advance(MINUTE);
    await expect(w.services.startChecks([{ type: 'fake', id: 'f' }, { type: 'fake2', id: 'g' }]))
      .rejects.toMatchObject({ code: 'subscription_paused' });
    await expect(w.services.startChecks([{ type: 'fake', id: 'f' }, { type: 'fake2', id: 'missing' }]))
      .rejects.toMatchObject({ code: 'subscription_not_found' });
    expect(w.jobs.list({ state: 'all', limit: 100 }).jobs).toHaveLength(jobs);
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual(before);
  });
});
