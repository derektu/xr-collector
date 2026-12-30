// Broken, the subscription list shows the wrong state, such as queued for a check already running or
// scheduled for one already due.
import { describe, expect, it } from 'vitest';
import { checkStatus, subscriptionBase, subscriptionList, type StatusContext } from '../../../src/domain/subscriptions/subscription-list.js';
import type { CheckActivity } from '../../../src/domain/subscriptions/checks/subscription-work.js';
import type { JobView, WorkStatus } from '../../../src/shared/jobs/job-types.js';
import { workStatus } from '../../../src/shared/jobs/work-status.js';
import type { SubscriptionCheckStatus, SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const now = new Date('2026-10-15T04:00:00.000Z');
const later = '2026-10-15T05:00:00.000Z';
const collecting: CheckActivity = { jobId: 'j', status: { state: 'downloading' }, done: 3, total: 10 };
const waiting: CheckActivity = { ...collecting, status: { state: 'queued' } };
const checking: CheckActivity = { ...collecting, status: { state: 'checking' } };
const context: StatusContext = { autoCheck: true, now, loginRequired: false };
const enabled: StatusRecord = { enabled: true, nextCheckAt: later, checkFailures: null, autoPausedAt: null };
const paused: StatusRecord = { enabled: false, nextCheckAt: null, checkFailures: null, autoPausedAt: null };
const failures = { count: 3, since: now.toISOString(), error: { code: 'network_error', message: '無法連線。' } };

type StatusRecord = Pick<SubscriptionRecord, 'enabled' | 'nextCheckAt' | 'checkFailures' | 'autoPausedAt'>;

const baseJob: JobView = {
  id: 'j',
  kind: 'youtube.channel',
  state: 'queued',
  phase: 'discover',
  vaultPath: '/vault',
  vaultId: 'vault-id',
  parentId: null,
  source: { type: 'youtube', id: 'UC1', url: 'https://www.youtube.com/channel/UC1', title: 'A', publisher: null },
  createdAt: now.toISOString(),
  startedAt: now.toISOString(),
  finishedAt: null,
  updatedAt: now.toISOString(),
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
};

describe('checkStatus', () => {
  it.each<[string, StatusRecord, CheckActivity | null, StatusContext, SubscriptionCheckStatus]>([
    ['paused before a needed sign-in', paused, collecting, { ...context, loginRequired: true }, { state: 'paused' }],
    ['a needed sign-in before active work', enabled, collecting, { ...context, loginRequired: true }, { state: 'login_required' }],
    ['active work before the auto check switch', enabled, collecting, { ...context, autoCheck: false }, { state: 'downloading', done: 3, total: 10 }],
    ['a check waiting in line as queued', enabled, waiting, context, { state: 'queued' }],
    ['a check listing its source', enabled, checking, context, { state: 'checking' }],
    ['a check collecting items with its progress', enabled, collecting, context, { state: 'downloading', done: 3, total: 10 }],
    ['the auto check switch when off', enabled, null, { ...context, autoCheck: false }, { state: 'auto_check_off' }],
    ['a due check as queued', { ...enabled, nextCheckAt: now.toISOString() }, null, context, { state: 'queued' }],
    ['the next check ahead', enabled, null, context, { state: 'scheduled', nextCheckAt: later }],
    ['an unplanned check as queued', { ...enabled, nextCheckAt: null }, null, context, { state: 'queued' }],
    ['an automatic pause with its failures', { ...paused, checkFailures: failures, autoPausedAt: now.toISOString() }, null, context,
      { state: 'auto_paused', failures: 3 }],
    ['a manual pause after failures as paused', { ...paused, checkFailures: failures }, null, context, { state: 'paused' }],
    ['active work before failures', { ...enabled, checkFailures: failures }, checking, context, { state: 'checking' }],
    ['failures with the next check', { ...enabled, checkFailures: failures }, null, context, { state: 'failing', failures: 3, nextCheckAt: later }],
    ['failures without a next check while the auto check is off', { ...enabled, checkFailures: failures }, null, { ...context, autoCheck: false },
      { state: 'failing', failures: 3, nextCheckAt: null }],
    ['a due check after failures as queued', { ...enabled, nextCheckAt: now.toISOString(), checkFailures: failures }, null, context, { state: 'queued' }],
  ])('shows %s', (_case, record, check, statusContext, status) => {
    expect(checkStatus(record, check, statusContext)).toEqual(status);
  });
});

describe('workStatus', () => {
  it.each<[string, Partial<JobView>, WorkStatus]>([
    ['keeps a started job that waits in line again out of queued', {}, { state: 'checking' }],
    ['shows an unstarted job as queued', { startedAt: null }, { state: 'queued' }],
    ['shows an unstarted job held by cooldown as queued', { startedAt: null, wait: { reason: 'rate_limited', until: later } }, { state: 'queued' }],
    ['reads a started job waiting on cooldown as retrying', { wait: { reason: 'rate_limited', until: later } }, { state: 'retrying', at: later, cause: { reason: 'rate_limited' } }],
    ['reads a running add job as checking', { state: 'running', kind: 'youtube.channel-add', phase: 'resolve' }, { state: 'checking' }],
  ])('%s', (_case, patch, expected) => {
    expect(workStatus(PRODUCT_SOURCES, { ...baseJob, ...patch })).toEqual(expected);
  });
});

describe('public subscription projection', () => {
  it('strips internal outOfRange and failures from subscriptionBase and subscriptionList', () => {
    const record: SubscriptionRecord = {
      id: 'UC-a',
      title: '頻道 A',
      url: 'https://www.youtube.com/channel/UC-a/videos',
      enabled: true,
      addedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
      nextCheckAt: later,
      lastDispatchedAt: null,
      lastCheckedAt: null,
      checkFailures: null,
      autoPausedAt: null,
      outOfRange: [{ key: 'old-1', before: now.toISOString() }],
      failures: [{ key: 'fail-1', title: '失敗', url: null, failedAt: now.toISOString(), errorCode: 'no_subtitles', attempts: 1, skipped: false }],
    };

    const base = subscriptionBase(record);
    expect(base).not.toHaveProperty('outOfRange');
    expect(base).not.toHaveProperty('failures');

    const [listed] = subscriptionList({
      type: 'youtube',
      records: [record],
      publishers: [],
      work: new Map(),
      autoCheck: true,
      now,
      loginRequired: () => false,
    });
    expect(listed).not.toHaveProperty('outOfRange');
    expect(listed).not.toHaveProperty('failures');
  });
});
