// Broken, a video is captured twice, one large channel holds up the rest, or a stop loses work.
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, unusedVaultWrite } from '../../support/document-vault-stubs.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { CollectionJob } from '../../../src/shared/jobs/job-types.js';
import type { DocumentSummary, SavedDocument } from '../../../src/shared/documents/document-types.js';
import { ActivityLog } from '../../../src/domain/activity/index.js';
import type { JobLimits } from '../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { openJobRecords, type JobRecords } from '../../../src/app/runtime/job-records.js';
import { memoryJobRecords } from '../../support/job-records.js';
import type { DiscoveredYouTubeVideo, ResolvedYouTubeChannel, YouTubeSource, CapturedTranscript } from '../../../src/domain/sources/youtube/adapter.js';
import { readEventFiles } from '../../support/event-files.js';
import type {
  YouTubeVideoRef,
} from '../../../src/domain/sources/youtube/url.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import type { CapturedDocument, SubscriptionTarget } from '../../../src/shared/sources/source-contract.js';
import type { DocumentKey } from '../../../src/shared/documents/document-types.js';
import { RecentTargets } from '../../../src/domain/subscriptions/recent-targets.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { HeldCaptures } from '../../support/held-captures.js';
import { transcriptOf } from '../../support/youtube-documents.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { timersAfter } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const VAULT = '/vaults/a';
const VAULT_ID = 'vault-id';

function videoId(index: number, prefix = 'v'): string {
  return `${prefix}${String(index).padStart(10, '0')}`.slice(0, 11);
}

function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

function captured(id: string): CapturedTranscript {
  return {
    videoId: id, sourceUrl: watchUrl(id), title: `影片 ${id}`, channelId: null, channelTitle: '測試頻道',
    publishedAt: null, languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual', bodyMarkdown: '正文',
  };
}

class MemoryVault extends MemoryListing implements DocumentVault {
  readonly sources = PRODUCT_SOURCES;
  readonly documents = new Map<string, SavedDocument>();
  async getByKey({ sourceId }: DocumentKey) { return this.documents.get(sourceId) ?? null; }
  async add(item: CapturedDocument) {
    const capture = transcriptOf(item);
    const document: SavedDocument = {
      id: `youtube:${capture.videoId}`, type: 'Transcript', title: capture.title, sourceUrl: capture.sourceUrl,
      sourceType: 'youtube', sourceId: capture.videoId, publisher: { id: capture.channelId, name: capture.channelTitle },
      publishedAt: null, collectedAt: '2026-10-15T00:00:00.000Z', updatedAt: '2026-10-15T00:00:00.000Z', revision: 'rev-test', status: 'published', contentExtent: 'full',
      details: { languageCode: capture.languageCode, languageName: null, subtitleKind: 'manual' }, bodyMarkdown: capture.bodyMarkdown,
    };
    this.documents.set(capture.videoId, document);
    return document;
  }
  protected held() { return this.documents.values(); }
  async read(id: string) { return [...this.documents.values()].find((document) => document.id === id) ?? null; }
  readonly writeEdit = unusedVaultWrite;
  readonly trash = EMPTY_TRASH;
  readonly now = () => new Date();
}

class ControlledSource implements YouTubeSource {
  readonly captures: string[] = [];
  readonly holds = new HeldCaptures();
  readonly failures = new Map<string, CollectorError>();
  readonly channelVideos = new Map<string, DiscoveredYouTubeVideo[]>();
  holdCaptures = true;

  async resolveChannel(url: string): Promise<ResolvedYouTubeChannel> {
    const handle = url.split('/').pop()!.replace('@', '');
    const id = `UC${handle.padEnd(22, 'x')}`.slice(0, 24);
    return { id, title: `頻道 ${handle}`, url: `https://www.youtube.com/channel/${id}/videos` };
  }

  async discover(channel: SubscriptionTarget, page: { offset: number; limit: number }): Promise<DiscoveredYouTubeVideo[]> {
    return (this.channelVideos.get(channel.id) ?? []).slice(page.offset, page.offset + page.limit);
  }

  async capture(video: YouTubeVideoRef): Promise<CapturedTranscript> {
    this.captures.push(video.videoId);
    if (this.holdCaptures) await this.holds.hold(video.videoId);
    const failure = this.failures.get(video.videoId);
    if (failure) throw failure;
    return captured(video.videoId);
  }

  release(id: string): void {
    this.holds.release(id);
  }
}

function setup(options: { limits?: Partial<JobLimits>; records?: JobRecords; store?: JobStore; failIndex?: boolean; recentTargets?: RecentTargets } = {}) {
  const vault = new MemoryVault();
  const subs = new SubscriptionRecorder();
  const source = new ControlledSource();
  const search = {
    index: vi.fn(async () => { if (options.failIndex) throw new Error('search down'); }),
  };
  const records = options.records ?? memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() });
  const store = options.store ?? records.jobs;
  let sequence = 0;
  const plugins = [youtubePlugin(source)];
  const documents = new DocumentService(vault, search, { log: recordingLog() });
  const manager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: VAULT, vaultId: VAULT_ID, store, plugins, documents,
    ...(options.limits ? { limits: options.limits } : {}),
    createId: () => `job-${++sequence}`,
  });
  subs.attach(manager, {
    plugins,
    documents,
    ...(options.recentTargets ? { recentTarget: (type: string, url: string) => options.recentTargets!.get(type, url) } : {}),
  });
  const collect = (target: SubscriptionTarget) => {
    const subscribed = subs.get('youtube', target.id)
      ?? subs.add('youtube', target, { settings: { intervalMinutes: 30, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'published' } });
    return subs.submitCheck('youtube', subscribed, 'manual');
  };
  return { manager, vault, subs, source, search, store, records, collect };
}

function channel(id: string, title = id): SubscriptionTarget {
  return { id, title, url: `https://www.youtube.com/channel/${id}/videos` };
}

function videos(count: number, prefix: string): DiscoveredYouTubeVideo[] {
  return Array.from({ length: count }, (_, index) => {
    const id = videoId(index, prefix);
    return { id, title: `影片 ${id}`, url: watchUrl(id), publishedAt: null, upcoming: false };
  });
}

describe('JobManager', () => {
  it('accepts a video before capture finishes and reports saving and indexing separately', async () => {
    const { manager, source } = setup();
    const id = videoId(1);
    const submission = await manager.submitItem('youtube', `https://youtu.be/${id}?t=3`);
    expect(submission).toMatchObject({ deduplicated: false, job: { kind: 'youtube.video', state: 'queued', source: { id } } });

    await eventually(() => expect(manager.get(submission.job.id)).toMatchObject({ state: 'running', phase: 'capture' }));
    await source.holds.started(id);
    source.release(id);
    const job = await manager.whenSettled(submission.job.id);
    expect(job).toMatchObject({
      state: 'completed', phase: 'index', source: { title: `影片 ${id}` },
      result: { outcome: 'created', documentId: `youtube:${id}`, indexed: true },
    });
    expect(job.result).not.toHaveProperty('saved');
    expect(job.result).not.toHaveProperty('indexMessage');
  });

  it('keeps the saved document and marks the job when the index update fails', async () => {
    const { manager, source, vault, records } = setup({ failIndex: true });
    source.holdCaptures = false;
    const id = videoId(2);
    const job = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(id))).job.id);
    expect(job).toMatchObject({
      state: 'completed',
      result: { outcome: 'created', documentId: `youtube:${id}`, indexed: false, indexMessage: expect.any(String) },
    });
    expect(job.result).not.toHaveProperty('saved');
    if (job.result && 'indexed' in job.result && !job.result.indexed) {
      expect(job.result.indexMessage.length).toBeGreaterThan(0);
    } else {
      throw new Error(`Expected unindexed item result, got ${JSON.stringify(job.result)}`);
    }
    expect(vault.documents.has(id)).toBe(true);
    const { events } = await records.views.query({ jobId: job.id, eventType: ['job.completed'] }, { vaultPath: job.vaultPath });
    expect(events[0]).toMatchObject({ jobRole: 'item', outcome: 'created', indexed: false });
  });

  it('returns the active job for a repeated video and captures it once', async () => {
    const { manager, source } = setup();
    const id = videoId(3);
    const first = await manager.submitItem('youtube', watchUrl(id));
    const repeated = await manager.submitItem('youtube', `https://youtu.be/${id}`);
    expect(repeated).toMatchObject({ deduplicated: true, job: { id: first.job.id } });

    await source.holds.reach([id]);
    source.release(id);
    await manager.whenSettled(first.job.id);

    const again = await manager.submitItem('youtube', watchUrl(id));
    expect(again.deduplicated).toBe(false);
    expect(await manager.whenSettled(again.job.id)).toMatchObject({ result: { outcome: 'existing' } });
    expect(source.captures).toEqual([id]);
  });

  it('gives each channel its own job and links a video already being collected', async () => {
    const { manager, source, collect } = setup({ limits: { capture: 1 } });
    source.channelVideos.set('UC-A', videos(3, 'a'));
    source.channelVideos.set('UC-B', videos(2, 'b'));
    const manual = await manager.submitItem('youtube', watchUrl(videoId(1, 'a')));
    const a = await collect(channel('UC-A'));
    const b = await collect(channel('UC-B'));
    expect(b.job.id).not.toBe(a.job.id);
    expect((await collect(channel('UC-A'))).job.id).toBe(a.job.id);

    await eventually(() => expect(manager.get(b.job.id).items).toHaveLength(2));
    const aItems = manager.get(a.job.id).items!;
    expect(aItems.find((item) => item.sourceId === videoId(1, 'a'))?.jobId).toBe(manual.job.id);

    source.holdCaptures = false;
    for (const id of source.holds.running()) source.release(id);
    const [doneA, doneB] = await Promise.all([manager.whenSettled(a.job.id), manager.whenSettled(b.job.id)]);
    expect(doneA).toMatchObject({ state: 'completed', progress: { total: 3, done: 3, created: 3 } });
    expect(doneB).toMatchObject({ state: 'completed', progress: { total: 2, done: 2, created: 2 } });
    expect(source.captures.filter((id) => id === videoId(1, 'a'))).toHaveLength(1);
  });

  it('bounds concurrent captures and rotates between the jobs that queued them', async () => {
    const { manager, source, collect } = setup({ limits: { capture: 2 } });
    source.channelVideos.set('UC-BIG', videos(20, 'g'));
    source.channelVideos.set('UC-OTHER', videos(2, 'o'));
    const big = await collect(channel('UC-BIG'));
    await source.holds.count(2);
    const manual = await manager.submitItem('youtube', watchUrl(videoId(1, 'm')));
    const other = await collect(channel('UC-OTHER'));
    await eventually(() => expect(manager.get(other.job.id).items).toHaveLength(2));

    const order: string[] = [];
    while (order.length < 6) {
      await source.holds.any();
      expect(source.holds.running().length).toBeLessThanOrEqual(2);
      const next = source.holds.running()[0]!;
      order.push(next);
      source.release(next);
    }
    expect(order.slice(0, 6)).toContain(videoId(1, 'm'));
    expect(order.slice(0, 6).some((id) => id.startsWith('o'))).toBe(true);
    expect(manager.get(big.job.id).state).toBe('running');

    source.holdCaptures = false;
    for (const id of source.holds.running()) source.release(id);
    await Promise.all([manager.whenSettled(big.job.id), manager.whenSettled(manual.job.id), manager.whenSettled(other.job.id)]);
  });

  it('refuses new jobs once the waiting queue is full', async () => {
    const { manager, source } = setup({ limits: { capture: 1, maxQueued: 2 } });
    await manager.submitItem('youtube', watchUrl(videoId(1)));
    await source.holds.count(1);
    await manager.submitItem('youtube', watchUrl(videoId(2)));
    await manager.submitItem('youtube', watchUrl(videoId(3)));
    await expect(manager.submitItem('youtube', watchUrl(videoId(4)))).rejects.toMatchObject({ code: 'queue_full' });
  });

  it('completes a channel job with failed videos as partial and an empty listing as empty', async () => {
    const { manager, source, collect } = setup();
    source.holdCaptures = false;
    source.channelVideos.set('UC-PART', videos(2, 'p'));
    source.failures.set(videoId(0, 'p'), new CollectorError('no_subtitles', '這支影片沒有字幕。'));
    const partial = await manager.whenSettled((await collect(channel('UC-PART'))).job.id);
    expect(partial).toMatchObject({ state: 'completed', result: { outcome: 'partial' }, progress: { created: 1, failed: 1 } });
    expect(partial.result).not.toHaveProperty('skipReason');
    expect(partial.items?.find((item) => item.state === 'failed')?.error).toMatchObject({ code: 'no_subtitles' });

    source.channelVideos.set('UC-NONE', []);
    const empty = await manager.whenSettled((await collect(channel('UC-NONE'))).job.id);
    expect(empty).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
    expect(empty.result).not.toHaveProperty('skipReason');
  });

  it('adds a resolved channel and starts its collection as a follow-up job', async () => {
    const { manager, source, subs } = setup();
    source.holdCaptures = false;
    const added = await subs.submitAdd('youtube', '@sample');
    expect(added.job).toMatchObject({ kind: 'youtube.channel-add', source: { id: null, url: 'https://www.youtube.com/@sample' } });
    const job = await manager.whenSettled(added.job.id);
    expect(job).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    const { subscriptionId, followUpJobId } = createdSubscription(job);
    expect(subscriptionId).toBe('UCsamplexxxxxxxxxxxxxxxx');
    expect(subs.events).toContainEqual(expect.objectContaining({ eventType: 'subscription.added', subscriptionId }));
    expect(subs.get('youtube', subscriptionId)?.settings).toEqual({ intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' });
    const followUp = await manager.whenSettled(followUpJobId);
    expect(followUp).toMatchObject({ kind: 'youtube.channel', source: { id: subscriptionId }, result: { outcome: 'empty' } });
    expect(subs.get('youtube', subscriptionId)?.lastCheckedAt).toBe(followUp.finishedAt);

    const existing = await manager.whenSettled((await subs.submitAdd('youtube', '@sample')).job.id);
    expect(existing.result).toEqual({ kind: 'add', outcome: 'existing', subscriptionId });
    expect(existing.result).not.toHaveProperty('followUpJobId');
  });

  it('names a previewed subscription request from acceptance and subscribes to that target after the preview expires', async () => {
    let now = 0;
    const recentTargets = new RecentTargets(1000, () => now);
    const { manager, source, subs } = setup({ recentTargets });
    source.holdCaptures = false;
    const resolveChannel = source.resolveChannel.bind(source);
    let releaseBlocker!: () => void;
    const resolved: string[] = [];
    source.resolveChannel = async (url) => {
      resolved.push(url);
      if (url.endsWith('@blocker')) await new Promise<void>((resolve) => { releaseBlocker = resolve; });
      return resolveChannel(url);
    };
    const previewed = channel('UCpreviewedxxxxxxxxxxxxx', '預覽的頻道');
    recentTargets.remember('youtube', 'https://www.youtube.com/@previewed', previewed);

    const blocker = await subs.submitAdd('youtube', '@blocker');
    await eventually(() => expect(manager.get(blocker.job.id).phase).toBe('resolve'));
    const added = await subs.submitAdd('youtube', '@previewed');
    expect(added.job).toMatchObject({ state: 'queued', source: { id: null, title: '預覽的頻道' } });
    expect(subs.work('youtube').adds).toEqual([
      expect.objectContaining({ jobId: blocker.job.id, title: null }),
      expect.objectContaining({ jobId: added.job.id, title: '預覽的頻道' }),
    ]);

    now = 5000;
    expect(recentTargets.get('youtube', 'https://www.youtube.com/@previewed')).toBeUndefined();
    releaseBlocker();
    expect(await manager.whenSettled(added.job.id)).toMatchObject({
      state: 'completed', source: { id: previewed.id, title: '預覽的頻道' }, result: { subscriptionId: previewed.id },
    });
    expect(resolved).toEqual(['https://www.youtube.com/@blocker']);
    expect(subs.get('youtube', previewed.id)).toMatchObject({ title: '預覽的頻道', url: previewed.url });
  });

  it('rejects playlists and unknown addresses before accepting a job', async () => {
    const { manager, subs } = setup();
    await expect(subs.submitAdd('youtube', 'https://www.youtube.com/playlist?list=PL123')).rejects.toMatchObject({ code: 'unsupported_url' });
    await expect(subs.submitAdd('youtube', 'https://example.com/watch?v=abcdefghijk')).rejects.toMatchObject({ code: 'invalid_url' });
    expect(manager.list().jobs).toEqual([]);
  });

  it('lists top-level jobs newest first with a cursor and hides another Vault', async () => {
    const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() });
    const store = records.jobs;
    const { manager, source } = setup({ records });
    source.holdCaptures = false;
    for (let index = 0; index < 3; index += 1) await manager.whenSettled((await manager.submitItem('youtube', watchUrl(videoId(index)))).job.id);
    const first = manager.list({ limit: 2 });
    expect(first.jobs.map((job) => job.source.id)).toEqual([videoId(2), videoId(1)]);
    expect(manager.list({ limit: 2, cursor: first.nextCursor! })).toMatchObject({ jobs: [{ source: { id: videoId(0) } }], nextCursor: null });

    const other = createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: '/vaults/b', vaultId: VAULT_ID, store, plugins: [youtubePlugin(source)], documents: new DocumentService(new MemoryVault(), undefined, { log: recordingLog() }),
    });
    expect(other.list().jobs).toEqual([]);
    expect(() => other.get(first.jobs[0]!.id)).toThrowError(expect.objectContaining({ code: 'job_not_found' }));
  });

  it('waits for running work on close and records queued work as interrupted', async () => {
    const { manager, source } = setup({ limits: { capture: 1 } });
    const running = await manager.submitItem('youtube', watchUrl(videoId(1)));
    const queued = await manager.submitItem('youtube', watchUrl(videoId(2)));
    await source.holds.reach([videoId(1)]);
    expect(manager.isBusy()).toBe(true);

    const closing = manager.close();
    await expect(manager.submitItem('youtube', watchUrl(videoId(3)))).rejects.toMatchObject({ code: 'vault_busy' });
    source.release(videoId(1));
    await closing;
    expect(manager.isBusy()).toBe(false);
    expect(manager.get(running.job.id).state).toBe('completed');
    expect(manager.get(queued.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
    expect(source.captures).toEqual([videoId(1)]);
  });

  it('records channel discovery and channel adding cut short by close as interrupted, not failed', async () => {
    const { manager, source, collect } = setup();
    let releaseDiscovery!: () => void;
    let releaseResolve!: () => void;
    source.discover = async () => {
      await new Promise<void>((resolve) => { releaseDiscovery = resolve; });
      return videos(3, 'c');
    };
    source.resolveChannel = async () => {
      await new Promise<void>((resolve) => { releaseResolve = resolve; });
      return { id: 'UC-LATE', title: '晚到的頻道', url: 'https://www.youtube.com/channel/UC-LATE/videos' };
    };
    const discovering = await collect(channel('UC-DISCOVER'));
    await eventually(() => expect(manager.get(discovering.job.id).phase).toBe('discover'));

    const closing = manager.close();
    releaseDiscovery();
    await closing;
    expect(manager.get(discovering.job.id)).toMatchObject({ state: 'interrupted', items: null, error: { code: 'interrupted' } });
    expect(source.captures).toEqual([]);

    const second = setup({ limits: { discovery: 1 } });
    second.source.resolveChannel = source.resolveChannel;
    const adding = await second.subs.submitAdd('youtube', '@late');
    await eventually(() => expect(second.manager.get(adding.job.id).phase).toBe('resolve'));
    const closingSecond = second.manager.close();
    releaseResolve();
    await closingSecond;
    expect(second.manager.get(adding.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
    expect(second.subs.subscriptions.size).toBe(0);
    expect(second.subs.events).toEqual([]);
  });

  it('delegates manual retry to the registered executor and refuses kinds whose executor has no retry handler', async () => {
    const { manager } = setup();
    let retriedJobId: string | null = null;
    manager.registerExecutor('youtube.channel', {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      async execute() { throw new CollectorError('capture_failed', '暫時失敗。'); },
      retry: (job, enqueue) => {
        retriedJobId = job.id;
        return enqueue({
          kind: 'youtube.channel',
          type: 'youtube',
          source: { id: job.source.id, url: job.source.url, title: job.source.title },
          parentId: null,
          scope: { trigger: 'manual' },
          retryOf: job.id,
        });
      },
    });
    const failed = await manager.whenSettled((await manager.submitJob({
      kind: 'youtube.channel',
      type: 'youtube',
      source: { id: 'UC-retry-delegate', url: 'https://www.youtube.com/channel/UC-retry-delegate/videos', title: '委託重試' },
      parentId: null,
      scope: { trigger: 'scheduled' },
    })).job.id);
    expect(failed.state).toBe('failed');
    expect(failed.result).toEqual({ kind: 'failed', outcome: 'failed' });
    expect(failed.result).not.toHaveProperty('skipReason');

    const retried = await manager.retry(failed.id);
    expect(retriedJobId).toBe(failed.id);
    expect(retried.job).toMatchObject({ retryOf: failed.id, scope: { trigger: 'manual' } });
    await manager.whenSettled(retried.job.id);

    manager.registerExecutor('youtube.channel', {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      async execute() { throw new CollectorError('capture_failed', '不可重試。'); },
    });
    const nonRetryable = await manager.whenSettled((await manager.submitJob({
      kind: 'youtube.channel',
      type: 'youtube',
      source: { id: 'UC-no-retry', url: 'https://www.youtube.com/channel/UC-no-retry/videos', title: '無重試' },
      parentId: null,
      scope: { trigger: 'manual' },
    })).job.id);
    await expect(manager.retry(nonRetryable.id)).rejects.toMatchObject({ code: 'job_not_retryable' });
    await manager.close();
  });
});

describe('JobStore', () => {
  let directory: string | null = null;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = null; });

  it('persists accepted jobs and events, and marks unfinished jobs interrupted on reopen', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-'));
    const records = await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog() });
    const store = records.jobs;
    const { manager, source, collect } = setup({ records, limits: { discovery: 1, capture: 1 } });
    source.channelVideos.set('UC-STOP', videos(2, 's'));
    const accepted = await collect(channel('UC-STOP', '停止中的頻道'));

    const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8'));
    expect(onDisk.jobs.map((job: { id: string }) => job.id)).toContain(accepted.job.id);

    await source.holds.reach([videoId(0, 's')]);
    source.release(videoId(0, 's'));
    await eventually(() => expect(manager.get(accepted.job.id).progress?.done).toBe(1));
    await store.flush();
    await records.activity.flush();

    const reopenedRecords = await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog() });
    const reopened = reopenedRecords.jobs;
    const channelJob = reopened.get(accepted.job.id)!;
    expect(channelJob).toMatchObject({ state: 'interrupted', source: { title: '停止中的頻道' }, progress: { done: 1, created: 1 } });
    expect(channelJob.items?.map((item) => item.state)).toEqual(['completed', 'interrupted']);
    expect(reopened.list(VAULT, VAULT_ID).filter((job) => job.state === 'interrupted').length).toBeGreaterThanOrEqual(2);

    await reopenedRecords.activity.flush();
    const events = await readEventFiles(directory);
    expect(events.map((event) => event.eventType)).toEqual(expect.arrayContaining([
      'job.accepted', 'job.started', 'channel.discovered', 'document.saved', 'job.completed', 'job.interrupted',
    ]));
    expect(events[0]).toEqual(expect.objectContaining({ eventId: expect.any(String), timestamp: expect.any(String), vaultPath: VAULT }));
    source.release(videoId(1, 's'));
    await manager.close();
  });

  it('writes the events of a busy job in one append per second, however often its state is saved', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-'));
    const flushTimers: Array<() => void> = [];
    let appends = 0;
    const activity = await ActivityLog.open(directory, {
      log: recordingLog(),
      timers: timersAfter((ms, callback) => { if (ms === 1_000) flushTimers.push(callback); return () => undefined; }),
      append: async (file, data) => { appends += 1; await appendFile(file, data); },
    });
    const store = await JobStore.open(directory, PRODUCT_SOURCES, activity, recordingLog());
    const { manager, source, collect } = setup({ store, limits: { discovery: 1, capture: 1 } });
    source.channelVideos.set('UC-BUSY', videos(2, 'b'));
    const accepted = await collect(channel('UC-BUSY', '忙碌的頻道'));
    await source.holds.reach([videoId(0, 'b')]);
    source.release(videoId(0, 'b'));
    await source.holds.reach([videoId(1, 'b')]);
    source.release(videoId(1, 'b'));
    await manager.whenSettled(accepted.job.id);
    await store.flush();
    expect(appends).toBe(0);

    for (const fire of flushTimers.splice(0)) fire();
    await activity.flush();
    expect(appends).toBe(1);
    expect((await readEventFiles(directory)).map((event) => event.eventType)).toEqual(expect.arrayContaining(['job.accepted', 'document.saved', 'job.completed']));
    await manager.close();
    await activity.close();
    await store.close();
  });

  it('keeps interrupted jobs when finished jobs exceed the retention limit', () => {
    const store = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() }).jobs;
    const record = (id: string, state: 'completed' | 'interrupted', minute: number): CollectionJob => ({
      id, kind: 'youtube.video', state, phase: 'capture', vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
      source: { type: 'youtube', id: null, url: watchUrl(videoId(minute)), title: null, publisher: null },
      createdAt: new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString(), startedAt: null, finishedAt: null,
      updatedAt: new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString(),
      progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
      retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
    });
    store.put(record('oldest-interrupted', 'interrupted', 0));
    store.put(record('oldest-completed', 'completed', 1));
    for (let index = 0; index < 1000; index += 1) store.put(record(`completed-${index}`, 'completed', 2 + index));

    expect(store.get('oldest-interrupted')).toMatchObject({ state: 'interrupted' });
    expect(store.get('oldest-completed')).toBeUndefined();
    expect(store.list(VAULT, VAULT_ID)).toHaveLength(1001);
  });

  describe('when jobs.json cannot be written', () => {
    const NO_EVENTS = { event: () => undefined };
    const blockWrites = async (folder: string) => { await rm(folder, { recursive: true, force: true }); await writeFile(folder, ''); };
    const allowWrites = async (folder: string) => { await rm(folder, { force: true }); await mkdir(folder); };

    it('refuses a submit with jobs_write_failed rather than accept a job a stop would lose, still starts the job, and a later submit joins it once writing works', async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-unwritable-'));
      const store = await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog());
      const { manager, source } = setup({ store });
      await blockWrites(directory);
      await expect(manager.submitItem('youtube', watchUrl(videoId(1)))).rejects.toMatchObject({ code: 'jobs_write_failed' });
      await expect(store.flush()).rejects.toMatchObject({ code: 'jobs_write_failed' });
      await source.holds.started(videoId(1));

      await allowWrites(directory);
      const again = await manager.submitItem('youtube', watchUrl(videoId(1)));
      expect(again.deduplicated).toBe(true);
      expect(JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs.map((job: { id: string }) => job.id)).toEqual([again.job.id]);
      source.release(videoId(1));
      await manager.whenSettled(again.job.id);
      await manager.close();
    });

    it('fails a running job whose progress cannot be written, and closing still finishes', async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-unwritable-'));
      const store = await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog());
      const { manager, source } = setup({ store });
      const id = videoId(2);
      const submission = await manager.submitItem('youtube', watchUrl(id));
      await source.holds.started(id);
      await store.flush();
      await blockWrites(directory);
      source.release(id);
      expect(await manager.whenSettled(submission.job.id)).toMatchObject({ state: 'failed', error: { code: 'jobs_write_failed' } });
      await manager.close();
      await store.close();
    });

    it('reverts dismiss state without scheduling rollback writes or emitting events when flush fails, then succeeds once writes recover', async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-unwritable-'));
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const storeLog = recordingLog();
      const changes: Array<{ kind: string; id?: string }> = [];
      const store = await JobStore.open(
        directory,
        PRODUCT_SOURCES,
        { event: (entry) => events.push(entry) },
        storeLog,
        undefined,
        (change) => changes.push(change),
      );
      const { manager, source } = setup({ store });
      source.holdCaptures = false;
      const id = videoId(3);
      source.failures.set(id, new CollectorError('no_subtitles', '沒有字幕。'));
      const failed = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(id))).job.id);
      await store.flush();
      const updatedBefore = manager.get(failed.id).updatedAt;
      events.length = 0;
      storeLog.records.length = 0;
      changes.length = 0;

      await blockWrites(directory);
      await expect(manager.dismiss(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      const logsAtReject = storeLog.records.length;
      const changesAtReject = changes.length;
      await flushMicrotasks();
      expect(logsAtReject).toBe(1);
      expect(storeLog.records).toHaveLength(logsAtReject);
      expect(changes).toHaveLength(changesAtReject);
      expect(changesAtReject).toBe(1);
      expect(manager.get(failed.id)).toMatchObject({ dismissedAt: null, updatedAt: updatedBefore });
      expect((await manager.overview()).failed.map((entry) => entry.jobId)).toContain(failed.id);
      expect(events.map((entry) => entry.eventType)).not.toContain('job.dismissed');

      await allowWrites(directory);
      const dismissed = await manager.dismiss(failed.id);
      expect(dismissed.dismissedAt).not.toBeNull();
      expect((await manager.overview()).failed.map((entry) => entry.jobId)).not.toContain(failed.id);
      expect(events.filter((entry) => entry.eventType === 'job.dismissed')).toHaveLength(1);
      const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
      expect(onDisk.find((job) => job.id === failed.id)?.dismissedAt).toBe(dismissed.dismissedAt);
      await manager.close();
      await store.close();
    });

    it('rolls back a new retry job, queue entry, dedupe key and events without scheduling rollback writes when flush fails, then retries cleanly once writes recover', async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-unwritable-'));
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const storeLog = recordingLog();
      const changes: Array<{ kind: string; id?: string }> = [];
      const store = await JobStore.open(
        directory,
        PRODUCT_SOURCES,
        { event: (entry) => events.push(entry) },
        storeLog,
        undefined,
        (change) => changes.push(change),
      );
      const { manager, source } = setup({ store });
      source.holdCaptures = false;
      const id = videoId(4);
      source.failures.set(id, new CollectorError('no_subtitles', '沒有字幕。'));
      const failed = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(id))).job.id);
      await store.flush();
      const updatedBefore = manager.get(failed.id).updatedAt;
      const capturesBefore = source.captures.length;
      source.failures.clear();
      events.length = 0;
      storeLog.records.length = 0;
      changes.length = 0;

      await blockWrites(directory);
      await expect(manager.retry(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      const logsAtReject = storeLog.records.length;
      const changesAtReject = changes.length;
      await flushMicrotasks();
      expect(storeLog.records).toHaveLength(logsAtReject);
      expect(changes).toHaveLength(changesAtReject);
      expect(changesAtReject).toBe(2);
      expect(manager.get(failed.id)).toMatchObject({ retriedBy: null, updatedAt: updatedBefore });
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(manager.isBusy()).toBe(false);
      expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
      expect(source.captures).toHaveLength(capturesBefore);
      expect(events.map((entry) => entry.eventType)).toEqual([]);

      await allowWrites(directory);
      const retried = await manager.retry(failed.id);
      expect(retried.deduplicated).toBe(false);
      expect(manager.get(failed.id).retriedBy).toBe(retried.job.id);
      const settled = await manager.whenSettled(retried.job.id);
      expect(settled).toMatchObject({ state: 'completed', retryOf: failed.id });
      expect(events.map((entry) => entry.eventType).slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
      await store.flush();
      const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
      expect(onDisk.map((job) => job.id).sort()).toEqual([failed.id, retried.job.id].sort());
      await manager.close();
      await store.close();
    });

    it('keeps a staged retry job out of the runnable queue while flush is in flight even when a same-lane job finishes', async () => {
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const store = JobStore.memory(PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, recordingLog());
      const { manager, source } = setup({ store, limits: { capture: 1 } });
      source.holdCaptures = false;
      const retriedVideo = videoId(6);
      const blockerVideo = videoId(7);
      source.failures.set(retriedVideo, new CollectorError('no_subtitles', '沒有字幕。'));
      const failed = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(retriedVideo))).job.id);
      source.failures.clear();
      source.holdCaptures = true;

      const blockerA = await manager.submitItem('youtube', watchUrl(blockerVideo));
      await source.holds.started(blockerVideo);
      const capturesBeforeFail = source.captures.length;
      events.length = 0;

      let failFlushEntered!: () => void;
      let rejectFlush!: (error: Error) => void;
      const failFlushStarted = new Promise<void>((resolve) => { failFlushEntered = resolve; });
      const flushSpy = vi.spyOn(store, 'flush').mockImplementationOnce(() => {
        failFlushEntered();
        return new Promise((_resolve, reject) => { rejectFlush = reject; });
      });

      const failedRetry = manager.retry(failed.id);
      await failFlushStarted;
      source.release(blockerVideo);
      await manager.whenSettled(blockerA.job.id);
      await flushMicrotasks();

      expect(source.captures).toHaveLength(capturesBeforeFail);
      expect(events.filter((entry) => entry.jobId !== blockerA.job.id)).toEqual([]);

      rejectFlush(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(failedRetry).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id).retriedBy).toBeNull();
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(manager.list().jobs.map((job) => job.id).sort()).toEqual([blockerA.job.id, failed.id].sort());
      expect(events.filter((entry) => entry.jobId !== blockerA.job.id)).toEqual([]);

      const blockerB = await manager.submitItem('youtube', watchUrl(videoId(8)));
      await source.holds.started(videoId(8));
      events.length = 0;

      let commitFlushEntered!: () => void;
      let resolveFlush!: () => void;
      const commitFlushStarted = new Promise<void>((resolve) => { commitFlushEntered = resolve; });
      flushSpy.mockImplementationOnce(() => {
        commitFlushEntered();
        return new Promise((resolve) => { resolveFlush = resolve; });
      });

      const committedRetry = manager.retry(failed.id);
      await commitFlushStarted;
      source.release(videoId(8));
      await manager.whenSettled(blockerB.job.id);
      await flushMicrotasks();
      expect(source.captures.filter((capturedId) => capturedId === retriedVideo)).toHaveLength(1);

      resolveFlush();
      const submission = await committedRetry;
      await source.holds.started(retriedVideo);
      source.release(retriedVideo);
      await manager.whenSettled(submission.job.id);

      const retryEvents = events.filter((entry) => entry.jobId === submission.job.id).map((entry) => entry.eventType);
      expect(retryEvents.slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
      await manager.close();
      await store.close();
    });

    it('keeps a staged retry job invisible to stopMatching and close while flush is in flight and discards it cleanly when flush fails', async () => {
      const eventsA: Array<{ eventType: string; jobId?: string | null }> = [];
      const storeA = JobStore.memory(PRODUCT_SOURCES, { event: (entry) => eventsA.push(entry) }, recordingLog());
      const worldA = setup({ store: storeA });
      worldA.source.holdCaptures = false;
      const idA = videoId(9);
      worldA.source.failures.set(idA, new CollectorError('no_subtitles', '沒有字幕。'));
      const failedA = await worldA.manager.whenSettled((await worldA.manager.submitItem('youtube', watchUrl(idA))).job.id);
      worldA.source.failures.clear();
      eventsA.length = 0;

      let flushAEntered!: () => void;
      let rejectFlushA!: (error: Error) => void;
      const flushAStarted = new Promise<void>((resolve) => { flushAEntered = resolve; });
      vi.spyOn(storeA, 'flush').mockImplementationOnce(() => {
        flushAEntered();
        return new Promise((_resolve, reject) => { rejectFlushA = reject; });
      });

      const retryingA = worldA.manager.retry(failedA.id);
      await flushAStarted;
      expect(worldA.manager.unfinishedJobs()).toEqual([]);
      expect(worldA.manager.isBusy()).toBe(false);
      worldA.manager.stopMatching(() => true, 'subscription_paused');
      expect(eventsA).toEqual([]);

      rejectFlushA(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(retryingA).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(worldA.manager.get(failedA.id).retriedBy).toBeNull();
      expect(worldA.manager.list().jobs.map((job) => job.id)).toEqual([failedA.id]);
      expect(eventsA).toEqual([]);

      const retriedA = await worldA.manager.retry(failedA.id);
      expect(await worldA.manager.whenSettled(retriedA.job.id)).toMatchObject({ state: 'completed' });
      await worldA.manager.close();
      await storeA.close();

      const eventsB: Array<{ eventType: string; jobId?: string | null }> = [];
      const storeB = JobStore.memory(PRODUCT_SOURCES, { event: (entry) => eventsB.push(entry) }, recordingLog());
      const worldB = setup({ store: storeB });
      worldB.source.holdCaptures = false;
      const idB = videoId(10);
      worldB.source.failures.set(idB, new CollectorError('no_subtitles', '沒有字幕。'));
      const failedB = await worldB.manager.whenSettled((await worldB.manager.submitItem('youtube', watchUrl(idB))).job.id);
      worldB.source.failures.clear();
      eventsB.length = 0;

      let flushBEntered!: () => void;
      let rejectFlushB!: (error: Error) => void;
      const flushBStarted = new Promise<void>((resolve) => { flushBEntered = resolve; });
      vi.spyOn(storeB, 'flush').mockImplementationOnce(() => {
        flushBEntered();
        return new Promise((_resolve, reject) => { rejectFlushB = reject; });
      });

      const retryingB = worldB.manager.retry(failedB.id);
      await flushBStarted;
      await worldB.manager.close();
      expect(eventsB).toEqual([]);

      rejectFlushB(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(retryingB).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(worldB.manager.get(failedB.id).retriedBy).toBeNull();
      expect(worldB.manager.list().jobs.map((job) => job.id)).toEqual([failedB.id]);
      expect(eventsB).toEqual([]);
      await storeB.close();
    });

    it('interrupts an already-flushed retry job without starting it or running afterCommit when close() completes during flush', async () => {
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const store = JobStore.memory(PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, recordingLog());
      const { manager } = setup({ store });
      const afterCommit = vi.fn();
      manager.registerExecutor('youtube.channel', {
        lane: 'discovery',
        classifyFailure: () => 'skip',
        async execute() { throw new CollectorError('capture_failed', '失敗。'); },
        retry: (job, enqueue, onCommitted) => {
          onCommitted(afterCommit);
          return enqueue({
            kind: 'youtube.channel',
            type: 'youtube',
            source: { id: job.source.id, url: job.source.url, title: job.source.title },
            parentId: null,
            scope: { trigger: 'manual' },
            retryOf: job.id,
          });
        },
      });
      const failed = await manager.whenSettled((await manager.submitJob({
        kind: 'youtube.channel',
        type: 'youtube',
        source: { id: 'UC-close-during-flush', url: 'https://www.youtube.com/channel/UC-close-during-flush/videos', title: '關閉競態' },
        parentId: null,
        scope: { trigger: 'manual' },
      })).job.id);
      events.length = 0;

      let flushEntered!: () => void;
      let resolveFlush!: () => void;
      const flushStarted = new Promise<void>((resolve) => { flushEntered = resolve; });
      vi.spyOn(store, 'flush').mockImplementationOnce(() => {
        flushEntered();
        return new Promise((resolve) => { resolveFlush = resolve; });
      });

      const retrying = manager.retry(failed.id);
      await flushStarted;
      await manager.close();
      resolveFlush();

      const submission = await retrying;
      expect(manager.get(submission.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(events.map((entry) => entry.eventType)).toEqual(['job.interrupted']);
      expect(afterCommit).not.toHaveBeenCalled();
      await store.close();
    });

    it('keeps an existing deduplicated job intact while reverting retriedBy when retry flush fails, then links it once writes recover', async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-unwritable-'));
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const store = await JobStore.open(directory, PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, recordingLog());
      const { manager, source } = setup({ store });
      source.holdCaptures = false;
      const id = videoId(5);
      source.failures.set(id, new CollectorError('no_subtitles', '沒有字幕。'));
      const failed = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(id))).job.id);
      source.failures.clear();
      source.holdCaptures = true;
      const active = await manager.submitItem('youtube', watchUrl(id));
      await source.holds.started(id);
      await store.flush();
      const updatedBefore = manager.get(failed.id).updatedAt;
      events.length = 0;

      await blockWrites(directory);
      await expect(manager.retry(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id)).toMatchObject({ retriedBy: null, updatedAt: updatedBefore });
      expect(manager.unfinishedJobs().map((job) => job.id)).toEqual([active.job.id]);
      expect(manager.get(active.job.id)).toMatchObject({ state: 'running' });
      expect(events.map((entry) => entry.eventType)).toEqual([]);

      await allowWrites(directory);
      const retried = await manager.retry(failed.id);
      expect(retried).toMatchObject({ deduplicated: true, job: { id: active.job.id } });
      expect(manager.get(failed.id).retriedBy).toBe(active.job.id);
      expect(events.map((entry) => entry.eventType)).toEqual(['job.retry_requested']);

      source.release(id);
      expect(await manager.whenSettled(active.job.id)).toMatchObject({ state: 'completed' });
      await manager.close();
      await store.close();
    });
  });

  it.each([
    '',
    '{"version":1,"jobs":"broken"}',
    '{"version":99,"jobs":[]}',
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'missing-null-fields', kind: 'youtube.video', state: 'completed', phase: null, vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, items: null, result: null, error: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'checkpoint-without-kind', kind: 'youtube.video', state: 'interrupted', phase: 'save', vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null, publisher: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
        retry: null, wait: null, recovery: null, checkpoint: { savedDocumentId: 'youtube:v1' }, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'illegal-item-skip', kind: 'youtube.channel', state: 'completed', phase: 'capture', vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'UC1', url: 'https://www.youtube.com/channel/UC1', title: 'C', publisher: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null,
        items: [{ sourceId: 'v1', title: 'V', url: watchUrl(videoId(1)), jobId: 'j1', state: 'completed', outcome: 'created', skipReason: 'deleted', error: null, retry: null, wait: null }],
        result: null, error: null, retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'missing-created-at', kind: 'youtube.video', state: 'completed', phase: null, vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null, publisher: null },
        startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
        retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'missing-kind', state: 'completed', phase: null, vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null, publisher: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
        retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'invalid-state', kind: 'youtube.video', state: 'bogus', phase: null, vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null, publisher: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
        retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
    JSON.stringify({
      version: 1,
      jobs: [{
        id: 'invalid-phase', kind: 'youtube.video', state: 'running', phase: 'unknown', vaultPath: VAULT, vaultId: VAULT_ID, parentId: null,
        source: { type: 'youtube', id: 'v1', url: watchUrl(videoId(1)), title: null, publisher: null },
        createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
        progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
        retry: null, wait: null, recovery: null, checkpoint: null, retryOf: null, dismissedAt: null, retriedBy: null,
      }],
    }),
  ])(
    'sets aside an unreadable jobs file %j and starts with no history',
    async (contents) => {
      directory = await mkdtemp(path.join(tmpdir(), 'xr-jobs-corrupt-'));
      await writeFile(path.join(directory, 'jobs.json'), contents);
      const log = recordingLog();
      const records = await openJobRecords(directory, PRODUCT_SOURCES, { log, now: () => new Date('2026-10-15T01:02:03.456Z') });
      const store = records.jobs;
      expect(store.list(VAULT, VAULT_ID)).toEqual([]);
      expect(await readdir(directory)).toEqual(['jobs.json.corrupt-2026-10-15T01-02-03-456Z']);
      expect(await readFile(path.join(directory, 'jobs.json.corrupt-2026-10-15T01-02-03-456Z'), 'utf8')).toBe(contents);
      expect(log.records).toEqual([expect.objectContaining({ level: 'error', message: expect.stringContaining('jobs.json.corrupt-') })]);

      const { manager, source } = setup({ records });
      source.holdCaptures = false;
      const done = await manager.whenSettled((await manager.submitItem('youtube', watchUrl(videoId(9)))).job.id);
      await store.flush();
      const persisted = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs as Array<Record<string, unknown>>;
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toMatchObject({
        id: done.id,
        scope: null,
        publishedNotBefore: null,
        documentStatus: 'published',
        retry: null,
        wait: null,
        recovery: null,
        checkpoint: { kind: 'item', savedDocumentId: `youtube:${videoId(9)}` },
        retryOf: null,
        dismissedAt: null,
        retriedBy: null,
      });
      expect(done).not.toHaveProperty('checkpoint');
    },
  );
});
