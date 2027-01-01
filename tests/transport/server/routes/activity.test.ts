// Broken, the Activity and Jobs pages and Agents receive misrouted views, unchecked query parameters,
// or wrong HTTP status codes for expired activity groups and job retries.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityAccess, ActivityCheckSummary, ActivityLogHealth } from '../../../../src/shared/activity/activity-types.js';
import type { JobView } from '../../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { CollectionJobs } from '../../../../src/transport/server/routes/jobs.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const HEALTH: ActivityLogHealth = { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 };
const STUB_GROUP: ActivityCheckSummary = {
  kind: 'check', groupId: 'grp-1', jobId: 'check-1', sourceType: 'youtube', subscriptionId: 'UC-summary',
  sourceTitle: '摘要頻道', trigger: 'scheduled', result: 'empty', created: 0, existing: 5, failed: 0, skipped: 0,
  count: 2, firstFinishedAt: '2026-10-15T00:00:00.000Z', lastFinishedAt: '2026-10-15T00:30:00.000Z',
  severity: 'info', errorCode: null, message: '沒有新影片。',
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubJob = (id: string, retryOf: string | null = null): JobView => ({
  id, kind: 'youtube.video', state: 'queued', phase: null, vaultPath: '/vault', vaultId: 'vault-id', parentId: null,
  source: { type: 'youtube', id: 'kkkkkkkkkkk', url: 'https://youtu.be/kkkkkkkkkkk', title: null, publisher: null },
  createdAt: '2026-10-15T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-10-15T00:00:00.000Z',
  progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
  retry: null, wait: null, recovery: null, retryOf, dismissedAt: null, retriedBy: null,
});

describe('activity and job routes (A-T8, A-T10)', () => {
  it('routes view=summary vs raw (switching back to raw when jobId is set) and forwards group detail and 410 expiry', async () => {
    const query = vi.fn(async () => ({ view: 'raw' as const, events: [], nextCursor: null, retentionDays: 30, log: HEALTH }));
    const summary = vi.fn(async () => ({ view: 'summary' as const, entries: [], nextCursor: null, retentionDays: 30, log: HEALTH }));
    const group = vi.fn(async (groupId: string) => {
      if (groupId === 'unknown') throw new CollectorError('activity_group_expired', '找不到這個摘要群組。');
      return { group: STUB_GROUP, checks: [], nextCursor: 'next-1', retentionDays: 30 };
    });
    const health: ActivityLogHealth = { dropped: 2, lastFailureAt: '2026-10-15T00:00:00.000Z', lastError: 'disk full', skippedLines: 1 };
    const activity: ActivityAccess = { query, summary, group, health: () => health };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { activity } });
    cleanups.push(() => app.close());

    expect((await app.inject('/api/health')).json().activityLog).toEqual(health);

    expect((await app.inject('/api/activity?limit=10')).json().view).toBe('raw');
    expect(query).toHaveBeenLastCalledWith({ view: 'raw', limit: 10 });

    expect((await app.inject('/api/activity?view=raw&limit=10')).json().view).toBe('raw');
    expect(query).toHaveBeenLastCalledWith({ view: 'raw', limit: 10 });

    expect((await app.inject('/api/activity?view=summary&sourceType=youtube&subscriptionId=UC-summary&limit=1')).json().view).toBe('summary');
    expect(summary).toHaveBeenCalledWith({ view: 'summary', sourceType: 'youtube', subscriptionId: 'UC-summary', limit: 1 });

    expect((await app.inject('/api/activity?view=summary&jobId=check-0&limit=10')).json().view).toBe('raw');
    expect(query).toHaveBeenLastCalledWith({ view: 'raw', jobId: 'check-0', limit: 10 });
    expect(summary).toHaveBeenCalledTimes(1);

    const detail = await app.inject('/api/activity/groups/grp-1?limit=5&cursor=cur-1&severity=debug,error');
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ group: STUB_GROUP, checks: [], nextCursor: 'next-1', retentionDays: 30 });
    expect(group).toHaveBeenCalledWith('grp-1', 5, 'cur-1', ['debug', 'error']);

    const expired = await app.inject('/api/activity/groups/unknown');
    expect([expired.statusCode, expired.json().error.code]).toEqual([410, 'activity_group_expired']);
  });

  it('validates /api/activity, /api/activity/groups and /api/jobs/summary query parameters and forwards retry status codes', async () => {
    const query = vi.fn(async () => ({ view: 'raw' as const, events: [], nextCursor: null, retentionDays: 30, log: HEALTH }));
    const group = vi.fn(async () => ({ group: STUB_GROUP, checks: [], nextCursor: null, retentionDays: 30 }));
    const activity: ActivityAccess = {
      query,
      summary: vi.fn(async () => ({ view: 'summary' as const, entries: [], nextCursor: null, retentionDays: 30, log: HEALTH })),
      group,
      health: () => HEALTH,
    };
    const jobsSummary = vi.fn((since: string) => ({ active: 0, completed: 1, failed: 0, since }));
    const retry = vi.fn(async (id: string) => {
      if (id === 'failed-1') return { deduplicated: false, job: stubJob('retry-1', 'failed-1') };
      if (id === 'done-1') throw new CollectorError('job_not_retryable', '工作無法重試。');
      throw new CollectorError('job_not_found', '找不到工作。');
    });
    const jobs = serviceStub<CollectionJobs>({ summary: jobsSummary, retry });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { activity, jobs },
      listener: { agentAuthorize: acceptsBearer('agent-token-for-tests') },
    });
    cleanups.push(() => app.close());
    const headers = { authorization: 'Bearer agent-token-for-tests' };

    expect((await app.inject('/api/activity')).statusCode).toBe(401);

    const retried = await app.inject({ method: 'POST', url: '/api/jobs/failed-1/retry', headers });
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toMatchObject({ deduplicated: false, job: { id: 'retry-1', retryOf: 'failed-1' } });
    expect(retry).toHaveBeenCalledWith('failed-1');

    const notRetryable = await app.inject({ method: 'POST', url: '/api/jobs/done-1/retry', headers });
    expect([notRetryable.statusCode, notRetryable.json().error.code]).toEqual([409, 'job_not_retryable']);

    const missing = await app.inject({ method: 'POST', url: '/api/jobs/nope/retry', headers });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'job_not_found']);

    const summary = await app.inject({ method: 'GET', url: '/api/jobs/summary?since=2000-01-01T00:00:00Z', headers });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toEqual({ summary: { active: 0, completed: 1, failed: 0, since: '2000-01-01T00:00:00Z' } });
    expect(jobsSummary).toHaveBeenCalledWith('2000-01-01T00:00:00Z');

    for (const q of [
      'view=invalid', 'severity=fatal', 'severity=', 'eventType=Bad-Type', 'since=2026-10-15', 'until=yesterday',
      'limit=0', 'limit=101', 'unknown=1', '=1', '=1&bogus=2', 'cursor=', `cursor=${'a'.repeat(501)}`,
      `jobId=${'x'.repeat(201)}`, 'severity=info&severity=error',
    ]) {
      const response = await app.inject({ method: 'GET', url: `/api/activity?${q}`, headers });
      expect([response.statusCode, response.json().error.code], q).toEqual([400, 'invalid_request']);
    }
    for (const q of ['=1', '=1&bogus=2', 'limit=0', 'severity=fatal', 'unknown=1', 'cursor=', `cursor=${'a'.repeat(501)}`]) {
      const response = await app.inject({ method: 'GET', url: `/api/activity/groups/any?${q}`, headers });
      expect([response.statusCode, response.json().error.code], q).toEqual([400, 'invalid_request']);
    }
    for (const q of ['since=today', 'since=2026-10-15', 'unknown=1', '=1']) {
      const response = await app.inject({ method: 'GET', url: `/api/jobs/summary?${q}`, headers });
      expect([response.statusCode, response.json().error.code], q).toEqual([400, 'invalid_request']);
    }
    expect(query).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();
  });
});
