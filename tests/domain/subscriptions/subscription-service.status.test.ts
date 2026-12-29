// Broken, the subscription list does not say what each subscription is doing now.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PacingEvent, Pacing } from '../../../src/domain/pacing/pacing-gate.js';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { JobView, PacingStatus } from '../../../src/shared/jobs/job-types.js';
import { workStatus } from '../../../src/shared/jobs/work-status.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { MemoryDocuments, SyntheticYouTube } from '../../support/synthetic-youtube.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { eventually } from '../../support/wait.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { stoppedTimers } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const MINUTE = 60_000;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

class ScriptedPacing implements Pacing {
  readonly group = 'youtube';
  private listener: ((event: PacingEvent) => void) | null = null;
  private until: string | null = null;
  status(): PacingStatus {
    return this.until
      ? { state: 'cooldown', cooldownUntil: this.until, level: 1, waitRangeMs: { min: 0, max: 0 } }
      : { state: 'idle', level: 0, waitRangeMs: { min: 0, max: 0 } };
  }
  subscribe(listener: (event: PacingEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = null; };
  }
  async close(): Promise<void> {}
  limit(until: string): void {
    this.until = until;
    this.listener?.({ type: 'rate_limited', until, level: 1 });
  }
}

async function world(options: { maxAttempts?: number; capture?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscription-status-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const source = new SyntheticYouTube();
  const documents = new MemoryDocuments(now);
  const documentService = new DocumentService(documents, undefined, { log: recordingLog() });
  const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
  const pacing = new ScriptedPacing();
  let autoCheck = true;
  const store = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now }).jobs;
  const plugin = youtubePlugin(source);
  const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: root, vaultId: 'vault-id', store, plugins: [plugin], documents: documentService,
    now, pacing: [pacing],
    limits: { discovery: 1, capture: options.capture ?? 4 },
    retry: { maxAttempts: options.maxAttempts ?? 1, delaysMs: [5 * MINUTE] },
    timers: stoppedTimers,
  });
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
    autoCollection: async () => autoCheck, resolveTarget: (url) => source.resolveChannel(url), documents: documentService, deleteDocument: (id) => documentService.delete(id), now,
  });
  const subscribe = async (name: string): Promise<{ id: string; first: JobView }> => {
    const added = await jobs.whenSettled((await channels.add(`@${name}`)).job.id);
    const { subscriptionId, followUpJobId } = createdSubscription(added);
    return { id: subscriptionId, first: await jobs.whenSettled(followUpJobId) };
  };
  const status = async (id: string) => (await channels.listSubscriptions()).find((subscription) => subscription.id === id)!.checkStatus;
  return {
    clock, source, jobs, channels, channelStore, pacing, subscribe, status,
    setAutoCheck(value: boolean) { autoCheck = value; },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
  };
}

describe('subscription check status computed by the service (N75-T5)', () => {
  it('shows the next check after a check, paused while paused, and auto check off only for enabled ones', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    w.source.publish(alpha, 'a', w.clock.now, [1]);
    await w.subscribe('alpha');
    await w.subscribe('beta');
    const next = (await w.channelStore.list()).find((channel) => channel.id === alpha)!.nextCheckAt;

    expect(await w.status(alpha)).toEqual({ state: 'scheduled', nextCheckAt: next });
    await w.channels.setEnabled(beta, false);
    expect(await w.status(beta)).toEqual({ state: 'paused' });

    w.setAutoCheck(false);
    expect(await w.status(alpha)).toEqual({ state: 'auto_check_off' });
    expect(await w.status(beta)).toEqual({ state: 'paused' });
  });

  it('shows downloading with item progress while a check collects', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    const videos = w.source.publish(alpha, 'a', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await w.jobs.whenSettled((await w.channels.add('@alpha')).job.id);
    await w.source.holds.count(3);
    expect(await w.status(alpha)).toEqual({ state: 'downloading', done: 0, total: 3 });

    w.source.release(videos[0]!);
    await eventually(async () => expect(await w.status(alpha)).toEqual({ state: 'downloading', done: 1, total: 3 }));
    w.source.release(videos[1]!);
    w.source.release(videos[2]!);
    await w.jobs.whenSettled(createdSubscription(added).followUpJobId);
    expect((await w.status(alpha)).state).toBe('scheduled');
  });

  it('shows queued for a check behind another subscription and checking once its discovery starts', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    await w.subscribe('alpha');
    await w.subscribe('beta');
    let release!: () => void;
    w.source.holdDiscovery = new Promise<void>((resolve) => { release = resolve; });
    const submissions = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.source.listingRequests.at(-1)?.channelId).toBe(alpha));

    expect(await w.status(alpha)).toEqual({ state: 'checking' });
    expect(await w.status(beta)).toEqual({ state: 'queued' });
    release();
    w.source.holdDiscovery = null;
    await Promise.all(submissions.map(({ job }) => w.jobs.whenSettled(job.id)));
  });

  it('shows queued while a YouTube cooldown holds a check that has not started', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    await w.subscribe('alpha');
    w.pacing.limit(new Date(w.clock.now.getTime() + 10 * MINUTE).toISOString());
    await w.channels.startRun({ trigger: 'manual', subscriptionIds: [alpha] });

    expect(await w.status(alpha)).toEqual({ state: 'queued' });
  });

  it('shows the retry while every video left waits for one, and a failed video leaves the status alone', async () => {
    const w = await world({ maxAttempts: 2 });
    const alpha = w.source.addChannel('alpha');
    const [failing, fine] = w.source.publish(alpha, 'a', w.clock.now, [1, 2]);
    w.source.failures.set(failing!, new CollectorError('network_error', '無法連線到 YouTube。'));
    const added = await w.jobs.whenSettled((await w.channels.add('@alpha')).job.id);
    const check = createdSubscription(added).followUpJobId;
    await eventually(() => expect(w.jobs.get(check).items?.find((item) => item.sourceId === fine)?.state).toBe('completed'));
    await eventually(() => expect(w.jobs.get(check).items?.find((item) => item.sourceId === failing)?.retry?.nextAttemptAt).toBeTruthy());

    const retry = w.jobs.get(check).items!.find((item) => item.sourceId === failing)!.retry!;
    expect(await w.status(alpha)).toEqual({
      state: 'retrying', at: retry.nextAttemptAt, cause: { reason: 'failed', error: retry.lastError, attempt: 2, maxAttempts: 2 },
    });
  });

  it('keeps showing the next check after a video failed for good', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    const [failing] = w.source.publish(alpha, 'a', w.clock.now, [1, 2]);
    w.source.failures.set(failing!, new CollectorError('video_unavailable', '影片不存在。'));
    const { first } = await w.subscribe('alpha');

    expect(first.progress).toMatchObject({ failed: 1 });
    expect((await w.status(alpha)).state).toBe('scheduled');
  });

  it('shows queued when a check came due and was not dispatched, and the failures with the next check after a failed check', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha');
    await w.subscribe('alpha');
    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    const failed = await w.jobs.whenSettled((await w.channels.startRun({ trigger: 'manual', subscriptionIds: [alpha] }))[0]!.job.id);
    expect(failed.state).toBe('failed');
    const subscription = (await w.channels.listSubscriptions())[0]!;
    expect(subscription).toMatchObject({
      status: 'error', lastError: { code: 'network_error' },
      checkFailures: { count: 1, since: failed.finishedAt, error: { code: 'network_error' } },
      checkStatus: { state: 'failing', failures: 1, nextCheckAt: subscription.nextCheckAt },
    });

    w.advance(31 * MINUTE);
    expect(await w.status(alpha)).toEqual({ state: 'queued' });
  });

  it('never shows queued again for a started check while its videos wait for the capture slot another subscription holds (#108)', async () => {
    const w = await world({ capture: 1 });
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    const alphaVideos = w.source.publish(alpha, 'a', w.clock.now, [1, 2]);
    const betaVideos = w.source.publish(beta, 'b', w.clock.now, [1]);
    w.source.holdCaptures = true;
    const first = await w.jobs.whenSettled((await w.channels.add('@alpha')).job.id);
    const second = await w.jobs.whenSettled((await w.channels.add('@beta')).job.id);
    const betaCheck = createdSubscription(second).followUpJobId;
    await eventually(() => expect(w.jobs.get(betaCheck).items).toHaveLength(1));
    expect(w.source.holds.running()).toEqual([alphaVideos[0]]);

    expect((await w.status(beta)).state).not.toBe('queued');
    const overview = await w.jobs.overview();
    expect(overview.running.map((entry) => entry.jobId)).toContain(betaCheck);
    expect(overview.queued.map((entry) => entry.jobId)).not.toContain(betaCheck);

    w.source.release(alphaVideos[0]!);
    await w.source.holds.reach([alphaVideos[1]!]);
    expect((await w.status(beta)).state).not.toBe('queued');
    w.source.release(alphaVideos[1]!);
    await w.source.holds.reach([betaVideos[0]!]);
    w.source.release(betaVideos[0]!);
    await w.jobs.whenSettled(createdSubscription(first).followUpJobId);
    await w.jobs.whenSettled(betaCheck);
  });

  it('keeps a started job that waits in line again, such as after a restart, out of queued, and reads its own wait as retrying', () => {
    const at = '2026-10-15T04:00:00.000Z';
    const requeued: JobView = {
      id: 'j', kind: 'youtube.channel', state: 'queued', phase: 'discover', vaultPath: '/vault', vaultId: 'vault-id', parentId: null,
      source: { type: 'youtube', id: 'UC1', url: 'https://www.youtube.com/channel/UC1', title: 'A', publisher: null },
      createdAt: at, startedAt: at, finishedAt: null, updatedAt: at, progress: null, scope: null, publishedNotBefore: null, documentStatus: null,
      items: null, result: null, error: null, retry: null, wait: null, recovery: null, retryOf: null, dismissedAt: null, retriedBy: null,
    };
    expect(workStatus(PRODUCT_SOURCES, requeued)).toEqual({ state: 'checking' });
    expect(workStatus(PRODUCT_SOURCES, { ...requeued, startedAt: null })).toEqual({ state: 'queued' });
    const later = '2026-10-15T05:00:00.000Z';
    expect(workStatus(PRODUCT_SOURCES, { ...requeued, wait: { reason: 'rate_limited', until: later } }))
      .toEqual({ state: 'retrying', at: later, cause: { reason: 'rate_limited' } });
    expect(workStatus(PRODUCT_SOURCES, { ...requeued, state: 'running', kind: 'youtube.channel-add', phase: 'resolve' })).toEqual({ state: 'checking' });
  });

  it('keeps the previous error across a later interrupted job and clears lastError while paused', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    await w.subscribe('alpha');

    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    await w.jobs.whenSettled((await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] }))[0]!.job.id);

    const release = await w.jobs.hold();
    const [interrupted] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] });
    await w.jobs.close('服務停止時工作尚未完成。', 'shutdown');
    release();
    expect(w.jobs.get(interrupted!.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({ status: 'error', lastError: { code: 'network_error' } });

    await w.channels.setEnabled(id, false);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({ status: 'paused', lastError: null });
  });
});
