// Broken, the Activity page words what a job did wrongly, or files it at the wrong severity so it
// floods the default view or drops out of it.
import { describe, expect, it } from 'vitest';
import {
  attemptsExhaustedError, deferredEvent, resumedEvent, retryRequestedEvent, retryScheduledEvent, settledEvent,
  startedEvent, type SettledJob, type SourceWords,
} from '../../../src/domain/jobs/job-activity.js';
import { discoveredEvent } from '../../../src/domain/subscriptions/checks/subscription-work.js';
import type { EventSeverity } from '../../../src/shared/activity/activity-types.js';
import type { CompletedJobResult, JobError, JobProgress, JobRole, SkippedJobResult } from '../../../src/shared/jobs/job-types.js';

const VIDEOS: SourceWords = { noun: '影片', measureWord: '部', targetNoun: '頻道' };
const network: JobError = { code: 'network_error', message: '無法連線。' };

function progress(counts: Partial<JobProgress>): JobProgress {
  const full = { created: 0, existing: 0, failed: 0, skipped: 0, ...counts };
  const done = full.created + full.existing + full.failed + full.skipped;
  return { total: done, done, ...full };
}

function completed(
  role: JobRole,
  result: CompletedJobResult | SkippedJobResult,
  extra: { words?: SourceWords | undefined; detail?: string; parentId?: string; counts?: Partial<JobProgress> } = {},
): Extract<SettledJob, { state: 'completed' }> {
  const { parentId = null, counts, ...rest } = extra;
  return {
    job: { parentId, progress: counts ? progress(counts) : null, scope: { trigger: 'manual' } },
    role, words: VIDEOS, state: 'completed', result, error: null, ...rest,
  };
}

function failed(
  role: JobRole,
  error: JobError | null,
  extra: { words?: SourceWords | undefined; detail?: string; parentId?: string; counts?: Partial<JobProgress> } = {},
): Extract<SettledJob, { state: 'failed' }> {
  const { parentId = null, counts, ...rest } = extra;
  return {
    job: { parentId, progress: counts ? progress(counts) : null, scope: { trigger: 'manual' } },
    role, words: VIDEOS, state: 'failed', result: { kind: 'failed', outcome: 'failed' }, error, ...rest,
  };
}

describe('settledEvent severity', () => {
  it.each<[string, SettledJob, EventSeverity]>([
    ['a check that collected without failures is info', completed('check', { kind: 'check', outcome: 'created' }, { counts: { created: 1 } }), 'info'],
    ['a check that found nothing new is info', completed('check', { kind: 'check', outcome: 'empty' }), 'info'],
    ['a partial check is a warning', completed('check', { kind: 'check', outcome: 'partial' }, { counts: { failed: 1 } }), 'warning'],
    ['a check with a failed item is a warning whatever its outcome', completed('check', { kind: 'check', outcome: 'created' }, { counts: { created: 1, failed: 1 } }), 'warning'],
    ['a skipped check is debug, the pause or removal says it', completed('check', { kind: 'skipped', outcome: 'skipped', skipReason: 'subscription_paused' }), 'debug'],
    ['a subscription request is debug, the subscription event says it', completed('add', { kind: 'add', outcome: 'created', subscriptionId: 'sub-1', followUpJobId: 'check-1' }), 'debug'],
    ['an item of a check is debug, the check sums it up', completed('item', { kind: 'item', outcome: 'existing', documentId: 'doc-1', indexed: true }, { parentId: 'check' }), 'debug'],
    ['a created item is debug, document.saved says it', completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-1', indexed: true }), 'debug'],
    ['a skipped item is debug', completed('item', { kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' }), 'debug'],
    ['an item that already existed is info, nothing else says it', completed('item', { kind: 'item', outcome: 'existing', documentId: 'doc-1', indexed: true }), 'info'],
  ])('%s', (_name, settled, severity) => {
    expect(settledEvent(settled)).toMatchObject({ eventType: 'job.completed', severity });
  });

  it('leaves a failure at the default severity of job.failed', () => {
    const event = settledEvent(failed('item', network, { detail: 'stderr' }));
    expect(event).toEqual({ eventType: 'job.failed', message: '無法連線。', outcome: 'failed', errorCode: 'network_error', detail: 'stderr' });
  });
});

describe('settledEvent message', () => {
  it.each<[string, SettledJob, string]>([
    ['a skipped job names why', completed('item', { kind: 'skipped', outcome: 'skipped', skipReason: 'subscription_removed' }), '略過：訂閱已移除。'],
    ['an out of range skip names its reason', completed('check', { kind: 'skipped', outcome: 'skipped', skipReason: 'out_of_range' }), '略過：超出收集範圍。'],
    ['a collected item', completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-1', indexed: true }), '收集完成。'],
    ['an item that already existed', completed('item', { kind: 'item', outcome: 'existing', documentId: 'doc-1', indexed: true }), '文件已存在。'],
    ['an item whose index update failed', completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-1', indexed: false, indexMessage: '搜尋索引更新失敗。' }), '收集完成，搜尋更新失敗。'],
    ['a new subscription', completed('add', { kind: 'add', outcome: 'created', subscriptionId: 'sub-1', followUpJobId: 'check-1' }), '已新增訂閱。'],
    ['a subscription that already existed names the target', completed('add', { kind: 'add', outcome: 'existing', subscriptionId: 'sub-1' }), '這個頻道已在訂閱清單中。'],
    ['a check with nothing new names the item', completed('check', { kind: 'check', outcome: 'empty' }), '收集完成，沒有新影片。'],
    ['a check counts each outcome in order', completed('check', { kind: 'check', outcome: 'partial' }, { counts: { created: 2, existing: 1, skipped: 1, failed: 3 } }),
      '收集完成：新增 2 部影片・已存在 1 部影片・略過 1 部影片・失敗 3 部影片。'],
    ['a check with no counted items', completed('check', { kind: 'check', outcome: 'existing' }, { counts: {} }), '收集完成。'],
    ['a check without progress', completed('check', { kind: 'check', outcome: 'created' }), '收集完成。'],
    ['a source type that is not assembled counts bare numbers', completed('check', { kind: 'check', outcome: 'created' }, { counts: { created: 2 }, words: undefined }),
      '收集完成：新增 2。'],
    ['a source type that is not assembled falls back to generic nouns', completed('add', { kind: 'add', outcome: 'existing', subscriptionId: 'sub-1' }, { words: undefined }),
      '這個訂閱已在訂閱清單中。'],
  ])('%s', (_name, settled, message) => {
    expect(settledEvent(settled).message).toBe(message);
  });

  it('attaches documentId and unindexed flag only for item results', () => {
    const indexed = settledEvent(completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-1', indexed: true }));
    expect(indexed.documentId).toBe('doc-1');
    expect(indexed).not.toHaveProperty('indexed');

    const unindexed = settledEvent(completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-2', indexed: false, indexMessage: '失敗' }));
    expect(unindexed).toMatchObject({ documentId: 'doc-2', indexed: false });

    const added = settledEvent(completed('add', { kind: 'add', outcome: 'created', subscriptionId: 'sub-1', followUpJobId: 'check-1' }));
    expect(added).not.toHaveProperty('documentId');
  });
});

describe('settledEvent check summary', () => {
  it.each<[string, SettledJob, 'empty' | 'network_error' | 'other']>([
    ['nothing created, failed or skipped is empty', completed('check', { kind: 'check', outcome: 'existing' }, { counts: { existing: 2 } }), 'empty'],
    ['something created is other', completed('check', { kind: 'check', outcome: 'created' }, { counts: { created: 1 } }), 'other'],
    ['a stopped check is other', completed('check', { kind: 'skipped', outcome: 'skipped', skipReason: 'subscription_paused' }), 'other'],
    ['a failure for lack of a network is network_error', failed('check', network), 'network_error'],
    ['any other failure is other', failed('check', { code: 'feed_gone', message: '不存在。' }), 'other'],
  ])('%s', (_name, settled, result) => {
    expect(settledEvent(settled).check?.result).toBe(result);
  });

  it('sums up only checks', () => {
    expect(settledEvent(completed('item', { kind: 'item', outcome: 'created', documentId: 'doc-1', indexed: true })).check).toBeUndefined();
  });
});

describe('startedEvent severity', () => {
  it.each<[string, JobRole, string | null, boolean, EventSeverity]>([
    ['the first start of an item asked for directly is info', 'item', null, true, 'info'],
    ['the first start of a check is info', 'check', null, true, 'info'],
    ['a restart after a retry or wait is debug', 'item', null, false, 'debug'],
    ['an item of a check is debug', 'item', 'check', true, 'debug'],
    ['a subscription request is debug', 'add', null, true, 'debug'],
  ])('%s', (_name, role, parentId, firstStart, severity) => {
    expect(startedEvent(role, parentId, firstStart, 'capture')).toMatchObject({ eventType: 'job.started', severity, phase: 'capture' });
  });
});

describe('the other job events', () => {
  it.each<[string, () => object, object]>([
    ['a resumed item of a check is debug', () => resumedEvent('check', 'shutdown'), { severity: 'debug', stopReason: 'shutdown' }],
    ['a resumed top-level job is info', () => resumedEvent(null, 'crash'), { severity: 'info', stopReason: 'crash' }],
    ['a scheduled retry counts the attempt and quotes the error', () => retryScheduledEvent(network, 2, '2026-10-15T06:02:00.000Z', 'capture', undefined),
      { message: '第 2 次嘗試失敗，稍後自動重試：無法連線。', attempt: 2, errorCode: 'network_error', phase: 'capture' }],
    ['a manual retry that joins an active job says so', () => retryRequestedEvent('old', true), { message: '已手動重試，併入進行中的工作。', retryOf: 'old' }],
    ['a manual retry that queues anew says so', () => retryRequestedEvent('old', false), { message: '已手動重試，重新排入收集。' }],
    ['a discovery counts the items with the source words', () => discoveredEvent(3, VIDEOS), { message: '發現 3 部影片。', phase: 'discover' }],
  ])('%s', (_name, build, expected) => {
    expect(build()).toMatchObject(expected);
  });

  it('names the wait of a deferred job by local clock time', () => {
    const until = new Date(2026, 9, 15, 14, 5).toISOString();
    expect(deferredEvent('YouTube', until, null)).toEqual({ eventType: 'job.deferred', message: 'YouTube 暫時限制連線，約 14:05 自動繼續。', until });
  });

  it.each<[string, number, string]>([
    ['one attempt keeps the error as it is', 1, '無法連線。'],
    ['more attempts say how many', 3, '無法連線。（已嘗試 3 次）'],
  ])('the error of a job whose attempts ran out: %s', (_name, attempts, message) => {
    expect(attemptsExhaustedError(network, attempts)).toEqual({ code: 'network_error', message });
  });
});
