// Broken, a subscription collects the wrong videos, or a pause or removal does not hold after a restart.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { DEFAULT_POLICY, type CollectionPolicy } from '../../../src/domain/sources/youtube/settings.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { openJobRecords } from '../../../src/app/runtime/job-records.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { MemoryDocuments, SyntheticYouTube, syntheticChannelId } from '../../support/synthetic-youtube.js';
import { readEventFiles } from '../../support/event-files.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { transcriptDocument } from '../../support/youtube-documents.js';
import { eventually } from '../../support/wait.js';
import { everyDocument, memoryCatalogVault } from '../../support/document-vault-stubs.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { recordingLog } from '../../support/log.js';

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const originalZone = process.env.TZ;
const roots: string[] = [];

beforeEach(() => { process.env.TZ = 'Asia/Taipei'; });
afterEach(async () => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function world(options: {
  capture?: number;
  discovery?: number;
  maxQueued?: number;
  jobsDirectory?: string;
  failDeleting?: (id: string) => boolean;
  realVault?: boolean;
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscriptions-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const policy: CollectionPolicy = { ...DEFAULT_POLICY };
  const source = new SyntheticYouTube();
  const memoryDocuments = new MemoryDocuments(now);
  const documents: DocumentVault = options.realVault
    ? memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now })
    : memoryDocuments;
  const records = options.jobsDirectory ? await openJobRecords(options.jobsDirectory, PRODUCT_SOURCES, { log: recordingLog(), now }) : memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now });
  const store = records.jobs;
  const build = () => {
    const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    const documentService = new DocumentService(documents, undefined, { log: recordingLog() });
    const plugin = youtubePlugin(source);
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
    const jobs: JobManager = createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: root, vaultId: 'vault-id', store, plugins: [plugin], documents: documentService, now,
      limits: { discovery: options.discovery ?? 1, capture: options.capture ?? 4, ...(options.maxQueued ? { maxQueued: options.maxQueued } : {}) },
      retry: { maxAttempts: 1 },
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
      autoCollection: async () => true, resolveTarget: (url) => source.resolveChannel(url), documents: documentService,
      deleteDocument: async (id) => {
        if (options.failDeleting?.(id)) throw new Error('disk error');
        return documentService.delete(id);
      }, now,
    });
    return { channelStore, jobs, channels, documentService };
  };
  let services = build();
  return {
    root, clock, policy, source, documents: memoryDocuments, store, records,
    get documentService() { return services.documentService; },
    get jobs() { return services.jobs; },
    get channels() { return services.channels; },
    get channelStore() { return services.channelStore; },
    async restart() {
      await services.jobs.close();
      services = build();
    },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function subscribe(w: World, name: string): Promise<JobView> {
  const added = await w.jobs.whenSettled((await w.channels.add(`@${name}`, { ...w.policy })).job.id);
  expect(added.result).toMatchObject({ outcome: 'created' });
  return w.jobs.whenSettled(createdSubscription(added).followUpJobId);
}

async function settleAll(w: World, submissions: { job: JobView }[]): Promise<JobView[]> {
  return Promise.all(submissions.map(({ job }) => w.jobs.whenSettled(job.id)));
}

function collectedIds(w: World): string[] {
  return [...w.documents.documents.keys()].sort();
}

describe('first subscription (S-T3)', () => {
  it('collects the newest uncollected videos published within the Global range, at most the Global count', async () => {
    const w = await world();
    const id = w.source.addChannel('first');
    const ids = w.source.publish(id, 'f', w.clock.now, Array.from({ length: 30 }, (_, index) => 1 + 3 * index));
    w.source.channels.get(id)!.videos.unshift({ id: 'premiere000', publishedAt: '2026-10-20T00:00:00.000Z', upcoming: true });
    for (const existing of [ids[1]!, ids[3]!]) await w.documents.add(transcriptDocument((await w.source.capture({ videoId: existing, canonicalUrl: `https://www.youtube.com/watch?v=${existing}` }))));
    w.source.captures.length = 0;

    const first = await subscribe(w, 'first');
    expect(first.scope).toEqual({ trigger: 'subscribe' });
    expect(w.jobs.get(first.items![0]!.jobId!).publishedNotBefore).toBe('2026-09-15T04:00:00.000Z');
    expect(first.items!.map((item) => item.sourceId)).toEqual([ids[0], ids[2], ...ids.slice(4, 10)]);
    expect(first).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 8, created: 8 } });
    expect(w.source.captures).not.toContain('premiere000');
  });

  it('skips before downloading subtitles a video whose listing age is in range but whose exact date is not', async () => {
    const w = await world();
    const id = w.source.addChannel('approx');
    const [inside, borderline] = w.source.publish(id, 'x', w.clock.now, [2, 45]);
    w.source.channels.get(id)!.videos[1]!.listedAt = new Date(w.clock.now.getTime() - 25 * DAY).toISOString();

    const first = await subscribe(w, 'approx');
    expect(first.items).toEqual([
      expect.objectContaining({ sourceId: inside, outcome: 'created' }),
      expect.objectContaining({ sourceId: borderline, state: 'completed', outcome: 'skipped', skipReason: 'out_of_range' }),
    ]);
    expect(first.progress).toMatchObject({ created: 1, skipped: 1, failed: 0 });
    expect(collectedIds(w)).toEqual([inside]);
    const skippedJobId = first.items!.find((item) => item.sourceId === borderline)!.jobId!;
    expect((await w.records.views.query({ jobId: skippedJobId, eventType: ['job.completed'] }, { vaultPath: w.root })).events[0])
      .toMatchObject({ severity: 'debug', outcome: 'skipped' });

    expect((await w.channelStore.list())[0]!.outOfRange).toEqual([{ key: borderline, before: '2026-09-15T04:00:00.000Z' }]);
    w.advance(HOUR);
    const [next] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(next).toMatchObject({ state: 'completed', result: { outcome: 'empty' }, items: [] });
    expect(w.jobs.list({ state: 'all', limit: 100 }).jobs.filter((job) => job.kind === 'youtube.video')).toHaveLength(0);

    await w.channels.updateSettings(id, { backfillDays: 60 });
    w.advance(HOUR);
    const [wider] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(wider!.items).toEqual([expect.objectContaining({ sourceId: borderline, outcome: 'created' })]);
    expect((await w.channelStore.list())[0]!.outOfRange).toEqual([{ key: borderline, before: '2026-09-15T04:00:00.000Z' }]);

    w.source.channels.get(id)!.videos.splice(1, 1);
    w.advance(HOUR);
    await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect((await w.channelStore.list())[0]!.outOfRange).toBeUndefined();
  });

  it('leaves an existing subscription as it is and starts no collection', async () => {
    const w = await world();
    const id = w.source.addChannel('again');
    w.source.publish(id, 'g', w.clock.now, [1]);
    await subscribe(w, 'again');
    await w.channels.setEnabled(id, false);
    const repeated = await w.jobs.whenSettled((await w.channels.add('@again')).job.id);
    expect(repeated.result).toEqual({ kind: 'add', outcome: 'existing', subscriptionId: id });
    expect((await w.channelStore.list())[0]).toMatchObject({ enabled: false });
  });
});

describe('checks after the first (R-07, R-09)', () => {
  it('joins the active job when a check overlaps it, then finds what was published meanwhile', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('overlap');
    w.source.publish(id, 'a', w.clock.now, [1]);
    await subscribe(w, 'overlap');

    w.advance(30 * 60_000);
    w.source.holdCaptures = true;
    const firstNew = w.source.publish(id, 'b', w.clock.now, [0.01]);
    const [running] = await w.channels.startRun({ trigger: 'scheduled' });
    await w.source.holds.reach(firstNew);

    w.advance(30 * 60_000);
    const meanwhile = w.source.publish(id, 'c', w.clock.now, [0.001], 10);
    const [manual] = await w.channels.startRun({ trigger: 'manual' });
    const [scheduled] = await w.channels.startRun({ trigger: 'scheduled' });
    expect(manual).toMatchObject({ deduplicated: true, job: { id: running!.job.id } });
    expect(scheduled).toMatchObject({ deduplicated: true, job: { id: running!.job.id } });

    w.source.holdCaptures = false;
    w.source.release(firstNew[0]!);
    expect((await w.jobs.whenSettled(running!.job.id)).items!.map((item) => item.sourceId)).toEqual(firstNew);
    w.advance(30 * 60_000);
    const [next] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(next!.items!.map((item) => item.sourceId)).toEqual(meanwhile);
    expect(w.source.captures.filter((video) => video === firstNew[0])).toHaveLength(1);
  });

  it('tries a failed video again at the next check while it is still a candidate', async () => {
    const w = await world();
    const id = w.source.addChannel('retrying');
    const [fresh, other] = w.source.publish(id, 'f', w.clock.now, [0.1, 1]);
    w.source.failures.set(fresh!, new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。'));
    const first = await subscribe(w, 'retrying');
    expect(first.items!.map((item) => [item.sourceId, item.state])).toEqual([[fresh, 'failed'], [other, 'completed']]);

    w.source.failures.clear();
    w.advance(30 * 60_000);
    const [next] = await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    expect(next!.items!.map((item) => [item.sourceId, item.outcome])).toEqual([[fresh, 'created']]);
  });

  it('warns when a repeatedly failed subscription item is finally skipped', async () => {
    const w = await world();
    const id = w.source.addChannel('stopped-item');
    const [fresh] = w.source.publish(id, 's', w.clock.now, [0.1]);
    w.source.failures.set(fresh!, new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。'));
    await subscribe(w, 'stopped-item');
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      w.advance(30 * 60_000);
      await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    }
    expect((await w.records.views.query({ eventType: ['subscription.item_skipped'] }, { vaultPath: w.root })).events[0])
      .toMatchObject({ severity: 'warning', errorCode: 'no_subtitles', outcome: 'skipped', attempt: 3 });
  });
});

describe('full queue', () => {
  it('fails the videos that could not be queued, and the next check finds them again', async () => {
    const w = await world({ capture: 1, maxQueued: 3 });
    const id = w.source.addChannel('crowded');
    const ids = w.source.publish(id, 'q', w.clock.now, [1, 2, 3, 4, 5]);
    w.source.holdCaptures = true;
    const first = w.jobs.whenSettled(createdSubscription(await w.jobs.whenSettled((await w.channels.add('@crowded')).job.id)).followUpJobId);
    await w.source.holds.reach([ids[0]!]);
    w.source.holdCaptures = false;
    for (const video of w.source.holds.running()) w.source.release(video);
    const settled = await first;
    expect(settled.items!.filter((item) => item.error?.code === 'queue_full')).toHaveLength(2);

    w.advance(30 * 60_000);
    await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' }));
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });
});

describe('every check follows the same rule (R-05)', () => {
  type Check = (w: World, id: string) => Promise<JobView>;
  const scheduled: Check = async (w) => (await settleAll(w, await w.channels.startRun({ trigger: 'scheduled' })))[0]!;
  const checks: Array<[string, Check]> = [
    ['a scheduled check', scheduled],
    ['an immediate check', async (w, id) => (await settleAll(w, await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] })))[0]!],
    ['a resume', async (w, id) => {
      await w.channels.setEnabled(id, false);
      return w.jobs.whenSettled((await w.channels.setEnabled(id, true)).submission!.job.id);
    }],
    ['a check after a long gap', async (w, id) => { w.advance(3 * DAY); return scheduled(w, id); }],
    ['a check after the service restarts', async (w, id) => { await w.restart(); return scheduled(w, id); }],
    ['a check after a failed one', async (w, id) => {
      w.source.discoveryFailure = new CollectorError('network_error', '網路連線失敗。');
      expect((await scheduled(w, id)).state).toBe('failed');
      w.source.discoveryFailure = null;
      w.advance(HOUR);
      return scheduled(w, id);
    }],
  ];

  async function prepared(w: World, id: string): Promise<string[]> {
    const ids = w.source.publish(id, 'v', w.clock.now, Array.from({ length: 12 }, (_, index) => 0.5 + index / 2));
    await w.documents.add(transcriptDocument(await w.source.capture({ videoId: ids[1]!, canonicalUrl: `https://www.youtube.com/watch?v=${ids[1]}` })));
    w.source.channels.get(id)!.videos.splice(3, 1);
    return ids.filter((_, index) => index !== 3);
  }

  it('collects the newest videos in range at the first subscription, leaving out the collected one', async () => {
    const w = await world();
    const id = w.source.addChannel('same');
    const ids = await prepared(w, id);
    const job = await subscribe(w, 'same');
    expect(job.items!.map((item) => item.sourceId)).toEqual([ids[0], ...ids.slice(2, 10)]);
  });

  it.each(checks)('collects the same videos at %s', async (_name, check) => {
    const w = await world();
    const id = w.source.addChannel('same');
    await subscribe(w, 'same');
    w.advance(HOUR);
    const ids = await prepared(w, id);
    const job = await check(w, id);
    expect(job.state).toBe('completed');
    expect(job.items!.map((item) => item.sourceId)).toEqual([ids[0], ...ids.slice(2, 10)]);
  });
});

describe('settings when discovery starts (S-T7, A3)', () => {
  it('uses the subscription settings in force when its queued check starts discovering', async () => {
    const w = await world();
    const blocker = w.source.addChannel('blocker');
    const id = w.source.addChannel('snapshot');
    w.source.publish(blocker, 'k', w.clock.now, [1]);
    await subscribe(w, 'blocker');
    await subscribe(w, 'snapshot');
    w.advance(HOUR);
    const ids = w.source.publish(id, 's', w.clock.now, Array.from({ length: 20 }, (_, index) => 1 + index));
    let release!: () => void;
    w.source.holdDiscovery = new Promise((resolve) => { release = resolve; });
    const [held] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [blocker] });
    await eventually(() => expect(w.jobs.get(held!.job.id).phase).toBe('discover'));
    const [queued] = await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] });
    expect(queued!.job.state).toBe('queued');

    await w.channels.updateSettings(id, { backfillDays: 7, backfillMaxItems: 5 });
    w.source.holdDiscovery = null;
    release();
    const check = await w.jobs.whenSettled(queued!.job.id);
    expect(check.items!.map((item) => item.sourceId)).toEqual(ids.slice(0, 5));
    expect(w.jobs.get(check.items![0]!.jobId!).publishedNotBefore).toBe('2026-10-08T05:00:00.000Z');
    await w.jobs.whenSettled(held!.job.id);
  });

  it('starts a subscription with the settings chosen when its channel-add job was accepted', async () => {
    const w = await world();
    const id = w.source.addChannel('chosen');
    w.source.publish(id, 'c', w.clock.now, Array.from({ length: 8 }, (_, index) => 1 + 3 * index));
    const added = await w.jobs.whenSettled((await w.channels.add('@chosen', { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' })).job.id);
    const first = await w.jobs.whenSettled(createdSubscription(added).followUpJobId);
    expect(first.scope).toEqual({ trigger: 'subscribe' });
    expect(first.progress).toMatchObject({ total: 5 });
    expect(w.jobs.get(first.items![0]!.jobId!).publishedNotBefore).toBe('2026-10-01T04:00:00.000Z');
    expect((await w.channelStore.list())[0]).toMatchObject({
      settings: { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'published' },
      lastDispatchedAt: '2026-10-15T04:00:00.000Z', nextCheckAt: '2026-10-15T05:00:00.000Z',
    });
    await expect(w.channels.add('@chosen', { intervalMinutes: 7 })).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('pause, resume and remove (S-T8, S-T9)', () => {
  it('skips a queued channel job when its subscription is paused', async () => {
    const w = await world();
    const blocker = w.source.addChannel('blocker');
    const target = w.source.addChannel('target');
    w.source.publish(blocker, 'k', w.clock.now, [1]);
    w.source.publish(target, 't', w.clock.now, [1]);
    await subscribe(w, 'blocker');
    await subscribe(w, 'target');
    w.advance(HOUR);
    let release!: () => void;
    w.source.holdDiscovery = new Promise((resolve) => { release = resolve; });
    const [first, second] = await w.channels.startRun({ trigger: 'scheduled' });
    expect(second!.job.state).toBe('queued');

    await w.channels.setEnabled(target, false);
    expect(await w.jobs.whenSettled(second!.job.id)).toMatchObject({
      state: 'completed', result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    w.source.holdDiscovery = null;
    release();
    await w.jobs.whenSettled(first!.job.id);
  });

  it('skips videos that have not started, lets a running capture finish, and discards a discovery that sees the pause', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('pausing');
    const ids = w.source.publish(id, 'p', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await w.jobs.whenSettled((await w.channels.add('@pausing')).job.id);
    const jobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.setEnabled(id, false);
    w.source.release(ids[0]!);
    const paused = await w.jobs.whenSettled(jobId);
    expect(paused.items!.map((item) => [item.sourceId, item.outcome, item.outcome === 'skipped' ? item.skipReason : undefined])).toEqual([
      [ids[0], 'created', undefined],
      [ids[1], 'skipped', 'subscription_paused'],
      [ids[2], 'skipped', 'subscription_paused'],
    ]);
    expect(collectedIds(w)).toEqual([ids[0]]);

    w.source.holdCaptures = false;
    await w.channels.updateSettings(id, { backfillDays: 7, backfillMaxItems: 5 });
    const resumed = await w.channels.setEnabled(id, true);
    expect(resumed.subscription).toMatchObject({ enabled: true, settings: { backfillDays: 7, backfillMaxItems: 5 } });
    const check = await w.jobs.whenSettled(resumed.submission!.job.id);
    expect(check).toMatchObject({ scope: { trigger: 'resume' } });
    expect(check.items!.map((item) => item.sourceId)).toEqual([ids[1], ids[2]]);

    let release!: () => void;
    w.source.holdDiscovery = new Promise((resolve) => { release = resolve; });
    w.advance(HOUR);
    const [during] = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.jobs.get(during!.job.id).phase).toBe('discover'));
    await w.channels.setEnabled(id, false);
    w.source.holdDiscovery = null;
    release();
    expect(await w.jobs.whenSettled(during!.job.id)).toMatchObject({ result: { outcome: 'skipped', skipReason: 'subscription_paused' }, items: null });
  });

  it('starts its own check when resumed while a video of the paused job is still capturing', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('quick');
    const ids = w.source.publish(id, 'u', w.clock.now, [1, 2, 3, 4]);
    w.source.holdCaptures = true;
    const added = await w.jobs.whenSettled((await w.channels.add('@quick')).job.id);
    const oldJobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    expect(resumed.submission).toMatchObject({ deduplicated: false, job: { scope: { trigger: 'resume' } } });
    expect(resumed.submission!.job.id).not.toBe(oldJobId);
    expect((await w.channels.listSubscriptions())[0]!.activeJob?.id).toBe(resumed.submission!.job.id);

    w.source.holdCaptures = false;
    w.source.release(ids[0]!);
    expect((await w.jobs.whenSettled(oldJobId)).items!.map((item) => item.outcome)).toEqual(['created', 'skipped', 'skipped', 'skipped']);
    await w.jobs.whenSettled(resumed.submission!.job.id);
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });

  it('runs the first check when a channel is subscribed again right after removal', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('again2');
    const ids = w.source.publish(id, 'y', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await w.jobs.whenSettled((await w.channels.add('@again2')).job.id);
    const oldJobId = createdSubscription(added).followUpJobId;
    await w.source.holds.reach([ids[0]!]);

    await w.channels.remove(id);
    const again = await w.jobs.whenSettled((await w.channels.add('@again2')).job.id);
    expect(again.result).toMatchObject({ outcome: 'created' });
    const againFollowUp = createdSubscription(again).followUpJobId;
    expect(againFollowUp).not.toBe(oldJobId);

    w.source.holdCaptures = false;
    w.source.release(ids[0]!);
    const first = await w.jobs.whenSettled(againFollowUp);
    expect(first).toMatchObject({ scope: { trigger: 'subscribe' } });
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect(collectedIds(w)).toEqual([...ids].sort());
  });

  it('discards what a stopped discovery found even when the channel is enabled again before it returns', async () => {
    const w = await world();
    const id = w.source.addChannel('racing');
    w.source.publish(id, 'z', w.clock.now, [1]);
    await subscribe(w, 'racing');
    let release!: () => void;
    w.source.holdDiscovery = new Promise((resolve) => { release = resolve; });
    w.advance(HOUR);
    const fresh = w.source.publish(id, 'n', w.clock.now, [0.01], 5);
    const [old] = await w.channels.startRun({ trigger: 'manual' });
    await eventually(() => expect(w.jobs.get(old!.job.id).phase).toBe('discover'));

    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    w.source.holdDiscovery = null;
    release();
    expect(await w.jobs.whenSettled(old!.job.id)).toMatchObject({ result: { outcome: 'skipped', skipReason: 'subscription_paused' }, items: null });
    const check = await w.jobs.whenSettled(resumed.submission!.job.id);
    expect(check.scope).toEqual({ trigger: 'resume' });
    expect(check.items!.map((item) => item.sourceId)).toEqual(fresh);
  });

  it('removes a subscription, keeps its documents, saves nothing a capture still running brings back, and refuses checks of a paused one', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('leaving');
    const ids = w.source.publish(id, 'l', w.clock.now, [1, 2, 3]);
    w.source.holdCaptures = true;
    const added = await w.jobs.whenSettled((await w.channels.add('@leaving')).job.id);
    await w.source.holds.reach([ids[0]!]);
    w.source.release(ids[0]!);
    await w.source.holds.reach([ids[1]!]);

    expect(await w.channels.remove(id)).toEqual({ documentsKept: 1, documentsDeleted: 0, documentsFailed: 0 });
    w.source.release(ids[1]!);
    const removed = await w.jobs.whenSettled(createdSubscription(added).followUpJobId);
    expect(removed.items!.map((item) => item.outcome === 'skipped' ? item.skipReason : item.outcome)).toEqual(['created', 'subscription_removed', 'subscription_removed']);
    expect(collectedIds(w)).toEqual([ids[0]]);
    expect(await w.channelStore.list()).toEqual([]);
    await expect(w.channels.remove(id)).rejects.toMatchObject({ code: 'subscription_not_found' });

    const other = w.source.addChannel('paused');
    w.source.holdCaptures = false;
    await subscribe(w, 'paused');
    await w.channels.setEnabled(other, false);
    await expect(w.channels.startRun({ trigger: 'manual', subscriptionIds: [other] })).rejects.toMatchObject({ code: 'subscription_paused' });
  });

  it('keeps paused and removed subscriptions as they are after a restart', async () => {
    const w = await world();
    const kept = w.source.addChannel('kept');
    const paused = w.source.addChannel('rest');
    const removed = w.source.addChannel('gone');
    for (const [channel, prefix] of [[kept, 'k'], [paused, 'z'], [removed, 'q']] as const) w.source.publish(channel, prefix, w.clock.now, [1]);
    for (const name of ['kept', 'rest', 'gone']) await subscribe(w, name);
    await w.channels.setEnabled(paused, false);
    await w.channels.remove(removed);

    await w.restart();
    w.advance(HOUR);
    expect((await w.channelStore.list()).map((channel) => [channel.id, channel.enabled])).toEqual([[kept, true], [paused, false]]);
    const submissions = await w.channels.startRun({ trigger: 'scheduled' });
    expect(submissions.map(({ job }) => job.source.id)).toEqual([kept]);
    await settleAll(w, submissions);
  });

  it('lists subscriptions with their status, progress, document count and newest collection time', async () => {
    const w = await world({ capture: 1 });
    const id = w.source.addChannel('listed');
    const ids = w.source.publish(id, 'v', w.clock.now, [1, 2]);
    w.source.holdCaptures = true;
    await w.channels.add('@listed');
    await w.source.holds.reach([ids[0]!]);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({
      id, status: 'collecting', activeJob: { done: 0, total: 2 }, documentCount: 0, lastCollectedAt: null,
    });
    w.source.holdCaptures = false;
    w.source.release(ids[0]!);
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({
      status: 'tracking', activeJob: null, documentCount: 2, lastCollectedAt: w.clock.now.toISOString(),
    });
    await w.channels.setEnabled(id, false);
    expect((await w.channels.listSubscriptions())[0]).toMatchObject({ status: 'paused' });
  });
});

describe('subscription events (S-T12)', () => {
  it('records subscribing, pausing, resuming and removing as events', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-subscription-events-'));
    roots.push(directory);
    const w = await world({ jobsDirectory: directory });
    const id = w.source.addChannel('events');
    await subscribe(w, 'events');
    await w.channels.setEnabled(id, false);
    const resumed = await w.channels.setEnabled(id, true);
    await w.jobs.whenSettled(resumed.submission!.job.id);
    await w.channels.remove(id);
    await w.records.activity.flush();
    const events = await readEventFiles(directory);
    expect(events.filter((event) => event.eventType.startsWith('subscription.'))).toEqual([
      expect.objectContaining({ eventType: 'subscription.added', sourceId: syntheticChannelId('events'), jobId: null, severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.paused', severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.resumed', severity: 'info' }),
      expect.objectContaining({ eventType: 'subscription.removed', severity: 'info' }),
    ]);
  });
});

describe('pending subscriptions, partial deletion failures and draft status preservation', () => {
  it('lists an in-flight add job in pendingSubscriptions, replaces it on success, and drops it on failure', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha', '【合成】頻道 A');
    w.source.publish(alpha, 'a', w.clock.now, [1]);
    let release!: () => void;
    const resolving = new Promise<void>((resolve) => { release = resolve; });
    const resolve = w.source.resolveChannel.bind(w.source);
    vi.spyOn(w.source, 'resolveChannel').mockImplementation(async (url) => { await resolving; return resolve(url); });

    const accepted = await w.channels.add('@alpha');
    expect(await w.channels.listSubscriptions()).toEqual([]);
    expect(await w.channels.pendingSubscriptions()).toEqual([{
      type: 'youtube',
      jobId: accepted.job.id,
      url: accepted.job.source.url,
      title: null,
      checkStatus: expect.objectContaining({ state: expect.stringMatching(/^(queued|adding)$/u) }),
    }]);

    release();
    const added = await w.jobs.whenSettled(accepted.job.id);
    await w.jobs.whenSettled(createdSubscription(added).followUpJobId);
    expect(await w.channels.pendingSubscriptions()).toEqual([]);
    expect((await w.channels.listSubscriptions()).map((entry) => entry.id)).toEqual([alpha]);

    vi.restoreAllMocks();
    const missing = await w.channels.add('@missing');
    const failed = await w.jobs.whenSettled(missing.job.id);
    expect(failed).toMatchObject({ state: 'failed', error: { code: 'invalid_subscription' } });
    expect(await w.channels.pendingSubscriptions()).toEqual([]);
    const events = (await w.records.views.query({ limit: 200 }, { vaultPath: w.root })).events;
    expect(events.some((event) => event.jobId === missing.job.id && event.severity === 'error')).toBe(true);
  });

  it('reports documentsFailed and records a warning event when removing a subscription fails to delete some documents', async () => {
    const w = await world({ realVault: true, failDeleting: (id) => id.endsWith('2') });
    const leaving = w.source.addChannel('leaving', '【合成】要移除');
    const videos = w.source.publish(leaving, 'l', w.clock.now, [1, 2, 3]);
    await subscribe(w, 'leaving');
    const failing = videos.filter((id) => id.endsWith('2'));
    expect(failing).toHaveLength(1);

    const removed = await w.channels.remove(leaving, { documents: 'delete' });
    expect(removed).toEqual({ documentsKept: 1, documentsDeleted: 2, documentsFailed: 1 });
    expect((await everyDocument(w.documentService)).map((doc) => doc.sourceId)).toEqual(failing);
    expect(await w.channels.listSubscriptions()).toEqual([]);
    expect(await w.channels.listRemovals()).toEqual([expect.objectContaining({ id: leaving, title: '【合成】要移除' })]);
    const events = (await w.records.views.query({ limit: 200 }, { vaultPath: w.root })).events;
    const event = events.find((entry) => entry.eventType === 'subscription.removed');
    expect(event).toMatchObject({ severity: 'warning', message: '已移除「【合成】要移除」，刪除 2 份文件，1 份無法刪除。' });
  });

  it('rejects a single-item URL on preview and add with invalid_subscription', async () => {
    const w = await world();
    const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    await expect(w.channels.preview(videoUrl)).rejects.toMatchObject({ code: 'invalid_subscription' });
    await expect(w.channels.add(videoUrl)).rejects.toMatchObject({ code: 'invalid_subscription' });
  });

  it('preserves chosen draft status for subscriptions, single items and retried jobs without altering already saved documents (#311)', async () => {
    const w = await world({ realVault: true });
    const statusOf = async (videoId: string) => (await w.documentService.read(`youtube:${videoId}`)).status;
    const draftsId = w.source.addChannel('drafts');
    const finalsId = w.source.addChannel('finals');
    const [draftVideo] = w.source.publish(draftsId, 'd', w.clock.now, [1]);
    const [finalVideo] = w.source.publish(finalsId, 'f', w.clock.now, [1]);

    const addedDrafts = await w.jobs.whenSettled((await w.channels.add('@drafts', { documentStatus: 'draft' })).job.id);
    await w.jobs.whenSettled(createdSubscription(addedDrafts).followUpJobId);
    await subscribe(w, 'finals');
    expect([await statusOf(draftVideo!), await statusOf(finalVideo!)]).toEqual(['draft', 'published']);

    const updated = await w.channels.updateSettings(draftsId, { documentStatus: 'published' });
    expect(updated.settings.documentStatus).toBe('published');
    expect(await statusOf(draftVideo!)).toBe('draft');

    const [chosen] = w.source.publish(finalsId, 'c', w.clock.now, [0], 50);
    const [plain] = w.source.publish(finalsId, 'p', w.clock.now, [0], 51);
    const [retried] = w.source.publish(finalsId, 'r', w.clock.now, [0], 52);
    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${chosen}`, 'draft')).job.id);
    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${plain}`)).job.id);
    expect([await statusOf(chosen!), await statusOf(plain!)]).toEqual(['draft', 'published']);

    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${chosen}`, 'published')).job.id);
    expect(await statusOf(chosen!)).toBe('draft');

    w.source.failures.set(retried!, new CollectorError('network_error', '無法連線。'));
    const failed = await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://www.youtube.com/watch?v=${retried}`, 'draft')).job.id);
    expect(failed.state).toBe('failed');
    w.source.failures.delete(retried!);
    await w.jobs.whenSettled((await w.jobs.retry(failed.id)).job.id);
    expect(await statusOf(retried!)).toBe('draft');
  });

  it('strips internal outOfRange and failures from updateSettings and setEnabled results', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    const [, failed, old] = w.source.publish(id, 'f', w.clock.now, [1, 2, 45]);
    w.source.channels.get(id)!.videos.find((video) => video.id === old)!.listedAt = new Date(w.clock.now.getTime() - 5 * DAY).toISOString();
    w.source.failures.set(failed!, new CollectorError('no_subtitles', '這支影片沒有可用的字幕。'));
    await subscribe(w, 'alpha');

    const stored = (await w.channelStore.list())[0]!;
    expect(stored.outOfRange).toEqual([expect.objectContaining({ key: old })]);
    expect(stored.failures).toEqual([expect.objectContaining({ key: failed })]);

    const patched = await w.channels.updateSettings(id, { backfillMaxItems: 15 });
    expect(patched).not.toHaveProperty('outOfRange');
    expect(patched).not.toHaveProperty('failures');

    const paused = await w.channels.setEnabled(id, false);
    expect(paused.subscription).not.toHaveProperty('outOfRange');
    expect(paused.subscription).not.toHaveProperty('failures');
  });
});
