// Broken, a video is captured twice, failed jobs lose documents or corrupt recovery state, or write failures leave inconsistent job state.
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openJobRecords, type JobRecords } from '../../../src/app/runtime/job-records.js';
import { ActivityLog } from '../../../src/domain/activity/index.js';
import type { JobLimits } from '../../../src/domain/jobs/job-manager.js';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { RecentTargets } from '../../../src/domain/subscriptions/recent-targets.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import type { CollectionJob } from '../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { SubscriptionTarget } from '../../../src/shared/sources/source-contract.js';
import { readEventFiles } from '../../support/event-files.js';
import {
  ScriptedYouTubeSource,
  TestResources,
  listedVideos,
  subscribeYouTube,
  videoId,
  waitForJobSettled,
  watchUrl,
} from '../../support/job-harness.js';
import { createJobManager } from '../../support/job-manager.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { MemoryDocuments } from '../../support/synthetic-youtube.js';
import { timersAfter } from '../../support/timers.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';

const VAULT = '/vaults/a';
const VAULT_ID = 'vault-id';
const NO_EVENTS = { event: () => undefined };
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

function setup(options: {
  limits?: Partial<JobLimits>;
  records?: JobRecords;
  store?: JobStore;
  failIndex?: boolean;
  recentTargets?: RecentTargets;
  holdCaptures?: boolean;
} = {}) {
  const vault = new MemoryDocuments();
  const subs = new SubscriptionRecorder();
  const source = new ScriptedYouTubeSource(undefined, { holdAllCaptures: options.holdCaptures ?? true });
  resources.onDispose(() => source.releaseAll());
  const search = {
    index: vi.fn(async () => { if (options.failIndex) throw new Error('search down'); }),
  };
  const records = options.records ?? resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() }));
  const store = options.store ?? records.jobs;
  let sequence = 0;
  const plugins = [youtubePlugin(source)];
  const documents = new DocumentService(vault, search, { log: recordingLog() });
  const manager = resources.track(createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: VAULT,
    vaultId: VAULT_ID,
    store,
    plugins,
    documents,
    ...(options.limits ? { limits: options.limits } : {}),
    createId: () => `job-${++sequence}`,
  }));
  subs.attach(manager, {
    plugins,
    documents,
    ...(options.recentTargets ? { recentTarget: (type: string, url: string) => options.recentTargets!.get(type, url) } : {}),
  });
  const collect = (target: SubscriptionTarget) => {
    const subscribed = subs.get('youtube', target.id)
      ?? subscribeYouTube(subs, target.id, {
        title: target.title,
        settings: { intervalMinutes: 30, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'published' },
      });
    return subs.submitCheck('youtube', subscribed, 'manual');
  };
  return { manager, vault, subs, source, search, store, records, collect };
}

function channel(id: string, title = id): SubscriptionTarget {
  return { id, title, url: `https://www.youtube.com/channel/${id}/videos` };
}

describe('JobManager', () => {
  it('accepts a video before capture finishes, reports saving and indexing separately, and marks a later repeat as existing', async () => {
    const { manager, source } = setup();
    const id = videoId(1);
    const submission = await manager.submitItem('youtube', `https://youtu.be/${id}?t=3`);
    expect(submission).toMatchObject({ deduplicated: false, job: { kind: 'youtube.video', state: 'queued', source: { id } } });

    await eventually(() => expect(manager.get(submission.job.id)).toMatchObject({ state: 'running', phase: 'capture' }));
    await source.holds.started(id);
    source.release(id);
    const job = await waitForJobSettled(manager, submission.job.id);
    expect(job).toMatchObject({
      state: 'completed',
      phase: 'index',
      source: { title: `影片 ${id}` },
      result: { outcome: 'created', documentId: `youtube:${id}`, indexed: true },
    });
    expect(job.result).not.toHaveProperty('saved');
    expect(job.result).not.toHaveProperty('indexMessage');

    const again = await manager.submitItem('youtube', watchUrl(id));
    expect(again.deduplicated).toBe(false);
    expect(await waitForJobSettled(manager, again.job.id)).toMatchObject({ result: { outcome: 'existing' } });
    expect(source.captures).toEqual([id]);
  });

  it('keeps the saved document and marks the job when the index update fails', async () => {
    const { manager, vault, records } = setup({ failIndex: true, holdCaptures: false });
    const id = videoId(2);
    const job = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl(id))).job.id);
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

  it('gives each channel its own job and links a video already being collected', async () => {
    const { manager, source, collect } = setup({ limits: { capture: 1 } });
    source.channelVideos.set('UC-A', listedVideos(3, 'a'));
    source.channelVideos.set('UC-B', listedVideos(2, 'b'));
    const manual = await manager.submitItem('youtube', watchUrl(videoId(1, 'a')));
    const a = await collect(channel('UC-A'));
    const b = await collect(channel('UC-B'));
    expect(b.job.id).not.toBe(a.job.id);
    expect((await collect(channel('UC-A'))).job.id).toBe(a.job.id);

    await eventually(() => expect(manager.get(b.job.id).items).toHaveLength(2));
    const aItems = manager.get(a.job.id).items!;
    expect(aItems.find((item) => item.sourceId === videoId(1, 'a'))?.jobId).toBe(manual.job.id);

    source.holdAllCaptures = false;
    source.releaseAll();
    const [doneA, doneB] = await Promise.all([waitForJobSettled(manager, a.job.id), waitForJobSettled(manager, b.job.id)]);
    expect(doneA).toMatchObject({ state: 'completed', progress: { total: 3, done: 3, created: 3 } });
    expect(doneB).toMatchObject({ state: 'completed', progress: { total: 2, done: 2, created: 2 } });
    expect(source.captures.filter((id) => id === videoId(1, 'a'))).toHaveLength(1);
  });

  it('refuses new jobs once the waiting queue is full', async () => {
    const { manager, source } = setup({ limits: { capture: 1, maxQueued: 2 } });
    await manager.submitItem('youtube', watchUrl(videoId(1)));
    await source.holds.count(1);
    await manager.submitItem('youtube', watchUrl(videoId(2)));
    await manager.submitItem('youtube', watchUrl(videoId(3)));
    await expect(manager.submitItem('youtube', watchUrl(videoId(4)))).rejects.toMatchObject({ code: 'queue_full' });
  });

  it('names a previewed subscription request from acceptance and subscribes to that target after the preview expires', async () => {
    let now = 0;
    const recentTargets = new RecentTargets(1000, () => now);
    const { manager, source, subs } = setup({ recentTargets, holdCaptures: false });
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
    expect(await waitForJobSettled(manager, added.job.id)).toMatchObject({
      state: 'completed',
      source: { id: previewed.id, title: '預覽的頻道' },
      result: { subscriptionId: previewed.id },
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

  it('hides another Vault from list and get', async () => {
    const records = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() }));
    const { manager, source } = setup({ records, holdCaptures: false });
    const done = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl(videoId(1)))).job.id);

    const other = resources.track(createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: '/vaults/b',
      vaultId: VAULT_ID,
      store: records.jobs,
      plugins: [youtubePlugin(source)],
      documents: new DocumentService(new MemoryDocuments(), undefined, { log: recordingLog() }),
    }));
    expect(other.list().jobs).toEqual([]);
    expect(() => other.get(done.id)).toThrowError(expect.objectContaining({ code: 'job_not_found' }));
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
      return listedVideos(3, 'c');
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
    const failed = await waitForJobSettled(manager, (await manager.submitJob({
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
    await waitForJobSettled(manager, retried.job.id);

    manager.registerExecutor('youtube.channel', {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      async execute() { throw new CollectorError('capture_failed', '不可重試。'); },
    });
    const nonRetryable = await waitForJobSettled(manager, (await manager.submitJob({
      kind: 'youtube.channel',
      type: 'youtube',
      source: { id: 'UC-no-retry', url: 'https://www.youtube.com/channel/UC-no-retry/videos', title: '無重試' },
      parentId: null,
      scope: { trigger: 'manual' },
    })).job.id);
    await expect(manager.retry(nonRetryable.id)).rejects.toMatchObject({ code: 'job_not_retryable' });
  });
});

describe('JobManager persistence and write failures', () => {
  it('persists accepted jobs and events, and marks unfinished jobs interrupted on reopen', async () => {
    const directory = await resources.tempDir('xr-jobs-');
    const records = resources.trackStore(await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog() }));
    const { manager, source, collect } = setup({ records, limits: { discovery: 1, capture: 1 } });
    source.channelVideos.set('UC-STOP', listedVideos(2, 's'));
    const accepted = await collect(channel('UC-STOP', '停止中的頻道'));

    const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8'));
    expect(onDisk.jobs.map((job: { id: string }) => job.id)).toContain(accepted.job.id);

    await source.holds.reach([videoId(0, 's')]);
    source.release(videoId(0, 's'));
    await eventually(() => expect(manager.get(accepted.job.id).progress?.done).toBe(1));
    await records.jobs.flush();
    await records.activity.flush();

    const reopenedRecords = resources.trackStore(await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog() }));
    const channelJob = reopenedRecords.jobs.get(accepted.job.id)!;
    expect(channelJob).toMatchObject({ state: 'interrupted', source: { title: '停止中的頻道' }, progress: { done: 1, created: 1 } });
    expect(channelJob.items?.map((item) => item.state)).toEqual(['completed', 'interrupted']);
    expect(reopenedRecords.jobs.list(VAULT, VAULT_ID).filter((job) => job.state === 'interrupted').length).toBeGreaterThanOrEqual(2);

    await reopenedRecords.activity.flush();
    const events = await readEventFiles(directory);
    expect(events.map((event) => event.eventType)).toEqual(expect.arrayContaining([
      'job.accepted', 'job.started', 'channel.discovered', 'document.saved', 'job.completed', 'job.interrupted',
    ]));
    expect(events[0]).toEqual(expect.objectContaining({ eventId: expect.any(String), timestamp: expect.any(String), vaultPath: VAULT }));
  });

  it('does not flush buffered activity events early when job state is flushed', async () => {
    const directory = await resources.tempDir('xr-jobs-activity-flush-');
    let appends = 0;
    const activity = resources.trackStore(await ActivityLog.open(directory, {
      log: recordingLog(),
      timers: timersAfter(() => () => undefined),
      append: async (file, data) => { appends += 1; await appendFile(file, data); },
    }));
    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, activity, recordingLog()));
    const { manager } = setup({ store, holdCaptures: false });

    await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl(videoId(1, 'b')))).job.id);
    await store.flush();
    expect(appends).toBe(0);

    await activity.flush();
    expect(appends).toBe(1);
    expect((await readEventFiles(directory)).map((event) => event.eventType)).toEqual(expect.arrayContaining(['job.accepted', 'document.saved', 'job.completed']));
  });

  it('writes fresh jobs after quarantining a corrupt jobs.json and hides checkpoint from JobView', async () => {
    const directory = await resources.tempDir('xr-jobs-corrupt-');
    await writeFile(path.join(directory, 'jobs.json'), '{"version":99,"jobs":[]}');
    const records = resources.trackStore(await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog() }));
    const { manager } = setup({ records, holdCaptures: false });

    const done = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl(videoId(9)))).job.id);
    await records.jobs.flush();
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
  });

  describe('when jobs.json cannot be written', () => {
    const blockWrites = async (folder: string) => { await rm(folder, { recursive: true, force: true }); await writeFile(folder, ''); };
    const allowWrites = async (folder: string) => { await rm(folder, { force: true }); await mkdir(folder); };

    function holdNextCommit(store: JobStore) {
      let entered!: () => void;
      let proceed!: () => void;
      let reject!: (error: Error) => void;
      const started = new Promise<void>((onEnter) => { entered = onEnter; });
      const original = store.commit.bind(store);
      vi.spyOn(store, 'commit').mockImplementationOnce(async (entries) => {
        entered();
        await new Promise<void>((onResolve, onReject) => {
          proceed = onResolve;
          reject = onReject;
        });
        await original(entries);
      });
      return { started, resolve: () => proceed(), reject: (error: Error) => reject(error) };
    }

    async function failedJob(options: {
      index: number;
      disk?: boolean;
      limits?: Partial<JobLimits>;
    }) {
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const storeLog = recordingLog();
      const changes: Array<{ kind: string; id?: string }> = [];
      const directory = options.disk ? await resources.tempDir('xr-jobs-unwritable-') : null;
      const store = resources.trackStore(directory
        ? await JobStore.open(directory, PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, storeLog, undefined, (change) => changes.push(change))
        : JobStore.memory(PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, storeLog, undefined, (change) => changes.push(change)));
      const world = setup({ store, holdCaptures: false, ...(options.limits ? { limits: options.limits } : {}) });
      const id = videoId(options.index);
      world.source.captureFailures.set(id, [new CollectorError('no_subtitles', '沒有字幕。')]);
      const failed = await waitForJobSettled(world.manager, (await world.manager.submitItem('youtube', watchUrl(id))).job.id);
      await store.flush();
      const updatedBefore = world.manager.get(failed.id).updatedAt;
      const clearTracking = () => {
        events.length = 0;
        storeLog.records.length = 0;
        changes.length = 0;
      };
      clearTracking();
      return { ...world, id, failed, directory, store, events, storeLog, changes, updatedBefore, clearTracking };
    }

    it('refuses a submit with jobs_write_failed rather than accept a job a stop would lose, still starts the job, and a later submit joins it once writing works', async () => {
      const directory = await resources.tempDir('xr-jobs-unwritable-');
      const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));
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
      await waitForJobSettled(manager, again.job.id);
    });

    it('fails a running job whose progress cannot be written, and closing still finishes', async () => {
      const directory = await resources.tempDir('xr-jobs-unwritable-');
      const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));
      const { manager, source } = setup({ store });
      const id = videoId(2);
      const submission = await manager.submitItem('youtube', watchUrl(id));
      await source.holds.started(id);
      await store.flush();
      await blockWrites(directory);
      source.release(id);
      expect(await waitForJobSettled(manager, submission.job.id)).toMatchObject({ state: 'failed', error: { code: 'jobs_write_failed' } });
      await manager.close();
    });

    it('keeps dismiss state unchanged and emits no change notifications or events when commit fails, then succeeds once writes recover', async () => {
      const { manager, directory, failed, updatedBefore, events, storeLog, changes } = await failedJob({ index: 3, disk: true });

      await blockWrites(directory!);
      await expect(manager.dismiss(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      const logsAtReject = storeLog.records.length;
      await flushMicrotasks();
      expect(logsAtReject).toBe(1);
      expect(storeLog.records).toHaveLength(logsAtReject);
      expect(changes).toEqual([]);
      expect(manager.get(failed.id)).toMatchObject({ dismissedAt: null, updatedAt: updatedBefore });
      expect((await manager.overview()).failed.map((entry) => entry.jobId)).toContain(failed.id);
      expect(events.map((entry) => entry.eventType)).not.toContain('job.dismissed');

      await allowWrites(directory!);
      const dismissed = await manager.dismiss(failed.id);
      expect(dismissed.dismissedAt).not.toBeNull();
      expect(changes).toEqual([expect.objectContaining({ kind: 'job', id: failed.id })]);
      expect((await manager.overview()).failed.map((entry) => entry.jobId)).not.toContain(failed.id);
      expect(events.filter((entry) => entry.eventType === 'job.dismissed')).toHaveLength(1);
      const onDisk = JSON.parse(await readFile(path.join(directory!, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
      expect(onDisk.find((job) => job.id === failed.id)?.dismissedAt).toBe(dismissed.dismissedAt);
    });

    it('keeps retry state unchanged and emits no change notifications or events when commit fails, then retries cleanly once writes recover', async () => {
      const { manager, source, store, directory, failed, updatedBefore, events, storeLog, changes } = await failedJob({ index: 4, disk: true });
      const capturesBefore = source.captures.length;

      await blockWrites(directory!);
      await expect(manager.retry(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      const logsAtReject = storeLog.records.length;
      await flushMicrotasks();
      expect(storeLog.records).toHaveLength(logsAtReject);
      expect(changes).toEqual([]);
      expect(manager.get(failed.id)).toMatchObject({ retriedBy: null, updatedAt: updatedBefore });
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(manager.isBusy()).toBe(false);
      expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
      expect(source.captures).toHaveLength(capturesBefore);
      expect(events.map((entry) => entry.eventType)).toEqual([]);

      await allowWrites(directory!);
      const retried = await manager.retry(failed.id);
      expect(retried.deduplicated).toBe(false);
      expect(manager.get(failed.id).retriedBy).toBe(retried.job.id);
      const settled = await waitForJobSettled(manager, retried.job.id);
      expect(settled).toMatchObject({ state: 'completed', retryOf: failed.id });
      expect(changes.map((entry) => entry.id)).toContain(retried.job.id);
      expect(changes.map((entry) => entry.id)).toContain(failed.id);
      expect(events.map((entry) => entry.eventType).slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
      await store.flush();
      const onDisk = JSON.parse(await readFile(path.join(directory!, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
      expect(onDisk.map((job) => job.id).sort()).toEqual([failed.id, retried.job.id].sort());
    });

    it('keeps a staged retry job out of the runnable queue while commit is in flight even when a same-lane job finishes', async () => {
      const { manager, source, store, id: retriedVideo, failed, events, clearTracking } = await failedJob({ index: 6, limits: { capture: 1 } });
      source.holdAllCaptures = true;

      const blockerVideo = videoId(7);
      const blockerA = await manager.submitItem('youtube', watchUrl(blockerVideo));
      await source.holds.started(blockerVideo);
      const capturesBeforeFail = source.captures.length;
      clearTracking();

      const failingCommit = holdNextCommit(store);
      const failedRetry = manager.retry(failed.id);
      await failingCommit.started;
      source.release(blockerVideo);
      await waitForJobSettled(manager, blockerA.job.id);
      await flushMicrotasks();

      expect(source.captures).toHaveLength(capturesBeforeFail);
      expect(events.filter((entry) => entry.jobId !== blockerA.job.id)).toEqual([]);

      failingCommit.reject(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(failedRetry).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id).retriedBy).toBeNull();
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(manager.list().jobs.map((job) => job.id).sort()).toEqual([blockerA.job.id, failed.id].sort());
      expect(events.filter((entry) => entry.jobId !== blockerA.job.id)).toEqual([]);

      const blockerB = await manager.submitItem('youtube', watchUrl(videoId(8)));
      await source.holds.started(videoId(8));
      clearTracking();

      const committing = holdNextCommit(store);
      const committedRetry = manager.retry(failed.id);
      await committing.started;
      source.release(videoId(8));
      await waitForJobSettled(manager, blockerB.job.id);
      await flushMicrotasks();
      expect(source.captures.filter((capturedId) => capturedId === retriedVideo)).toHaveLength(1);

      committing.resolve();
      const submission = await committedRetry;
      await source.holds.started(retriedVideo);
      source.release(retriedVideo);
      await waitForJobSettled(manager, submission.job.id);

      const retryEvents = events.filter((entry) => entry.jobId === submission.job.id).map((entry) => entry.eventType);
      expect(retryEvents.slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
    });

    it('keeps a staged retry job invisible to stopMatching while commit is in flight and discards it cleanly when commit fails', async () => {
      const { manager, store, failed, events, changes } = await failedJob({ index: 9 });
      const commit = holdNextCommit(store);

      const retrying = manager.retry(failed.id);
      await commit.started;
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(manager.isBusy()).toBe(false);
      expect(changes).toEqual([]);
      manager.stopMatching(() => true, 'subscription_paused');
      expect(events).toEqual([]);

      commit.reject(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(retrying).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id).retriedBy).toBeNull();
      expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
      expect(events).toEqual([]);
      expect(changes).toEqual([]);

      const retried = await manager.retry(failed.id);
      expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({ state: 'completed' });
    });

    it('keeps a staged retry job invisible to close while commit is in flight and discards it cleanly when commit fails', async () => {
      const { manager, store, failed, events, changes } = await failedJob({ index: 10 });
      const commit = holdNextCommit(store);

      const retrying = manager.retry(failed.id);
      await commit.started;
      await manager.close();
      expect(events).toEqual([]);

      commit.reject(new CollectorError('jobs_write_failed', '無法寫入工作紀錄。'));
      await expect(retrying).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id).retriedBy).toBeNull();
      expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
      expect(events).toEqual([]);
      expect(changes).toEqual([]);
    });

    it('interrupts an already-committed retry job without starting it or running afterCommit when close() completes during commit', async () => {
      const events: Array<{ eventType: string; jobId?: string | null }> = [];
      const store = resources.trackStore(JobStore.memory(PRODUCT_SOURCES, { event: (entry) => events.push(entry) }, recordingLog()));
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
      const failed = await waitForJobSettled(manager, (await manager.submitJob({
        kind: 'youtube.channel',
        type: 'youtube',
        source: { id: 'UC-close-during-flush', url: 'https://www.youtube.com/channel/UC-close-during-flush/videos', title: '關閉競態' },
        parentId: null,
        scope: { trigger: 'manual' },
      })).job.id);
      events.length = 0;

      const commit = holdNextCommit(store);
      const retrying = manager.retry(failed.id);
      await commit.started;
      await manager.close();
      commit.resolve();

      const submission = await retrying;
      expect(manager.get(submission.job.id)).toMatchObject({ state: 'interrupted', error: { code: 'interrupted' } });
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(events.map((entry) => entry.eventType)).toEqual(['job.interrupted']);
      expect(afterCommit).not.toHaveBeenCalled();
    });

    it('keeps an existing deduplicated job intact while leaving retriedBy unchanged when retry commit fails, then links it once writes recover', async () => {
      const { manager, source, store, directory, id, failed, updatedBefore, events, changes, clearTracking } = await failedJob({ index: 5, disk: true });
      source.holdAllCaptures = true;
      const active = await manager.submitItem('youtube', watchUrl(id));
      await source.holds.started(id);
      await store.flush();
      clearTracking();

      await blockWrites(directory!);
      await expect(manager.retry(failed.id)).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id)).toMatchObject({ retriedBy: null, updatedAt: updatedBefore });
      expect(manager.unfinishedJobs().map((job) => job.id)).toEqual([active.job.id]);
      expect(manager.get(active.job.id)).toMatchObject({ state: 'running' });
      expect(events.map((entry) => entry.eventType)).toEqual([]);
      expect(changes).toEqual([]);

      await allowWrites(directory!);
      const retried = await manager.retry(failed.id);
      expect(retried).toMatchObject({ deduplicated: true, job: { id: active.job.id } });
      expect(manager.get(failed.id).retriedBy).toBe(active.job.id);
      expect(events.map((entry) => entry.eventType)).toEqual(['job.retry_requested']);

      source.release(id);
      expect(await waitForJobSettled(manager, active.job.id)).toMatchObject({ state: 'completed' });
    });

    it('rejects a concurrent submitItem that joins a staged retry when its commit fails, leaving no phantom job', async () => {
      const { manager, store, directory, id, failed, updatedBefore, changes } = await failedJob({ index: 11, disk: true });
      await blockWrites(directory!);
      const commit = holdNextCommit(store);

      const retrying = manager.retry(failed.id);
      await commit.started;
      const joined = manager.submitItem('youtube', watchUrl(id));

      commit.resolve();
      await expect(retrying).rejects.toMatchObject({ code: 'jobs_write_failed' });
      await expect(joined).rejects.toMatchObject({ code: 'jobs_write_failed' });
      expect(manager.get(failed.id)).toMatchObject({ retriedBy: null, updatedAt: updatedBefore });
      expect(manager.list().jobs.map((job) => job.id)).toEqual([failed.id]);
      expect(manager.unfinishedJobs()).toEqual([]);
      expect(changes).toEqual([]);
    });

    it('serializes back-to-back retries so a second retry after a failed commit creates and runs a real job', async () => {
      const { manager, store, directory, failed } = await failedJob({ index: 12, disk: true });
      await blockWrites(directory!);
      const firstCommit = holdNextCommit(store);

      const firstRetry = manager.retry(failed.id);
      await firstCommit.started;
      const secondRetry = manager.retry(failed.id);

      const firstOutcome = firstRetry.catch((error: unknown) => error);
      const secondCommit = holdNextCommit(store);
      firstCommit.resolve();
      expect(await firstOutcome).toMatchObject({ code: 'jobs_write_failed' });

      await secondCommit.started;
      await allowWrites(directory!);
      secondCommit.resolve();

      const retried = await secondRetry;
      expect(retried.deduplicated).toBe(false);
      expect(manager.get(failed.id).retriedBy).toBe(retried.job.id);
      expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({ state: 'completed', retryOf: failed.id });
    });

    it('preserves dismissedAt when retry runs concurrently with dismiss, and rejects dismiss after retry commits', async () => {
      const first = await failedJob({ index: 13, disk: true });
      const dismissCommit = holdNextCommit(first.store);
      const dismissing = first.manager.dismiss(first.failed.id);
      await dismissCommit.started;
      const retrying = first.manager.retry(first.failed.id);

      dismissCommit.resolve();
      const dismissed = await dismissing;
      const retried = await retrying;
      await waitForJobSettled(first.manager, retried.job.id);
      expect(first.manager.get(first.failed.id)).toMatchObject({
        dismissedAt: dismissed.dismissedAt,
        retriedBy: retried.job.id,
      });

      const second = await failedJob({ index: 14, disk: true });
      const retryCommit = holdNextCommit(second.store);
      const secondRetrying = second.manager.retry(second.failed.id);
      await retryCommit.started;
      const secondDismissing = second.manager.dismiss(second.failed.id);

      retryCommit.resolve();
      const secondRetried = await secondRetrying;
      await expect(secondDismissing).rejects.toMatchObject({ code: 'job_not_dismissable' });
      await waitForJobSettled(second.manager, secondRetried.job.id);
      expect(second.manager.get(second.failed.id)).toMatchObject({
        dismissedAt: null,
        retriedBy: secondRetried.job.id,
      });
    });
  });
});
