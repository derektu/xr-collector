// Broken, the jobs board exposes unrelated status or error fields across running, queued and failed entries, or lists incomplete failed records.
import { describe, expect, it } from 'vitest';
import { failedJobs, jobOverview } from '../../../src/domain/jobs/job-board.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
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
});
