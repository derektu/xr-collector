import type { CheckEnd, CheckReport } from './subscription-work.js';
import type { FailureClass } from '../../../shared/sources/source-contract.js';
import type { JobError } from '../../../shared/jobs/job-types.js';
import { AUTO_PAUSE_AFTER_MS, AUTO_PAUSE_FAILURES, MAX_CHECK_ATTEMPTS } from '../../../shared/subscriptions/subscription-limits.js';
import type {
  CheckFailures, ItemFailureEntry, OutOfRangeEntry, SubscriptionRecord,
} from '../../../shared/subscriptions/subscription-types.js';
import type { SubscriptionPatch } from '../storage/subscription-store.js';

export interface CheckEndProgress {
  patch: SubscriptionPatch | null;
  autoPaused: CheckFailures | null;
}

export interface FailedItem {
  key: string;
  title: string | null;
  url: string;
}

export interface ItemFailureContext {
  now: Date;
  keepsUrl: boolean;
}

export function progressAfterCheckEnd(current: SubscriptionRecord, end: CheckEnd): CheckEndProgress {
  const patch: SubscriptionPatch = {};
  let autoPaused: CheckFailures | null = null;
  if (!current.lastCheckedAt || current.lastCheckedAt < end.at) patch.lastCheckedAt = end.at;
  if (end.ok) {
    if (end.counted && current.checkFailures) patch.checkFailures = null;
  } else if (end.counted && end.failureClass !== 'login_required') {
    const failures = {
      count: (current.checkFailures?.count ?? 0) + 1, since: current.checkFailures?.since ?? end.at, error: end.error,
    };
    patch.checkFailures = failures;
    if (current.enabled && failures.count >= AUTO_PAUSE_FAILURES
      && new Date(end.at).getTime() - new Date(failures.since).getTime() >= AUTO_PAUSE_AFTER_MS) {
      Object.assign(patch, { enabled: false, nextCheckAt: null, autoPausedAt: end.at });
      autoPaused = failures;
    }
  }
  return { patch: changed(patch), autoPaused };
}

export function progressAfterItemFailed(
  current: SubscriptionRecord, item: FailedItem, error: JobError, failureClass: FailureClass, context: ItemFailureContext,
): { patch: SubscriptionPatch; entry: ItemFailureEntry } | null {
  if (failureClass === 'login_required' || failureClass === 'rate_limited') return null;
  const entries = current.failures ?? [];
  const previous = entries.find((entry) => entry.key === item.key);
  const attempts = (previous?.attempts ?? 0) + 1;
  const entry: ItemFailureEntry = {
    key: item.key,
    title: item.title ?? previous?.title ?? '',
    attempts,
    errorCode: error.code,
    failedAt: context.now.toISOString(),
    skipped: failureClass === 'skip' || attempts >= MAX_CHECK_ATTEMPTS,
    url: context.keepsUrl ? item.url : null,
  };
  return { patch: { failures: [...entries.filter((candidate) => candidate !== previous), entry] }, entry };
}

export function progressAfterItemCollected(current: SubscriptionRecord, itemKey: string): SubscriptionPatch | null {
  if (!current.failures?.some((entry) => entry.key === itemKey)) return null;
  return { failures: current.failures.filter((entry) => entry.key !== itemKey) };
}

export function progressAfterItemOutOfRange(current: SubscriptionRecord, itemKey: string, before: string): SubscriptionPatch {
  return {
    outOfRange: [
      ...(current.outOfRange ?? []).filter((entry) => entry.key !== itemKey),
      { key: itemKey, before },
    ],
  };
}

export function progressAfterCheck(current: SubscriptionRecord, report: CheckReport): SubscriptionPatch | null {
  const { candidates, collecting } = report;
  const listed = (entry: OutOfRangeEntry | ItemFailureEntry) => candidates.has(entry.key);
  const patch: SubscriptionPatch = {};
  if (current.outOfRange?.some((entry) => !listed(entry))) {
    patch.outOfRange = current.outOfRange.filter(listed);
  }
  const kept = (entry: ItemFailureEntry) => candidates.has(entry.key) && (entry.skipped || collecting.has(entry.key));
  if (current.failures?.some((entry) => !kept(entry))) patch.failures = current.failures.filter(kept);
  return changed(patch);
}

export function excludedItems(record: SubscriptionRecord, since: string): Set<string> {
  const excluded = new Set<string>();
  for (const entry of record.outOfRange ?? []) {
    if (entry.before <= since) excluded.add(entry.key);
  }
  for (const entry of record.failures ?? []) {
    if (entry.skipped) excluded.add(entry.key);
  }
  return excluded;
}

function changed(patch: SubscriptionPatch): SubscriptionPatch | null {
  return Object.keys(patch).length > 0 ? patch : null;
}
