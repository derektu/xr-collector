// Broken, subscriptions are checked late, too often, or drift off their own rhythm.
import { describe, expect, it } from 'vitest';
import {
  checkAfter, nextCheckAfterDispatch, nextCheckAfterIntervalChange, plannedCheck, type DispatchTrigger,
} from '../../../../src/domain/subscriptions/scheduling/check-times.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';

const time = (clock: string) => new Date(`2026-10-15T${clock}:00.000Z`);
const iso = (clock: string) => time(clock).toISOString();

function record(intervalMinutes: number, patch: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: 's', title: '訂閱', url: 'https://fake.example/feed/s', enabled: true, addedAt: iso('00:00'), updatedAt: iso('00:00'),
    settings: { intervalMinutes, documentStatus: 'published' }, nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null, ...patch,
  };
}

describe('checkAfter', () => {
  it('counts one interval from the start, as for a new or resumed subscription', () => {
    expect(checkAfter(time('04:00'), 90)).toEqual(time('05:30'));
  });
});

describe('nextCheckAfterIntervalChange', () => {
  it.each<[string, SubscriptionRecord, number, string, string | null]>([
    ['counts the new interval from the last dispatch', record(180, { lastDispatchedAt: iso('04:00') }), 60, '04:40', '05:00'],
    ['is due at once when the new interval from the last dispatch has passed', record(60, { lastDispatchedAt: iso('04:00') }), 15, '05:10', '05:10'],
    ['counts from now without a dispatch', record(60), 15, '04:40', '04:55'],
    ['keeps the next check when the interval stays', record(60, { lastDispatchedAt: iso('04:00') }), 60, '04:40', null],
    ['plans nothing for a paused subscription', record(60, { enabled: false, lastDispatchedAt: iso('04:00') }), 15, '04:40', null],
  ])('%s', (_case, current, intervalMinutes, now, next) => {
    expect(nextCheckAfterIntervalChange(current, intervalMinutes, time(now))).toEqual(next ? time(next) : null);
  });
});

describe('nextCheckAfterDispatch', () => {
  it.each<[string, DispatchTrigger, string | null, string, string]>([
    ['counts a manual check from now', 'manual', '04:30', '04:10', '04:25'],
    ['counts a scheduled check on time from its due time', 'scheduled', '04:30', '04:30', '04:45'],
    ['keeps a late scheduled check on its rhythm', 'scheduled', '04:30', '04:37', '04:45'],
    ['skips the periods a long-delayed scheduled check missed, and checks once', 'scheduled', '04:30', '06:17', '06:30'],
    ['counts a scheduled check without a planned time from now', 'scheduled', null, '04:10', '04:25'],
  ])('%s', (_case, trigger, nextCheckAt, now, next) => {
    expect(nextCheckAfterDispatch(record(15, { nextCheckAt: nextCheckAt ? iso(nextCheckAt) : null }), trigger, time(now))).toEqual(time(next));
  });
});

describe('plannedCheck', () => {
  it.each<[string, Partial<SubscriptionRecord>, boolean, string | null]>([
    ['plans a subscription without a next check one interval from now', { nextCheckAt: null }, false, '05:05'],
    ['plans an overdue check one interval from now when asked to', { nextCheckAt: iso('04:00') }, true, '05:05'],
    ['keeps an overdue check otherwise, so it is due at the next poll', { nextCheckAt: iso('04:00') }, false, null],
    ['keeps a next check still ahead', { nextCheckAt: iso('04:30') }, true, null],
    ['plans nothing for a paused subscription', { enabled: false, nextCheckAt: null }, true, null],
  ])('%s', (_case, patch, overdue, next) => {
    expect(plannedCheck(record(60, patch), time('04:05'), { overdue })).toEqual(next ? time(next) : null);
  });
});
