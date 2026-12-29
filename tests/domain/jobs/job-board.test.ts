// Broken, the jobs board exposes unrelated status or error fields across running, queued and failed entries, or lists incomplete failed records.
import { describe, expect, it } from 'vitest';
import { failedJobs, jobOverview, jobPage } from '../../../src/domain/jobs/job-board.js';
import type { CollectionJob, JobView } from '../../../src/shared/jobs/job-types.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const NOW = new Date('2026-10-20T08:00:00.000Z');

function job(overrides: Partial<JobView>): JobView {
  return {
    id: 'job-1',
    kind: 'youtube.video',
    state: 'queued',
    phase: null,
    vaultPath: '/vault',
    vaultId: 'vault-id',
    parentId: null,
    source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: null, publisher: null },
    createdAt: '2026-10-20T07:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-10-20T07:00:00.000Z',
    progress: null,
    scope: null,
    publishedNotBefore: null,
    documentStatus: null,
    items: null,
    result: null,
    error: null,
    retry: null,
    wait: null,
    recovery: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
    ...overrides,
  };
}

const context = {
  sources: PRODUCT_SOURCES,
  now: NOW,
  queueJoinOrder: () => undefined,
  hasDocument: async () => false,
};

describe('jobOverview', () => {
  it('returns active fields on running and queued entries and failure fields on failed entries without cross-branch keys', async () => {
    const runningCheck = job({
      id: 'run-check',
      kind: 'youtube.channel',
      state: 'running',
      phase: 'capture',
      source: { type: 'youtube', id: 'UC1', url: 'https://www.youtube.com/channel/UC1', title: 'Channel', publisher: null },
      startedAt: '2026-10-20T07:10:00.000Z',
      progress: { total: 4, done: 1, created: 1, existing: 0, failed: 0, skipped: 0 },
    });
    const queuedItem = job({
      id: 'queued-item',
      source: { type: 'youtube', id: 'v2', url: 'https://www.youtube.com/watch?v=v2', title: null, publisher: null },
    });
    const failedItem = job({
      id: 'failed-item',
      state: 'failed',
      source: { type: 'youtube', id: 'v3', url: 'https://www.youtube.com/watch?v=v3', title: 'Broken', publisher: 'Pub' },
      startedAt: '2026-10-20T07:20:00.000Z',
      finishedAt: '2026-10-20T07:21:00.000Z',
      result: { kind: 'failed', outcome: 'failed' },
      error: { code: 'no_subtitles', message: '沒有字幕。' },
    });

    const overview = await jobOverview([runningCheck, queuedItem, failedItem], context);

    expect(overview.running).toStrictEqual([{
      jobId: 'run-check',
      type: 'youtube',
      role: 'check',
      title: 'Channel',
      url: 'https://www.youtube.com/channel/UC1',
      publisher: null,
      progress: { done: 1, total: 4 },
      status: { state: 'downloading' },
    }]);
    expect(overview.queued).toStrictEqual([{
      jobId: 'queued-item',
      type: 'youtube',
      role: 'item',
      title: null,
      url: 'https://www.youtube.com/watch?v=v2',
      publisher: null,
      progress: null,
      status: { state: 'queued' },
    }]);
    expect(overview.failed).toStrictEqual([{
      jobId: 'failed-item',
      type: 'youtube',
      role: 'item',
      title: 'Broken',
      url: 'https://www.youtube.com/watch?v=v3',
      publisher: 'Pub',
      error: { code: 'no_subtitles', message: '沒有字幕。' },
      failedAt: '2026-10-20T07:21:00.000Z',
    }]);
  });

  it('omits incomplete failed records from jobs.json that lack an error or finishedAt timestamp', async () => {
    const missingError = job({
      id: 'no-error',
      state: 'failed',
      source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: null, publisher: null },
      finishedAt: '2026-10-20T07:30:00.000Z',
      error: null,
    });
    const missingFinishedAt = job({
      id: 'no-finish',
      state: 'failed',
      source: { type: 'youtube', id: 'v2', url: 'https://www.youtube.com/watch?v=v2', title: null, publisher: null },
      finishedAt: null,
      error: { code: 'capture_failed', message: '失敗。' },
    });

    expect(await failedJobs([missingError, missingFinishedAt], context)).toEqual([]);
  });

  it('keeps RSS failed additions with different path case separate while merging same-path host case and YouTube handles', async () => {
    const rssUpper = job({
      id: 'rss-upper',
      kind: 'rss.feed-add',
      state: 'failed',
      source: { type: 'rss', id: null, url: 'https://example.test/Feed', title: null, publisher: null },
      createdAt: '2026-10-20T07:01:00.000Z',
      finishedAt: '2026-10-20T07:02:00.000Z',
      error: { code: 'feed_not_found', message: '找不到。' },
    });
    const rssUpperHost = job({
      id: 'rss-upper-host',
      kind: 'rss.feed-add',
      state: 'failed',
      source: { type: 'rss', id: null, url: 'HTTPS://EXAMPLE.TEST/Feed', title: null, publisher: null },
      createdAt: '2026-10-20T07:05:00.000Z',
      finishedAt: '2026-10-20T07:06:00.000Z',
      error: { code: 'feed_not_found', message: '找不到。' },
    });
    const rssLower = job({
      id: 'rss-lower',
      kind: 'rss.feed-add',
      state: 'failed',
      source: { type: 'rss', id: null, url: 'https://example.test/feed', title: null, publisher: null },
      createdAt: '2026-10-20T07:03:00.000Z',
      finishedAt: '2026-10-20T07:04:00.000Z',
      error: { code: 'feed_not_found', message: '找不到。' },
    });
    const ytUpper = job({
      id: 'yt-upper',
      kind: 'youtube.channel-add',
      state: 'failed',
      source: { type: 'youtube', id: null, url: 'https://www.youtube.com/@One', title: null, publisher: null },
      createdAt: '2026-10-20T07:01:00.000Z',
      finishedAt: '2026-10-20T07:02:00.000Z',
      error: { code: 'invalid_subscription', message: '找不到頻道。' },
    });
    const ytLower = job({
      id: 'yt-lower',
      kind: 'youtube.channel-add',
      state: 'failed',
      source: { type: 'youtube', id: null, url: 'https://www.youtube.com/@one', title: null, publisher: null },
      createdAt: '2026-10-20T07:07:00.000Z',
      finishedAt: '2026-10-20T07:08:00.000Z',
      error: { code: 'invalid_subscription', message: '找不到頻道。' },
    });

    const listed = await failedJobs([rssUpper, rssUpperHost, rssLower, ytUpper, ytLower], context);
    expect(listed.map((entry) => entry.jobId)).toEqual(['yt-lower', 'rss-upper-host', 'rss-lower']);
  });

  it('excludes failed subscription checks from overview.failed while keeping failed item jobs', async () => {
    const failedCheck = job({
      id: 'failed-check',
      kind: 'youtube.channel',
      state: 'failed',
      source: { type: 'youtube', id: 'UC1', url: 'https://www.youtube.com/channel/UC1', title: 'Channel', publisher: null },
      startedAt: '2026-10-20T07:10:00.000Z',
      finishedAt: '2026-10-20T07:11:00.000Z',
      result: { kind: 'failed', outcome: 'failed' },
      error: { code: 'network_error', message: '連線失敗。' },
    });
    const failedItem = job({
      id: 'failed-item',
      kind: 'youtube.video',
      state: 'failed',
      source: { type: 'youtube', id: 'v9', url: 'https://www.youtube.com/watch?v=v9', title: 'Broken Video', publisher: 'Channel' },
      startedAt: '2026-10-20T07:12:00.000Z',
      finishedAt: '2026-10-20T07:13:00.000Z',
      result: { kind: 'failed', outcome: 'failed' },
      error: { code: 'no_subtitles', message: '沒有字幕。' },
    });

    const overview = await jobOverview([failedCheck, failedItem], context);

    expect(overview.failed.map((entry) => entry.jobId)).toEqual(['failed-item']);
  });

  it('lists a check job waiting to retry under overview.running instead of overview.queued', async () => {
    const retryingCheck = job({
      id: 'retry-check',
      kind: 'rss.feed',
      state: 'queued',
      source: { type: 'rss', id: 'feed-1', url: 'https://example.test/feed.xml', title: 'Example Feed', publisher: null },
      startedAt: '2026-10-20T07:15:00.000Z',
      retry: {
        attempts: 1,
        maxAttempts: 3,
        nextAttemptAt: '2026-10-20T08:05:00.000Z',
        lastError: { code: 'network_error', message: '暫時無法連線。' },
      },
    });
    const freshQueued = job({
      id: 'fresh-queued',
      kind: 'rss.feed',
      state: 'queued',
      source: { type: 'rss', id: 'feed-2', url: 'https://example.test/other.xml', title: 'Other Feed', publisher: null },
    });

    const overview = await jobOverview([retryingCheck, freshQueued], context);

    expect(overview.running).toStrictEqual([{
      jobId: 'retry-check',
      type: 'rss',
      role: 'check',
      title: 'Example Feed',
      url: 'https://example.test/feed.xml',
      publisher: null,
      progress: null,
      status: {
        state: 'retrying',
        at: '2026-10-20T08:05:00.000Z',
        cause: {
          reason: 'failed',
          error: { code: 'network_error', message: '暫時無法連線。' },
          attempt: 2,
          maxAttempts: 3,
        },
      },
    }]);
    expect(overview.queued.map((entry) => entry.jobId)).toEqual(['fresh-queued']);
  });
});

describe('jobPage', () => {
  it('excludes finished jobs and child jobs when state is active, while state=all keeps finished top-level jobs', () => {
    const stored: CollectionJob[] = [
      { ...job({ id: 'queued-1', state: 'queued' }), checkpoint: null },
      { ...job({ id: 'running-1', state: 'running' }), checkpoint: null },
      { ...job({ id: 'child-1', state: 'running', parentId: 'running-1' }), checkpoint: null },
      { ...job({ id: 'completed-1', state: 'completed', finishedAt: '2026-10-20T07:10:00.000Z' }), checkpoint: null },
      { ...job({ id: 'failed-1', state: 'failed', finishedAt: '2026-10-20T07:11:00.000Z' }), checkpoint: null },
      { ...job({ id: 'interrupted-1', state: 'interrupted', finishedAt: '2026-10-20T07:12:00.000Z' }), checkpoint: null },
    ];

    const active = jobPage(stored, { state: 'active' }, (entry) => entry);
    expect(active.jobs.map((entry) => entry.id)).toEqual(['queued-1', 'running-1']);

    const all = jobPage(stored, { state: 'all' }, (entry) => entry);
    expect(all.jobs.map((entry) => entry.id)).toEqual(['queued-1', 'running-1', 'completed-1', 'failed-1', 'interrupted-1']);
  });
});
