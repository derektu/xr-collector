// Broken, subscriptions miscount failures across types, fail to auto-pause, lose dispatch timestamps on restart, or partially start cross-type checks.
import { afterEach, describe, expect, it } from 'vitest';
import { openJobRecords } from '../../../src/app/runtime/job-records.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { SubscriptionServices } from '../../../src/domain/subscriptions/subscription-services.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import { memoryCatalogVault } from '../../support/document-vault-stubs.js';
import { createFakePlugin, FAKE, FAKE2, FakeSource } from '../../support/fake-source-plugin.js';
import { TestResources, waitForJobSettled } from '../../support/job-harness.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { recordingLog } from '../../support/log.js';
import { productSourcesWith } from '../../support/product-sources.js';
import { attachSubscriptionCoordinator } from '../../support/subscription-harness.js';
import { stoppedTimers } from '../../support/timers.js';
import { eventually } from '../../support/wait.js';

const SOURCES = productSourcesWith(FAKE, FAKE2);
const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

type FakeType = 'fake' | 'fake2';

async function createWorld(options: {
  persistentJobs?: boolean;
  onAutoPaused?: (type: FakeType, subscription: SubscriptionRecord) => void | Promise<void>;
} = {}) {
  const root = await resources.tempDir('xr-subscription-rules-');
  const jobsDirectory = options.persistentJobs ? await resources.tempDir('xr-subscription-rules-jobs-') : null;
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const sources = { fake: new FakeSource('fake'), fake2: new FakeSource('fake2') };
  resources.onDispose(() => {
    for (const source of Object.values(sources)) {
      source.held.clear();
      for (const id of source.holds.running()) source.release(id);
    }
  });
  const plugins = [createFakePlugin(FAKE, sources.fake), createFakePlugin(FAKE2, sources.fake2)];
  const log = recordingLog();

  const build = async () => {
    const records = resources.trackStore(
      jobsDirectory
        ? await openJobRecords(jobsDirectory, SOURCES, { log: recordingLog(), now })
        : memoryJobRecords(SOURCES, { log: recordingLog(), now }),
    );
    const store = records.jobs;
    const documents = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now }), undefined, { log: recordingLog() });
    const stores = {
      fake: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now }),
      fake2: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake2', { now }),
    };
    const jobs = resources.track(createJobManager({
      log: recordingLog(),
      sources: SOURCES,
      vaultPath: root,
      vaultId: 'vault-id',
      store,
      plugins,
      documents,
      now,
      limits: { discovery: 1, capture: 1 },
      retry: { maxAttempts: 1 },
      timers: stoppedTimers,
    }));
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
    const service = (type: FakeType) => {
      const plugin = plugins.find((candidate) => candidate.id === type)!;
      const coordinator = attachSubscriptionCoordinator({
        type,
        sources: SOURCES,
        store: stores[type],
        jobs,
        documents,
        plugin,
        recordEvent,
        log,
        now,
        ...(options.onAutoPaused ? { onAutoPaused: (subscription: SubscriptionRecord) => options.onAutoPaused!(type, subscription) } : {}),
      });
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
    return { records, store, jobs, services, stores };
  };

  let current = await build();

  return {
    clock,
    sources,
    log,
    async events() {
      return (await current.records.views.query({ limit: 200 }, { vaultPath: root })).events;
    },
    get jobs() { return current.jobs; },
    get services() { return current.services; },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
    async record(type: FakeType, id: string): Promise<SubscriptionRecord> {
      return (await current.stores[type].list()).find((record) => record.id === id)!;
    },
    async patch(type: FakeType, id: string, patch: Partial<SubscriptionRecord>): Promise<void> {
      await current.stores[type].updateWith(() => new Map([[id, patch]]));
    },
    async subscribe(type: FakeType, id: string, settings?: Record<string, number>): Promise<JobView> {
      const added = await waitForJobSettled(current.jobs, (await current.services.of(type)!.add(`https://${type}.example/feed/${id}`, settings)).job.id);
      expect(added.result).toMatchObject({ outcome: 'created' });
      return waitForJobSettled(current.jobs, createdSubscription(added).followUpJobId);
    },
    async checkNow(type: FakeType, id: string): Promise<JobView> {
      const [submission] = await current.services.of(type)!.startRun({ trigger: 'manual', subscriptionIds: [id] });
      return waitForJobSettled(current.jobs, submission!.job.id);
    },
    async crash(): Promise<void> {
      await current.store.flush();
      await current.records.close();
      current = await build();
      await current.jobs.resume();
    },
  };
}

const itemsOf = (job: JobView) => job.items!.map((item) => [item.sourceId, item.outcome === 'skipped' ? item.skipReason : item.outcome]);

const dispatchTimes = (record: SubscriptionRecord) => ({
  lastDispatchedAt: record.lastDispatchedAt,
  nextCheckAt: record.nextCheckAt,
  lastCheckedAt: record.lastCheckedAt,
});

describe('failed items across checks', () => {
  it('records failures, skips permanently failed or thrice-failed items with warning, and finds nothing new once only skipped items remain', async () => {
    const w = await createWorld();
    const [, thrice, gone] = w.sources.fake.addFeed('f', w.clock.now, [1, 2, 3]);
    w.sources.fake.fail(
      thrice!,
      new CollectorError('capture_failed', '收集失敗。'),
      new CollectorError('capture_failed', '收集失敗。'),
      new CollectorError('capture_failed', '收集失敗。'),
    );
    w.sources.fake.fail(gone!, new CollectorError('video_unavailable', '文章不存在。'));

    await w.subscribe('fake', 'f');
    expect((await w.record('fake', 'f')).failures).toEqual([
      expect.objectContaining({ key: thrice, attempts: 1, skipped: false, url: null }),
      expect.objectContaining({ key: gone, attempts: 1, errorCode: 'video_unavailable', skipped: true, url: null }),
    ]);

    const capturesBefore = w.sources.fake.captures.length;
    await w.checkNow('fake', 'f');
    await w.checkNow('fake', 'f');
    expect(w.sources.fake.captures.slice(capturesBefore)).toEqual([thrice, thrice]);
    expect((await w.events()).find((event) => event.eventType === 'subscription.item_skipped' && event.attempt === 3))
      .toMatchObject({ severity: 'warning', errorCode: 'capture_failed', outcome: 'skipped', attempt: 3 });

    const fourth = await w.checkNow('fake', 'f');
    expect(w.sources.fake.captures).toHaveLength(capturesBefore + 2);
    expect(fourth.result).toMatchObject({ outcome: 'empty' });
  });

  it('forgets a failed item once it is collected again, and once it leaves the collection range', async () => {
    const w = await createWorld();
    const [recovers, leaves] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.fail(recovers!, new CollectorError('capture_failed', '收集失敗。'));
    w.sources.fake.fail(leaves!, new CollectorError('capture_failed', '收集失敗。'), new CollectorError('capture_failed', '收集失敗。'));
    await w.subscribe('fake', 'f');
    expect((await w.record('fake', 'f')).failures?.map((entry) => entry.key)).toEqual([recovers, leaves]);

    const feed = w.sources.fake.feed('f');
    const added = [1, 2, 3, 4].map((index) => ({
      key: `new-${index}`,
      title: `新的 ${index}`,
      publishedAt: new Date(w.clock.now.getTime() - index * MINUTE).toISOString(),
    }));
    feed.items.unshift(...added);

    const capturesBefore = w.sources.fake.captures.length;
    await w.checkNow('fake', 'f');
    const recaptured = w.sources.fake.captures.slice(capturesBefore);
    expect(recaptured).toContain(recovers);
    expect(recaptured).not.toContain(leaves);
    expect((await w.record('fake', 'f')).failures).toBeUndefined();
  });

  it('counts no attempt and emits no item_failed event when an item fails due to login_needed', async () => {
    const w = await createWorld();
    const [signIn, ok] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.fail(signIn!, new CollectorError('login_needed', '需要重新登入。'));
    const first = await w.subscribe('fake', 'f');
    expect(itemsOf(first)).toEqual([[signIn, null], [ok, 'created']]);
    expect((await w.record('fake', 'f')).failures).toBeUndefined();
    const eventTypes = (await w.events()).map((event) => event.eventType);
    expect(eventTypes).not.toContain('subscription.item_failed');
    expect(eventTypes).not.toContain('subscription.item_skipped');
  });

  it('keeps a skipped item in the newest N without taking an older one, and keeps two source types apart', async () => {
    const w = await createWorld();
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

  it('completes a check whose items all fail without an error status, and fails a check whose listing fails', async () => {
    const w = await createWorld();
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

describe('dispatch and check timestamps', () => {
  it('keeps dispatch times when an interrupted check resumes after a restart, and records lastCheckedAt when it ends', async () => {
    const w = await createWorld({ persistentJobs: true });
    const [held, queued] = w.sources.fake.addFeed('f', w.clock.now, [1, 2]);
    w.sources.fake.held.add(held!);
    const added = await waitForJobSettled(w.jobs, (await w.services.of('fake')!.add('https://fake.example/feed/f')).job.id);
    const check = createdSubscription(added).followUpJobId;
    await w.sources.fake.holds.reach([held!]);
    const before = dispatchTimes(await w.record('fake', 'f'));
    expect(before.lastCheckedAt).toBeNull();

    w.sources.fake.held.delete(held!);
    w.advance(10 * MINUTE);
    await w.crash();
    const resumed = await waitForJobSettled(w.jobs, check);
    expect(resumed.result).toMatchObject({ outcome: 'created' });
    expect(resumed.items?.map((item) => item.sourceId)).toEqual([held, queued]);
    expect(dispatchTimes(await w.record('fake', 'f'))).toEqual({ ...before, lastCheckedAt: resumed.finishedAt });
  });

  it('records lastCheckedAt when the last item ends, and preserves a later timestamp', async () => {
    const w = await createWorld();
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
    const second = await waitForJobSettled(w.jobs, accepted!.job.id);
    expect(second.finishedAt).toBe(w.clock.now.toISOString());
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(second.finishedAt);

    const later = new Date(w.clock.now.getTime() + 60 * MINUTE).toISOString();
    await w.patch('fake', 'f', { lastCheckedAt: later });
    await w.checkNow('fake', 'f');
    expect((await w.record('fake', 'f')).lastCheckedAt).toBe(later);
  });
});

describe('consecutive check failures and auto-pause', () => {
  const gone = () => new CollectorError('feed_gone', '這個動態已不存在。');

  it('counts consecutive check failures without listing them in failed jobs, and clears them on success', async () => {
    const w = await createWorld();
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    const service = w.services.of('fake')!;

    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(gone());
    const first = await w.checkNow('fake', 'f');
    expect(first.state).toBe('failed');
    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(gone());
    const second = await w.checkNow('fake', 'f');
    expect(await w.record('fake', 'f')).toMatchObject({
      lastCheckedAt: second.finishedAt,
      checkFailures: { count: 2, since: first.finishedAt, error: { code: 'feed_gone' } },
    });
    expect((await service.listSubscriptions())[0]).toMatchObject({
      status: 'error',
      lastError: { code: 'feed_gone' },
      checkFailures: { count: 2 },
      autoPausedAt: null,
      checkStatus: { state: 'failing', failures: 2 },
    });
    expect((await w.jobs.overview()).failed.map((entry) => entry.jobId)).not.toContain(second.id);

    w.advance(10 * MINUTE);
    const success = await w.checkNow('fake', 'f');
    expect(success.state).toBe('completed');
    expect(await w.record('fake', 'f')).toMatchObject({ checkFailures: null, lastCheckedAt: success.finishedAt });
    expect((await service.listSubscriptions())[0]).toMatchObject({ status: 'tracking', lastError: null, checkFailures: null });
  });

  it('does not count login_needed, a pause-stopped check, or rate_limited toward consecutive failures', async () => {
    const w = await createWorld();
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
    const stopped = await waitForJobSettled(w.jobs, accepted!.job.id);
    expect(stopped.state).toBe('completed');
    expect(await w.record('fake', 'f')).toMatchObject({ lastCheckedAt: stopped.finishedAt, checkFailures: { count: 1 } });

    w.sources.fake.listFailures.push(gone());
    const resumed = await w.services.of('fake')!.setEnabled('f', true);
    expect(await waitForJobSettled(w.jobs, resumed.submission!.job.id)).toMatchObject({ state: 'failed' });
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

  it('auto-pauses even when notification fails, logs a warning, refuses checks while paused, and clears state on resume', async () => {
    const autoPauses: Array<{ type: FakeType; subscription: SubscriptionRecord }> = [];
    const w = await createWorld({
      onAutoPaused: async (type, subscription) => {
        autoPauses.push({ type, subscription });
        throw new Error('system notification failed');
      },
    });
    w.sources.fake.addFeed('f', w.clock.now, [1]);
    await w.subscribe('fake', 'f');
    const service = w.services.of('fake')!;

    await w.patch('fake', 'f', {
      checkFailures: { count: 4, since: new Date(w.clock.now.getTime() - DAY).toISOString(), error: { code: 'feed_gone', message: '這個動態已不存在。' } },
    });
    w.advance(10 * MINUTE);
    w.sources.fake.listFailures.push(gone());
    const fifth = await w.checkNow('fake', 'f');

    expect(await w.record('fake', 'f')).toMatchObject({
      enabled: false,
      nextCheckAt: null,
      autoPausedAt: fifth.finishedAt,
      checkFailures: { count: 5 },
    });
    expect((await service.listSubscriptions())[0]).toMatchObject({
      status: 'paused',
      autoPausedAt: fifth.finishedAt,
      checkStatus: { state: 'auto_paused', failures: 5 },
    });
    expect((await w.events()).filter((event) => event.eventType === 'subscription.auto_paused'))
      .toEqual([expect.objectContaining({ severity: 'warning', subscriptionId: 'f', errorCode: 'feed_gone' })]);
    expect(autoPauses).toEqual([{
      type: 'fake',
      subscription: expect.objectContaining({ id: 'f', enabled: false, autoPausedAt: fifth.finishedAt, checkFailures: expect.objectContaining({ count: 5 }) }),
    }]);
    expect(w.log.records).toEqual([expect.objectContaining({
      level: 'warn',
      message: 'Unable to send auto-pause notification',
      error: expect.objectContaining({ message: 'system notification failed' }),
    })]);
    await expect(service.startRun({ trigger: 'manual', subscriptionIds: ['f'] })).rejects.toMatchObject({ code: 'subscription_paused' });

    const resumed = await service.setEnabled('f', true);
    expect(resumed.subscription.checkFailures).toBeNull();
    expect(resumed.subscription.autoPausedAt).toBeNull();
    const check = await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    expect(check).toMatchObject({ state: 'completed', scope: { trigger: 'resume' } });
    expect(await w.record('fake', 'f')).toMatchObject({ enabled: true, lastCheckedAt: check.finishedAt });
  });
});

describe('SubscriptionServices.startChecks across types', () => {
  it('starts manual checks across types and rejects unknown types with subscription_not_found', async () => {
    const w = await createWorld();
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
    await Promise.all(submissions.map(({ job }) => waitForJobSettled(w.jobs, job.id)));
  });

  it('refuses a cross-type request containing a paused or missing subscription before any job starts', async () => {
    const w = await createWorld();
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
