import { isRecord } from '../../shared/lib/records.js';
import type { SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';
import type { SubscriptionDefinition } from '../../shared/sources/source-contract.js';

export type SubscriptionFileSpec = Pick<SubscriptionDefinition, 'storage' | 'isValidSettings'>;

export interface SubscriptionRemoval { id: string; title: string; url: string; removedAt: string }
export interface ScheduleFile { version: 2; enabled: boolean }

export class InvalidSubscriptionFile extends Error {}

export function subscriptionsFromJson(spec: SubscriptionFileSpec, value: unknown): SubscriptionRecord[] {
  if (value === undefined) return [];
  const { storage } = spec;
  if (!isRecord(value)) throw new InvalidSubscriptionFile(`Invalid ${storage.description} settings`);
  const stored = value[storage.listKey];
  const list = Array.isArray(stored) ? stored.map(withDocumentStatus) : null;
  if (value.version !== storage.version || !list
    || !list.every((entry) => isSubscriptionRecord(entry, storage.outOfRangeKeyField, (settings) => spec.isValidSettings(settings)))) {
    throw new InvalidSubscriptionFile(`Invalid ${storage.description} settings`);
  }
  return list as SubscriptionRecord[];
}

function withDocumentStatus(entry: unknown): unknown {
  if (!isRecord(entry) || !isRecord(entry.settings) || 'documentStatus' in entry.settings) return entry;
  return { ...entry, settings: { ...entry.settings, documentStatus: 'published' } };
}

export function removalsFromJson(spec: SubscriptionFileSpec, value: unknown): SubscriptionRemoval[] {
  subscriptionsFromJson(spec, value);
  const removed = isRecord(value) ? value.removed : undefined;
  if (removed === undefined) return [];
  if (!Array.isArray(removed) || !removed.every(isRemoval)) {
    throw new InvalidSubscriptionFile(`Invalid ${spec.storage.description} settings`);
  }
  return removed;
}

export function subscriptionsToJson(
  spec: SubscriptionFileSpec, current: unknown, subscriptions: SubscriptionRecord[], removed?: SubscriptionRemoval[],
): Record<string, unknown> {
  const { storage } = spec;
  const top = isRecord(current) ? current : {};
  const { removed: kept, ...rest } = top;
  const next: Record<string, unknown> = { ...rest, version: storage.version, [storage.listKey]: subscriptions };
  const removals = removed === undefined ? kept : removed.length > 0 ? removed : undefined;
  if (removals !== undefined) next.removed = removals;
  return next;
}

function isRemoval(value: unknown): value is SubscriptionRemoval {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && typeof value.title === 'string' && typeof value.url === 'string'
    && typeof value.removedAt === 'string' && !Number.isNaN(Date.parse(value.removedAt));
}

export function scheduleEnabledFromJson(value: unknown, description: string): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || value.version !== 2 || typeof value.enabled !== 'boolean') {
    throw new InvalidSubscriptionFile(`Invalid ${description} settings`);
  }
  return value.enabled;
}

function isSubscriptionRecord(value: unknown, keyField: string, isValidSettings: (value: unknown) => boolean): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.title === 'string'
    && typeof value.url === 'string'
    && typeof value.enabled === 'boolean'
    && typeof value.addedAt === 'string'
    && typeof value.updatedAt === 'string'
    && isNullableTime(value.lastCheckedAt)
    && (value.checkFailures === null || isCheckFailures(value.checkFailures))
    && isNullableTime(value.autoPausedAt)
    && isValidSettings(value.settings) && isNullableTime(value.nextCheckAt) && isNullableTime(value.lastDispatchedAt)
    && (value.outOfRange === undefined || (Array.isArray(value.outOfRange)
      && value.outOfRange.every((entry) => isRecord(entry) && typeof entry[keyField] === 'string' && typeof entry.before === 'string')))
    && (value.failures === undefined || (Array.isArray(value.failures) && value.failures.every((entry) => isFailure(entry, keyField))));
}

function isCheckFailures(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.count === 'number' && Number.isInteger(value.count) && value.count >= 1
    && typeof value.since === 'string'
    && isRecord(value.error) && typeof value.error.code === 'string' && typeof value.error.message === 'string';
}

function isFailure(value: unknown, keyField: string): boolean {
  if (!isRecord(value)) return false;
  return typeof value[keyField] === 'string' && typeof value.title === 'string'
    && typeof value.attempts === 'number' && Number.isInteger(value.attempts) && value.attempts >= 1
    && typeof value.errorCode === 'string' && typeof value.failedAt === 'string' && typeof value.skipped === 'boolean'
    && (value.url === undefined || typeof value.url === 'string');
}

function isNullableTime(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
