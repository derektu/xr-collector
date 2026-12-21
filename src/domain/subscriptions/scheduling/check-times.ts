import type { CheckJobTrigger } from '../../../shared/jobs/job-types.js';
import type { SubscriptionRecord } from '../../../shared/subscriptions/subscription-types.js';

export type DispatchTrigger = Extract<CheckJobTrigger, 'scheduled' | 'manual'>;

export function checkAfter(start: Date, intervalMinutes: number): Date {
  return new Date(start.getTime() + intervalMinutes * 60_000);
}

export function nextCheckAfterIntervalChange(
  record: Pick<SubscriptionRecord, 'enabled' | 'settings' | 'lastDispatchedAt'>, intervalMinutes: number, now: Date,
): Date | null {
  if (!record.enabled || intervalMinutes === record.settings.intervalMinutes) return null;
  const next = checkAfter(record.lastDispatchedAt ? new Date(record.lastDispatchedAt) : now, intervalMinutes);
  return next.getTime() < now.getTime() ? now : next;
}

export function nextCheckAfterDispatch(record: Pick<SubscriptionRecord, 'settings' | 'nextCheckAt'>, trigger: DispatchTrigger, now: Date): Date {
  const interval = record.settings.intervalMinutes * 60_000;
  if (trigger !== 'scheduled' || !record.nextCheckAt) return new Date(now.getTime() + interval);
  const due = new Date(record.nextCheckAt).getTime();
  const periods = Math.max(1, Math.floor((now.getTime() - due) / interval) + 1);
  return new Date(due + periods * interval);
}

export function plannedCheck(
  record: Pick<SubscriptionRecord, 'enabled' | 'settings' | 'nextCheckAt'>, now: Date, options: { overdue: boolean },
): Date | null {
  if (!record.enabled) return null;
  const due = !record.nextCheckAt || (options.overdue && new Date(record.nextCheckAt).getTime() <= now.getTime());
  return due ? checkAfter(now, record.settings.intervalMinutes) : null;
}
