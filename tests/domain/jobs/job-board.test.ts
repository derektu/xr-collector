// Broken, the jobs board exposes unrelated status or error fields across running, queued and failed entries, lists incomplete failed records, mispaginates top-level jobs, or miscounts job summaries.
import { describe, expect, it } from 'vitest';
import { failedJobs, jobOverview, jobPage, jobSummary } from '../../../src/domain/jobs/job-board.js';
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

function stored(overrides: Partial<JobView>): CollectionJob {
  return { ...job(overrides), checkpoint: null };
}

function failedItem(id: string, overrides: Partial<JobView> = {}): JobView {
  return job({
    id,
    kind: 'youtube.video',
    state: 'failed',
    source: { type: 'youtube', id, url: `https://www.youtube.com/watch?v=${id}`, title: null, publisher: null },
    startedAt: '2026-10-20T07:20:00.000Z',
    finishedAt: '2026-10-20T07:21:00.000Z',
    result: { kind: 'failed', outcome: 'failed' },
    error: { code: 'no_subtitles', message: '沒有字幕。' },
    ...overrides,
  });
}

function failedAdd(
  id: string,
  type: 'rss' | 'youtube',
  url: string,
  minute: number,
  error = type === 'rss'
    ? { code: 'feed_not_found', message: '找不到。' }
    : { code: 'invalid_subscription', message: '找不到頻道。' },
): JobView {
  return job({
    id,
    kind: type === 'rss' ? 'rss.feed-add' : 'youtube.channel-add',
    state: 'failed',
    source: { type, id: null, url, title: null, publisher: null },
    createdAt: `2026-10-20T07:${String(minute).padStart(2, '0')}:00.000Z`,
    finishedAt: `2026-10-20T07:${String(minute + 1).padStart(2, '0')}:00.000Z`,
    error,
  });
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
    const failed = failedItem('failed-item', {
      source: { type: 'youtube', id: 'v3', url: 'https://www.youtube.com/watch?v=v3', title: 'Broken', publisher: 'Pub' },
    });

    const overview = await jobOverview([runningCheck, queuedItem, failed], context);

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
    const missingError = failedItem('no-error', {
      source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: null, publisher: null },
      finishedAt: '2026-10-20T07:30:00.000Z',
      error: null,
    });
    const missingFinishedAt = failedItem('no-finish', {
      source: { type: 'youtube', id: 'v2', url: 'https://www.youtube.com/watch?v=v2', title: null, publisher: null },
      finishedAt: null,
      error: { code: 'capture_failed', message: '失敗。' },
    });

    expect(await failedJobs([missingError, missingFinishedAt], context)).toEqual([]);
  });

  it('keeps RSS failed additions with different path case separate while merging same-path host case and YouTube handles', async () => {
    const listed = await failedJobs([
      failedAdd('rss-upper', 'rss', 'https://example.test/Feed', 1),
      failedAdd('rss-upper-host', 'rss', 'HTTPS://EXAMPLE.TEST/Feed', 5),
      failedAdd('rss-lower', 'rss', 'https://example.test/feed', 3),
      failedAdd('yt-upper', 'youtube', 'https://www.youtube.com/@One', 1),
      failedAdd('yt-lower', 'youtube', 'https://www.youtube.com/@one', 7),
    ], context);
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
    const failed = failedItem('failed-item', {
      source: { type: 'youtube', id: 'v9', url: 'https://www.youtube.com/watch?v=v9', title: 'Broken Video', publisher: 'Channel' },
      startedAt: '2026-10-20T07:12:00.000Z',
      finishedAt: '2026-10-20T07:13:00.000Z',
    });

    const overview = await jobOverview([failedCheck, failed], context);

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
    const records: CollectionJob[] = [
      stored({ id: 'queued-1', state: 'queued' }),
      stored({ id: 'running-1', state: 'running' }),
      stored({ id: 'child-1', state: 'running', parentId: 'running-1' }),
      stored({ id: 'completed-1', state: 'completed', finishedAt: '2026-10-20T07:10:00.000Z' }),
      stored({ id: 'failed-1', state: 'failed', finishedAt: '2026-10-20T07:11:00.000Z' }),
      stored({ id: 'interrupted-1', state: 'interrupted', finishedAt: '2026-10-20T07:12:00.000Z' }),
    ];

    const active = jobPage(records, { state: 'active' }, (entry) => entry);
    expect(active.jobs.map((entry) => entry.id)).toEqual(['queued-1', 'running-1']);

    const all = jobPage(records, { state: 'all' }, (entry) => entry);
    expect(all.jobs.map((entry) => entry.id)).toEqual(['queued-1', 'running-1', 'completed-1', 'failed-1', 'interrupted-1']);
  });

  it('paginates top-level jobs in stored newest-first order with a cursor and rejects a missing cursor', () => {
    const records: CollectionJob[] = [
      stored({ id: 'newest', state: 'completed', createdAt: '2026-10-20T07:03:00.000Z' }),
      stored({ id: 'child', state: 'completed', parentId: 'newest', createdAt: '2026-10-20T07:02:30.000Z' }),
      stored({ id: 'middle', state: 'completed', createdAt: '2026-10-20T07:02:00.000Z' }),
      stored({ id: 'oldest', state: 'completed', createdAt: '2026-10-20T07:01:00.000Z' }),
    ];

    const first = jobPage(records, { limit: 2 }, (entry) => entry);
    expect(first.jobs.map((entry) => entry.id)).toEqual(['newest', 'middle']);
    expect(first.nextCursor).toBe('middle');

    const second = jobPage(records, { limit: 2, cursor: first.nextCursor! }, (entry) => entry);
    expect(second.jobs.map((entry) => entry.id)).toEqual(['oldest']);
    expect(second.nextCursor).toBeNull();

    expect(() => jobPage(records, { cursor: 'stale-cursor' }, (entry) => entry))
      .toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  });
});

describe('jobSummary', () => {
  it('counts active top-level jobs and completions or unretried failures finished at or after the normalized bound', () => {
    const records: CollectionJob[] = [
      stored({ id: 'active-queued', state: 'queued' }),
      stored({ id: 'active-child', state: 'running', parentId: 'active-queued' }),
      stored({ id: 'completed-before', state: 'completed', finishedAt: '2026-10-14T15:59:59.999Z' }),
      stored({ id: 'completed-at-bound', state: 'completed', finishedAt: '2026-10-14T16:00:00.000Z' }),
      stored({ id: 'completed-after', state: 'completed', finishedAt: '2026-10-15T06:00:00.000Z' }),
      stored({ id: 'failed-counted', state: 'failed', finishedAt: '2026-10-15T06:01:00.000Z' }),
      stored({ id: 'failed-retried', state: 'failed', finishedAt: '2026-10-15T06:02:00.000Z', retriedBy: 'retry-1' }),
      stored({ id: 'failed-dismissed', state: 'failed', finishedAt: '2026-10-15T06:03:00.000Z', dismissedAt: '2026-10-15T06:04:00.000Z' }),
      stored({ id: 'interrupted', state: 'interrupted', finishedAt: '2026-10-15T06:05:00.000Z' }),
      stored({ id: 'completed-no-finish', state: 'completed', finishedAt: null }),
    ];

    expect(jobSummary(records, '2026-10-15T00:00:00+08:00')).toEqual({
      active: 1,
      completed: 2,
      failed: 1,
      since: '2026-10-14T16:00:00.000Z',
    });
    expect(jobSummary(records, '2026-10-16T00:00:00+08:00')).toEqual({
      active: 1,
      completed: 0,
      failed: 0,
      since: '2026-10-15T16:00:00.000Z',
    });
  });
});
