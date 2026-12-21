import type { CheckActivity, SubscriptionWork } from './checks/subscription-work.js';
import type { PublisherDocuments } from '../../shared/documents/document-vault.js';
import type { Subscription, SubscriptionBase, SubscriptionCheckStatus, SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';

export interface SubscriptionListInput {
  type: string;
  records: readonly SubscriptionRecord[];
  publishers: readonly PublisherDocuments[];
  work: ReadonlyMap<string, SubscriptionWork>;
  autoCheck: boolean;
  now: Date;
  loginRequired: (record: SubscriptionRecord) => boolean;
}

export interface StatusContext {
  autoCheck: boolean;
  now: Date;
  loginRequired: boolean;
}

export function subscriptionBase(record: SubscriptionRecord): SubscriptionBase {
  return {
    id: record.id,
    title: record.title,
    url: record.url,
    enabled: record.enabled,
    addedAt: record.addedAt,
    updatedAt: record.updatedAt,
    settings: record.settings,
    nextCheckAt: record.nextCheckAt,
    lastDispatchedAt: record.lastDispatchedAt,
    lastCheckedAt: record.lastCheckedAt,
    checkFailures: record.checkFailures,
    autoPausedAt: record.autoPausedAt,
  };
}

export function subscriptionList(input: SubscriptionListInput): Subscription[] {
  const counts = documentCounts(input.type, input.publishers);
  return input.records.map((record) => {
    const { check = null, capturing = false } = input.work.get(record.id) ?? {};
    const totals = counts.get(record.id);
    const failures = record.enabled && !check ? record.checkFailures : undefined;
    return {
      ...subscriptionBase(record),
      status: !record.enabled ? 'paused' : check ? 'collecting' : failures ? 'error' : 'tracking',
      checkStatus: checkStatus(record, check, { autoCheck: input.autoCheck, now: input.now, loginRequired: input.loginRequired(record) }),
      capturing,
      lastError: failures?.error ?? null,
      activeJob: check ? { id: check.jobId, done: check.done, total: check.total } : null,
      documentCount: totals?.count ?? 0,
      lastCollectedAt: totals?.latest ?? null,
    };
  });
}

export function checkStatus(
  record: Pick<SubscriptionRecord, 'enabled' | 'nextCheckAt' | 'checkFailures' | 'autoPausedAt'>,
  check: CheckActivity | null,
  context: StatusContext,
): SubscriptionCheckStatus {
  if (!record.enabled) {
    return record.autoPausedAt && record.checkFailures ? { state: 'auto_paused', failures: record.checkFailures.count } : { state: 'paused' };
  }
  if (context.loginRequired) return { state: 'login_required' };
  if (check) return check.status.state === 'downloading' ? { state: 'downloading', done: check.done, total: check.total } : check.status;
  if (!context.autoCheck) {
    return record.checkFailures ? { state: 'failing', failures: record.checkFailures.count, nextCheckAt: null } : { state: 'auto_check_off' };
  }
  const next = record.nextCheckAt;
  if (next === null || new Date(next).getTime() <= context.now.getTime()) return { state: 'queued' };
  if (record.checkFailures) return { state: 'failing', failures: record.checkFailures.count, nextCheckAt: next };
  return { state: 'scheduled', nextCheckAt: next };
}

function documentCounts(type: string, publishers: readonly PublisherDocuments[]): Map<string, { count: number; latest: string }> {
  const counts = new Map<string, { count: number; latest: string }>();
  for (const { sourceType, publisher, count, latestCollectedAt } of publishers) {
    if (sourceType === type && publisher?.id) counts.set(publisher.id, { count, latest: latestCollectedAt });
  }
  return counts;
}
