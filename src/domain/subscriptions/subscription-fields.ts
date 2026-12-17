import { canonicalJson } from '../../shared/lib/canonical-json.js';
import type { SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';

export const SUBSCRIPTION_FIELDS = {
  id: 'identity',
  addedAt: 'identity',
  title: 'person',
  url: 'person',
  enabled: 'person',
  settings: 'person',
  updatedAt: 'person',
  lastCheckedAt: 'progress',
  checkFailures: 'progress',
  outOfRange: 'progress',
  failures: 'progress',
  nextCheckAt: 'schedule',
  lastDispatchedAt: 'schedule',
  autoPausedAt: 'schedule',
} as const satisfies Record<keyof SubscriptionRecord, 'identity' | 'person' | 'progress' | 'schedule'>;

type FieldPart = (typeof SUBSCRIPTION_FIELDS)[keyof SubscriptionRecord];
type FieldsOf<P extends FieldPart> = { [K in keyof SubscriptionRecord]-?: (typeof SUBSCRIPTION_FIELDS)[K] extends P ? K : never }[keyof SubscriptionRecord];

const PERSON_TIME = 'updatedAt' satisfies FieldsOf<'person'>;

function fieldsOf<P extends FieldPart>(part: P): Array<FieldsOf<P>> {
  return (Object.keys(SUBSCRIPTION_FIELDS) as Array<keyof SubscriptionRecord>).filter(
    (field): field is FieldsOf<P> => SUBSCRIPTION_FIELDS[field] === part,
  );
}

const CONTENT_FIELDS = fieldsOf('person').filter((field) => field !== PERSON_TIME);
const LOCAL_FIELDS: ReadonlyArray<FieldsOf<'identity'> | FieldsOf<'progress'>> = [...fieldsOf('identity'), ...fieldsOf('progress')];
const SCHEDULE_FIELDS = fieldsOf('schedule');

function pausedItself(record: SubscriptionRecord): boolean {
  return !record.enabled && record.autoPausedAt !== null;
}

function personValue<K extends keyof SubscriptionRecord>(record: SubscriptionRecord, field: K): SubscriptionRecord[K] {
  return (field === 'enabled' ? record.enabled || pausedItself(record) : record[field]) as SubscriptionRecord[K];
}

const IMPORTED_SCHEDULE: { [K in FieldsOf<'schedule'>]: (local: SubscriptionRecord | undefined, incoming: SubscriptionRecord) => SubscriptionRecord[K] } = {
  nextCheckAt: () => null,
  lastDispatchedAt: () => null,
  autoPausedAt: (local, incoming) => (local && pausedItself(local) && personValue(incoming, 'enabled') ? local.autoPausedAt : null),
};

function copyField<K extends keyof SubscriptionRecord>(target: SubscriptionRecord, source: SubscriptionRecord, field: K): void {
  const value = source[field];
  if (value !== undefined) {
    target[field] = value;
  } else {
    const optional: Partial<SubscriptionRecord> = target;
    delete optional[field];
  }
}

function applyScheduleField<K extends FieldsOf<'schedule'>>(
  target: SubscriptionRecord, field: K, local: SubscriptionRecord | undefined, incoming: SubscriptionRecord,
): void {
  target[field] = IMPORTED_SCHEDULE[field](local, incoming);
}

export function subscriptionContent(record: SubscriptionRecord): string {
  return canonicalJson(Object.fromEntries(CONTENT_FIELDS.map((field) => [field, personValue(record, field)])));
}

export function importedSubscription(local: SubscriptionRecord | undefined, incoming: SubscriptionRecord): SubscriptionRecord {
  const merged: SubscriptionRecord = { ...incoming, enabled: personValue(incoming, 'enabled') };
  if (local) {
    for (const field of LOCAL_FIELDS) copyField(merged, local, field);
  } else if (pausedItself(incoming)) {
    merged.checkFailures = null;
  }
  for (const field of SCHEDULE_FIELDS) applyScheduleField(merged, field, local, incoming);
  if (merged.autoPausedAt !== null) merged.enabled = false;
  return merged;
}
