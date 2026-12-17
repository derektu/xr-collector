import type { CheckEnd, CheckReport } from '../jobs/index.js';
import type { FailureClass } from '../../shared/sources/source-contract.js';
import type { JobError } from '../../shared/jobs/job-types.js';
import { AUTO_PAUSE_AFTER_MS, AUTO_PAUSE_FAILURES, MAX_CHECK_ATTEMPTS } from '../../shared/subscriptions/subscription-limits.js';
import type {
  CheckFailures, ItemFailureEntry, OutOfRangeEntry, SubscriptionRecord,
} from '../../shared/subscriptions/subscription-types.js';
import type { SubscriptionPatch } from './subscription-store.js';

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
  keyField: string;
  now: Date;
  keepsUrl: boolean;
}

export function progressAfterCheckEnd(current: SubscriptionRecord, end: CheckEnd): CheckEndProgress {
  const patch: SubscriptionPatch = {};
  let autoPaused: CheckFailures | null = null;
  if (!current.lastCheckedAt || current.lastCheckedAt < end.at) patch.lastCheckedAt = end.at;
  const countsTowardFailures = end.counted && end.failureClass !== 'login_required';
  if (countsTowardFailures && !end.error) {
    if (current.checkFailures) patch.checkFailures = null;
  } else if (countsTowardFailures && end.error) {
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
  const previous = entries.find((entry) => itemKeyOf(entry, context.keyField) === item.key);
  const attempts = (previous?.attempts ?? 0) + 1;
  const entry: ItemFailureEntry = {
    [context.keyField]: item.key, title: item.title ?? previous?.title ?? '', attempts, errorCode: error.code,
    failedAt: context.now.toISOString(), skipped: failureClass === 'skip' || attempts >= MAX_CHECK_ATTEMPTS,
    ...(context.keepsUrl ? { url: item.url } : {}),
  };
  return { patch: { failures: [...entries.filter((candidate) => candidate !== previous), entry] }, entry };
}

export function progressAfterItemCollected(current: SubscriptionRecord, keyField: string, itemKey: string): SubscriptionPatch | null {
  if (!current.failures?.some((entry) => itemKeyOf(entry, keyField) === itemKey)) return null;
  return { failures: nonEmpty(current.failures.filter((entry) => itemKeyOf(entry, keyField) !== itemKey)) };
}

export function progressAfterItemOutOfRange(current: SubscriptionRecord, keyField: string, itemKey: string, before: string): SubscriptionPatch {
  return {
    outOfRange: [
      ...(current.outOfRange ?? []).filter((entry) => itemKeyOf(entry, keyField) !== itemKey),
      outOfRangeEntry(keyField, itemKey, before),
    ],
  };
}

export function progressAfterCheck(current: SubscriptionRecord, keyField: string, report: CheckReport): SubscriptionPatch | null {
  const { candidates, collecting } = report;
  const listed = (entry: OutOfRangeEntry | ItemFailureEntry) => {
    const key = itemKeyOf(entry, keyField);
    return key !== null && candidates.has(key);
  };
  const patch: SubscriptionPatch = {};
  if (current.outOfRange?.some((entry) => !listed(entry))) {
    patch.outOfRange = current.outOfRange.filter(listed);
  }
  const kept = (entry: ItemFailureEntry) => {
    const key = itemKeyOf(entry, keyField);
    return key !== null && candidates.has(key) && (entry.skipped || collecting.has(key));
  };
  if (current.failures?.some((entry) => !kept(entry))) patch.failures = nonEmpty(current.failures.filter(kept));
  return changed(patch);
}

export function excludedItems(record: SubscriptionRecord, keyField: string, since: string): Set<string> {
  const excluded = new Set<string>();
  for (const entry of record.outOfRange ?? []) {
    if (entry.before <= since) {
      const key = itemKeyOf(entry, keyField);
      if (key !== null) excluded.add(key);
    }
  }
  for (const entry of record.failures ?? []) {
    if (entry.skipped) {
      const key = itemKeyOf(entry, keyField);
      if (key !== null) excluded.add(key);
    }
  }
  return excluded;
}

function itemKeyOf(entry: OutOfRangeEntry | ItemFailureEntry, keyField: string): string | null {
  const value = entry[keyField];
  return typeof value === 'string' ? value : null;
}

function outOfRangeEntry(keyField: string, itemKey: string, before: string): OutOfRangeEntry {
  const entry: OutOfRangeEntry = { before };
  entry[keyField] = itemKey;
  return entry;
}

function nonEmpty(failures: ItemFailureEntry[]): ItemFailureEntry[] | undefined {
  return failures.length > 0 ? failures : undefined;
}

function changed(patch: SubscriptionPatch): SubscriptionPatch | null {
  return Object.keys(patch).length > 0 ? patch : null;
}
