// Broken, the UI and Agents cannot subscribe, collect or search, a malformed request starts a job,
// security headers drop off responses, the server answers requests addressed to another host, or the program log keeps a request's query.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { EMPTY_LISTING, withoutDocumentChanges } from '../../support/document-vault-stubs.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import type { Subscription } from '../../../src/shared/subscriptions/subscription-types.js';
import type { DocumentStatus } from '../../../src/shared/documents/document-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createJobManager } from '../../support/job-manager.js';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { createTestHttpApp, startTestServer } from '../../support/api-routes.js';
import type { CapturedTranscript } from '../../../src/domain/sources/youtube/adapter.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { transcriptOf } from '../../support/youtube-documents.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { subscriptionCollection, subscriptionRegistry } from '../../support/subscription-collection.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { recordingLog, type RecordingLog } from '../../support/log.js';

const captured: CapturedTranscript = {
  videoId: 'dQw4w9WgXcQ',
  sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'HTTP 測試',
  channelId: null,
  channelTitle: '測試頻道',
  publishedAt: null,
  languageCode: 'zh-Hant',
  languageName: null,
  subtitleKind: 'automatic',
  bodyMarkdown: '內容',
};

function makeDocumentService(): DocumentService {
  return makeServices().documents;
}

function makeServices(
  captureFailure?: CollectorError, captureGate?: Promise<void>, store: JobStore = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() }).jobs,
) {
  let saved: SavedDocument | null = null;
  const vault: DocumentVault = {
    sources: PRODUCT_SOURCES,
    getByKey: async () => saved,
    add: async (document) => {
      const input = transcriptOf(document);
      saved = {
        id: `youtube:${input.videoId}`,
        type: 'Transcript',
        sourceType: 'youtube',
        title: input.title,
        sourceUrl: input.sourceUrl,
        sourceId: input.videoId,
        publisher: { id: input.channelId, name: input.channelTitle },
        publishedAt: input.publishedAt,
        collectedAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z', revision: 'rev-test', status: 'published', contentExtent: 'full',
        details: { languageCode: input.languageCode, languageName: input.languageName, subtitleKind: input.subtitleKind },
        bodyMarkdown: input.bodyMarkdown,
      };
      return saved;
    },
    ...EMPTY_LISTING,
    read: async () => saved,
    ...withoutDocumentChanges(),
  };
  const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
  const plugins = [youtubePlugin({
    resolveChannel: async () => ({ id: 'UC-http', title: 'HTTP 頻道', url: 'https://www.youtube.com/channel/UC-http/videos' }),
    discover: async () => [],
    capture: async () => {
      await captureGate;
      if (captureFailure) throw captureFailure;
      return captured;
    },
  })];
  const jobs = createJobManager({
    log: recordingLog(),
    vaultPath: '/vault', vaultId: 'vault-id',
    store,
    sources: PRODUCT_SOURCES,
    plugins,
    documents,
  });
  const recorder = new SubscriptionRecorder(PRODUCT_SOURCES).attach(jobs, { plugins, documents });
  const subscriptions = subscriptionRegistry([subscriptionCollection('youtube', {
    add: (url, settings) => recorder.submitAdd('youtube', url, settings as never),
  })]);
  return { documents, jobs, subscriptions };
}

async function settledJob(app: FastifyInstance, id: string) {
  let job: JobView;
  do {
    job = (await app.inject({ method: 'GET', url: `/api/jobs/${id}` })).json().job;
  } while (job.state === 'queued' || job.state === 'running');
  return job;
}

describe('HTTP app', () => {
  it.each<[string, (log: RecordingLog) => Promise<FastifyInstance>, string, string]>([
    ['a matched route, by its pattern', async (log) => {
      const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, device: { log } });
      app.get('/api/test/:id', async () => { throw new Error('disk failure'); });
      return app;
    }, '/api/test/abc?key=s3cr3t', 'Unexpected error answering GET /api/test/:id'],
    ['a request no route matched, by its path', (log) => createTestHttpApp({
      sources: PRODUCT_SOURCES, device: { log, notReady: () => { throw new Error('disk failure'); } },
    }), '/api/no-such-route?key=s3cr3t', 'Unexpected error answering GET /api/no-such-route'],
  ])('records an unexpected error on %s without the query, and answers 500 internal_error', async (_case, start, url, message) => {
    const log = recordingLog();
    const app = await start(log);
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe('internal_error');
    expect(log.records).toEqual([expect.objectContaining({
      level: 'error', source: 'server', message, error: expect.objectContaining({ message: 'disk failure' }),
    })]);
    await app.close();
  });

  it('reads the schedule summary and switches automatic collection through HTTP', async () => {
    const calls: unknown[] = [];
    const scheduleValue = {
      enabled: true as const,
      lastCheck: { type: 'youtube', subscriptionId: 'UC1', title: '頻道一', at: '2026-09-17T00:00:00.000Z' },
      nextCheck: { type: 'youtube', subscriptionId: 'UC2', title: '頻道二', at: '2026-09-17T00:15:00.000Z' },
    };
    const schedule = {
      getSchedule: async () => scheduleValue,
      updateSchedule: async (input: { enabled: boolean }) => {
        calls.push(input);
        return input.enabled ? scheduleValue : { enabled: false as const, lastCheck: scheduleValue.lastCheck };
      },
      runNow: async () => [],
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService(), schedule } });

    const read = await app.inject({ method: 'GET', url: '/api/schedule' });
    const updated = await app.inject({ method: 'PUT', url: '/api/schedule', payload: { enabled: false } });
    const rejected = await Promise.all([
      { enabled: false, intervalMinutes: 60 }, { backfillDays: 7 }, { backfillMaxItems: 5 }, { enabled: 'no' }, {}, { interval: 30 },
    ].map((payload) => app.inject({ method: 'PUT', url: '/api/schedule', payload })));

    const connectivityWithoutService = { state: 'online', checkedAt: null };
    expect(read.json()).toEqual({ schedule: { ...scheduleValue, connectivity: connectivityWithoutService } });
    expect(updated.json()).toEqual({ schedule: { enabled: false, lastCheck: scheduleValue.lastCheck, connectivity: connectivityWithoutService } });
    for (const response of rejected) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
    expect(calls).toEqual([{ enabled: false }]);
    await app.close();
  });

  it('manages channels and starts a channel collection run through HTTP', async () => {
    const savedChannel = {
      id: 'UC-channel-one',
      title: '頻道一',
      url: 'https://www.youtube.com/channel/UC-channel-one/videos',
      enabled: true,
      addedAt: '2026-09-17T00:00:00.000Z',
      updatedAt: '2026-09-17T00:00:00.000Z',
      settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const },
      nextCheckAt: null,
      lastDispatchedAt: null,
      lastCheckedAt: null,
      checkFailures: null,
      autoPausedAt: null,
    };
    const run = {
      id: 'run-1',
      status: 'running' as const,
      channelIds: [savedChannel.id],
      currentChannelId: savedChannel.id,
      totalVideos: 2,
      processedVideos: 1,
      created: 1,
      existing: 0,
      failed: 0,
      results: [],
      startedAt: '2026-09-17T00:00:00.000Z',
      completedAt: null,
    };
    const job = (id: string): JobView => ({
      id, kind: 'youtube.channel', state: 'queued', phase: null, vaultPath: '/vault', vaultId: 'vault-id', parentId: null,
      source: { type: 'youtube', id: savedChannel.id, url: savedChannel.url, title: savedChannel.title, publisher: null },
      createdAt: '2026-09-17T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-09-17T00:00:00.000Z',
      progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
      retry: null, wait: null, recovery: null, retryOf: null, dismissedAt: null, retriedBy: null,
    });
    const calls: unknown[] = [];
    const subscription: Subscription = {
      ...savedChannel, status: 'tracking', checkStatus: { state: 'scheduled', nextCheckAt: '2026-09-17T01:00:00.000Z' }, capturing: false,
      lastError: null, checkFailures: null, autoPausedAt: null, activeJob: null, documentCount: 3, lastCollectedAt: null,
    };
    const channels = subscriptionCollection('youtube', {
      list: async () => [savedChannel],
      checkable: async () => [savedChannel],
      listSubscriptions: async () => [subscription],
      preview: async (url: string) => {
        calls.push(['preview', url]);
        if (url.includes('watch')) throw new CollectorError('invalid_subscription', '請輸入 YouTube 頻道網址或 @handle。');
        return {
          type: 'youtube',
          target: { id: savedChannel.id, title: savedChannel.title, url: savedChannel.url },
          subscription: { enabled: true, settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' } },
          settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
          autoCollection: true,
        };
      },
      add: async (url: string) => {
        calls.push(['add', url]);
        return { job: { ...job('add-1'), kind: 'youtube.channel-add' as const }, deduplicated: false };
      },
      setEnabled: async (id: string, enabled: boolean) => {
        calls.push(['enabled', id, enabled]);
        return { subscription: { ...savedChannel, enabled }, submission: null };
      },
      remove: async (id: string) => {
        calls.push(['remove', id]);
        return { documentsKept: 3, documentsDeleted: 0, documentsFailed: 0 };
      },
      startRun: async (request: { trigger: string; subscriptionIds?: string[] }) => {
        calls.push(['run', request]);
        return [{ job: job('run-1'), deduplicated: false }];
      },
    });
    const schedule = {
      getSchedule: async () => { throw new Error('unused'); },
      updateSchedule: async () => { throw new Error('unused'); },
      runNow: async () => {
        calls.push(['check-all']);
        return [{ job: job('run-2'), deduplicated: false }];
      },
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService(), subscriptions: subscriptionRegistry([channels]), schedule } });

    const previewed = await app.inject({
      method: 'POST', url: '/api/subscription-previews', payload: { url: '@channel-one' },
    });
    const previewVideo = await app.inject({
      method: 'POST', url: '/api/subscription-previews', payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    });
    const checkedAll = await app.inject({ method: 'POST', url: '/api/subscription-checks' });

    const added = await app.inject({
      method: 'POST',
      url: '/api/subscriptions',
      payload: { url: 'https://www.youtube.com/@channel-one' },
    });
    const listed = await app.inject({
      method: 'GET',
      url: '/api/subscriptions?type=youtube',
    });
    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/subscriptions/youtube/${savedChannel.id}`,
      payload: { enabled: false },
    });
    const started = await app.inject({
      method: 'POST',
      url: '/api/subscription-checks',
      payload: { subscriptions: [{ type: 'youtube', id: savedChannel.id }] },
    });
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/subscriptions/youtube/${savedChannel.id}`,
    });

    expect(added.statusCode).toBe(202);
    expect(added.json()).toMatchObject({ deduplicated: false, job: { id: 'add-1', kind: 'youtube.channel-add' } });
    expect(previewed.json()).toMatchObject({ preview: { type: 'youtube', target: { title: '頻道一' }, subscription: { enabled: true } } });
    expect(previewVideo.statusCode).toBe(400);
    expect(checkedAll.statusCode).toBe(202);
    expect(checkedAll.json()).toMatchObject({ submissions: [{ job: { id: 'run-2' } }] });
    expect(listed.json()).toEqual({
      subscriptions: [{ ...subscription, type: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道' }],
      pending: [], unsubscribed: { documentCount: 0, lastCollectedAt: null }, types: [{ type: 'youtube', count: 1 }],
    });
    expect(disabled.json()).toMatchObject({ subscription: { id: savedChannel.id, enabled: false }, submission: null });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ submissions: [{ deduplicated: false, job: { id: 'run-1', state: 'queued' } }] });
    expect(removed.json()).toEqual({ removed: true, documentsKept: 3, documentsDeleted: 0, documentsFailed: 0 });
    expect(calls).toEqual([
      ['preview', '@channel-one'],
      ['preview', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
      ['check-all'],
      ['add', 'https://www.youtube.com/@channel-one'],
      ['enabled', savedChannel.id, false],
      ['run', { trigger: 'manual', subscriptionIds: [savedChannel.id] }],
      ['remove', savedChannel.id],
    ]);
    await app.close();
  });

  it('changes settings before resuming in one request, so the check the resume starts collects the new range', async () => {
    let record = {
      id: 'UC-paused', title: '暫停頻道', url: 'https://www.youtube.com/channel/UC-paused/videos', enabled: false,
      addedAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z', settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as DocumentStatus },
      nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null,
    };
    const resumedWithRange: number[] = [];
    const channels = subscriptionCollection('youtube', {
      updateSettings: async (_id, patch) => {
        record = { ...record, settings: { ...record.settings, ...patch } };
        return record;
      },
      setEnabled: async (_id, enabled) => {
        resumedWithRange.push(record.settings.backfillDays);
        record = { ...record, enabled };
        return { subscription: record, submission: null };
      },
    });
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService(), subscriptions: subscriptionRegistry([channels]) } });

    const resumed = await app.inject({
      method: 'PATCH', url: `/api/subscriptions/youtube/${record.id}`, payload: { enabled: true, settings: { backfillDays: 45 } },
    });

    expect(resumed.json()).toMatchObject({ subscription: { enabled: true, settings: { backfillDays: 45 } } });
    expect(resumedWithRange).toEqual([45]);
    await app.close();
  });

  it('searches with stable source filters, published dates and page bounds', async () => {
    const searchRequests: unknown[] = [];
    const hit = {
      id: 'youtube:dQw4w9WgXcQ',
      type: 'Transcript' as const,
      sourceType: 'youtube' as const,
      sourceId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: '搜尋結果',
      publisher: { id: 'UC-test', name: '測試頻道' },
      publishedAt: '2026-09-12T00:00:00.000Z',
      collectedAt: '2026-09-17T00:00:00.000Z',
      status: 'published' as const,
      contentExtent: null,
      details: { languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual' as const },
      snippet: '…符合<mark>條件</mark>的字幕內容…',
    };
    const search = {
      status: () => ({ state: 'ready' as const, indexedDocuments: 2, lastRebuiltAt: null }),
      index: async () => undefined,
      remove: async () => undefined,
      search: async (request: { offset?: number; limit?: number }) => {
        searchRequests.push(request);
        return { hits: [hit], total: 21, statusCounts: { draft: 0, published: 0 }, offset: request.offset ?? 0, limit: request.limit ?? 50 };
      },
      rebuild: async () => undefined,
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService(), search } });

    const response = await app.inject({
      method: 'GET',
      url: '/api/search?q=%E6%A2%9D%E4%BB%B6&sourceType=youtube&publisherId=UC-test&publishedFrom=2026-09-01&publishedTo=2026-09-30&offset=20&limit=20',
    });

    expect(response.statusCode).toBe(200);
    expect(searchRequests).toEqual([
      {
        query: '條件',
        sourceType: 'youtube',
        publisherId: 'UC-test',
        publishedFrom: '2026-09-01',
        publishedTo: '2026-09-30',
        offset: 20,
        limit: 20,
      },
    ]);
    expect(response.json()).toEqual({ hits: [hit], total: 21, statusCounts: { draft: 0, published: 0 }, offset: 20, limit: 20 });

    const whitespace = await app.inject({ method: 'GET', url: `/api/search?q=${encodeURIComponent('\u0085\u00a0　')}` });
    expect(whitespace.statusCode).toBe(200);
    expect(searchRequests.at(-1)).toMatchObject({ query: '', offset: 0, limit: 50 });

    const rejected = await Promise.all([
      '/api/search?q=x&channel=%E6%B8%AC%E8%A9%A6%E9%A0%BB%E9%81%93',
      '/api/search?q=x&publisherId=UC-test',
      '/api/search?q=x&sourceType=x',
      '/api/search?q=x&offset=5&limit=20',
      '/api/search?q=x&sourceType=youtube&sourceType=youtube',
    ].map((url) => app.inject({ method: 'GET', url })));
    expect(rejected.map((item) => [item.statusCode, item.json().error.code])).toEqual(
      Array.from({ length: 5 }, () => [400, 'invalid_request']),
    );
    expect(searchRequests).toHaveLength(2);
    await app.close();
  });

  it('rejects an invalid published-date filter before searching', async () => {
    let searchCount = 0;
    const search = {
      status: () => ({ state: 'ready' as const, indexedDocuments: 0, lastRebuiltAt: null }),
      search: async () => {
        searchCount += 1;
        return { hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 };
      },
      index: async () => undefined,
      remove: async () => undefined,
      rebuild: async () => undefined,
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService(), search } });

    const response = await app.inject({
      method: 'GET',
      url: '/api/search?q=test&publishedFrom=not-a-date',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_request');
    expect(searchCount).toBe(0);
    await app.close();
  });

  it('accepts a video with 202 and exposes its progress through the jobs API', async () => {
    const { documents, jobs } = makeServices();
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs } });
    const response = await app.inject({
      method: 'POST',
      url: '/api/items',
      payload: { url: captured.sourceUrl },
    });

    expect(response.statusCode).toBe(202);
    const { job } = response.json() as { job: JobView };
    expect(job).toMatchObject({ kind: 'youtube.video', state: 'queued', source: { id: 'dQw4w9WgXcQ' } });
    const settled = await settledJob(app, job.id);
    expect(settled).toMatchObject({
      state: 'completed',
      result: { outcome: 'created', documentId: 'youtube:dQw4w9WgXcQ', indexed: true },
    });
    expect((await app.inject({ method: 'GET', url: '/api/jobs?state=all&limit=5' })).json()).toMatchObject({
      jobs: [{ id: job.id }], nextCursor: null,
    });
    await jobs.close();
    await app.close();
  });

  it('classifies a pasted address into a video or channel job', async () => {
    let release!: () => void;
    const { documents, jobs, subscriptions } = makeServices(undefined, new Promise<void>((resolve) => { release = resolve; }));
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, subscriptions } });
    const submit = (url: string) => app.inject({ method: 'POST', url: '/api/submissions', payload: { url } });

    const video = await submit('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123');
    const repeated = await submit('https://youtu.be/dQw4w9WgXcQ');
    const channel = await submit('@http-channel');
    const playlist = await submit('https://www.youtube.com/playlist?list=PL123');

    expect(video.statusCode).toBe(202);
    expect(video.json()).toMatchObject({ deduplicated: false, job: { kind: 'youtube.video' } });
    expect(repeated.json()).toMatchObject({ deduplicated: true, job: { id: video.json().job.id } });
    expect(channel.json()).toMatchObject({ job: { kind: 'youtube.channel-add', source: { url: 'https://www.youtube.com/@http-channel' } } });
    expect(playlist.statusCode).toBe(400);
    expect(playlist.json().error.code).toBe('unsupported_url');
    release();
    await settledJob(app, video.json().job.id);
    await settledJob(app, channel.json().job.id);
    await jobs.close();
    await app.close();
  });

  it('reports a capture failure on the job with a stable error code', async () => {
    const { documents, jobs } = makeServices(new CollectorError('no_subtitles', '沒有字幕'));
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs } });
    const response = await app.inject({
      method: 'POST',
      url: '/api/items',
      payload: { url: captured.sourceUrl },
    });

    expect(response.statusCode).toBe(202);
    expect(await settledJob(app, response.json().job.id)).toMatchObject({
      state: 'failed',
      error: { code: 'no_subtitles', message: '沒有字幕' },
    });
    await jobs.close();
    await app.close();
  });

  it('answers a submit with an error rather than 202 when the job cannot be written', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-http-jobs-'));
    const directory = path.join(root, 'jobs');
    try {
      const store = await JobStore.open(directory, PRODUCT_SOURCES, { event: () => undefined }, recordingLog());
      await writeFile(directory, '');
      const { documents, jobs } = makeServices(undefined, undefined, store);
      const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs } });
      const response = await app.inject({ method: 'POST', url: '/api/items', payload: { url: captured.sourceUrl } });
      expect(response.statusCode).toBe(500);
      expect(response.json().error.code).toBe('jobs_write_failed');
      await jobs.close();
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects malformed requests without accepting a job', async () => {
    const { documents, jobs } = makeServices();
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs } });
    const empty = await app.inject({ method: 'POST', url: '/api/items', payload: {} });
    const channelAsVideo = await app.inject({ method: 'POST', url: '/api/items', payload: { url: '@channel' } });
    const missing = await app.inject({ method: 'GET', url: '/api/jobs/unknown' });

    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.code).toBe('invalid_request');
    expect(channelAsVideo.json().error.code).toBe('invalid_url');
    for (const query of ['state=done', 'cursor=', 'cursor=a&cursor=b', 'state=all&offset=1&offset=2']) {
      const response = await app.inject({ method: 'GET', url: `/api/jobs?${query}` });
      expect([response.statusCode, response.json().error.code], query).toEqual([400, 'invalid_request']);
    }
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('job_not_found');
    expect(jobs.list().jobs).toEqual([]);
    await app.close();
  });

  it('omits Vault business routes when vault services are null while keeping device routes available', async () => {
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: null });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
      for (const response of [
        await app.inject({ method: 'GET', url: '/api/documents' }),
        await app.inject({ method: 'GET', url: '/api/trash' }),
        await app.inject({ method: 'GET', url: '/api/jobs' }),
        await app.inject({ method: 'GET', url: '/api/search/status' }),
        await app.inject({ method: 'POST', url: '/api/pages', payload: { url: 'https://example.com/a', html: '<p>x</p>' } }),
      ]) {
        expect([response.statusCode, response.json().error.code]).toEqual([404, 'not_found']);
      }
    } finally {
      await app.close();
    }
  });
});

describe('Host header', () => {
  it('answers only requests addressed to the server by its loopback name and port', async () => {
    const server = await startTestServer({ sources: PRODUCT_SOURCES, vault: { documents: makeDocumentService() }, port: 0 });
    try {
      const get = (host: string) => server.app.inject({ method: 'GET', url: '/api/health', headers: { host } });
      for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `LOCALHOST:${server.port}`]) {
        expect((await get(host)).statusCode, host).toBe(200);
      }
      for (const host of [`evil.example:${server.port}`, '127.0.0.1:1', '127.0.0.1', `127.0.0.1.evil.example:${server.port}`]) {
        const response = await get(host);
        expect(response.statusCode, host).toBe(403);
        expect(response.json()).toMatchObject({ error: { code: 'forbidden_host' } });
      }
      expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('Security headers', () => {
  const EXPECTED_CSP = "default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'";

  it('sets Cache-Control, X-Content-Type-Options, and Content-Security-Policy on both success and error responses', async () => {
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: { log: recordingLog() },
      vault: { documents: makeDocumentService() },
    });
    app.get('/api/test/boom', async () => { throw new Error('boom'); });
    try {
      const responses = [
        await app.inject({ method: 'GET', url: '/api/health' }),
        await app.inject({ method: 'GET', url: '/api/no-such-route' }),
        await app.inject({ method: 'GET', url: '/api/search?q=x&publishedFrom=invalid' }),
        await app.inject({ method: 'GET', url: '/api/test/boom' }),
      ];
      expect(responses.map((res) => res.statusCode)).toEqual([200, 404, 400, 500]);
      for (const response of responses) {
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['x-content-type-options']).toBe('nosniff');
        expect(response.headers['content-security-policy']).toBe(EXPECTED_CSP);
      }
    } finally {
      await app.close();
    }
  });
});
