// Broken, subscriptions miscount failed checks or failed items, pause when they should not, or keep
// leaving out items that came back into range.
import { describe, expect, it } from 'vitest';
import type { CheckEnd } from '../../../../src/domain/subscriptions/checks/subscription-work.js';
import {
  excludedItems,
  progressAfterCheck,
  progressAfterCheckEnd,
  progressAfterItemCollected,
  progressAfterItemFailed,
  progressAfterItemOutOfRange,
} from '../../../../src/domain/subscriptions/checks/collection-progress.js';
import type { FailureClass } from '../../../../src/shared/sources/source-contract.js';
import type { CheckFailures, ItemFailureEntry, SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = new Date('2026-10-15T04:00:00.000Z').getTime();
const at = (ms: number) => new Date(START + ms).toISOString();
const gone = { code: 'feed_gone', message: '這個動態已不存在。' };

function record(patch: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: 'f', title: '動態', url: 'https://fake.example/feed/f', enabled: true, addedAt: at(0), updatedAt: at(0),
    settings: { intervalMinutes: 60, documentStatus: 'published' }, nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: null,
    checkFailures: null, autoPausedAt: null, ...patch,
  };
}

const failures = (count: number, since: string): CheckFailures => ({ count, since, error: gone });
const failed = (key: string, attempts: number, skipped = false, url: string | null = null): ItemFailureEntry =>
  ({ key, title: key, attempts, errorCode: 'capture_failed', failedAt: at(0), skipped, url });
const ended = (ms: number, end: Partial<Extract<CheckEnd, { ok: false }>> = {}): CheckEnd => ({
  at: at(ms), ok: false, error: gone, failureClass: 'skip', counted: true, ...end,
});
const okEnd = (ms: number, counted = true): CheckEnd => ({ at: at(ms), ok: true, counted });

describe('progressAfterCheckEnd', () => {
  it.each<[string, Partial<SubscriptionRecord>, CheckEnd, Partial<SubscriptionRecord> | null]>([
    ['counts the first failed check from its own end', {}, ended(10 * MINUTE),
      { lastCheckedAt: at(10 * MINUTE), checkFailures: failures(1, at(10 * MINUTE)) }],
    ['keeps counting from the first failure in a row', { checkFailures: failures(2, at(0)) }, ended(10 * MINUTE),
      { lastCheckedAt: at(10 * MINUTE), checkFailures: failures(3, at(0)) }],
    ['clears the failures on a success', { checkFailures: failures(3, at(0)) }, okEnd(10 * MINUTE),
      { lastCheckedAt: at(10 * MINUTE), checkFailures: null }],
    ['records only the time of a check end that needs a new sign-in', { checkFailures: failures(1, at(0)) },
      ended(10 * MINUTE, { failureClass: 'login_required' }), { lastCheckedAt: at(10 * MINUTE) }],
    ['records only the time of a check end that says nothing about the listing', { checkFailures: failures(1, at(0)) },
      ended(10 * MINUTE, { counted: false }), { lastCheckedAt: at(10 * MINUTE) }],
    ['keeps a later check time', { lastCheckedAt: at(20 * MINUTE) }, okEnd(10 * MINUTE), null],
  ])('%s', (_case, current, end, patch) => {
    expect(progressAfterCheckEnd(record(current), end)).toEqual({ patch, autoPaused: null });
  });

  it.each<[string, Partial<SubscriptionRecord>, number, boolean]>([
    ['a fifth failure in a burst under a day', { checkFailures: failures(4, at(0)) }, 50 * MINUTE, false],
    ['a fourth failure spanning days, as in a rare long outage', { checkFailures: failures(3, at(0)) }, 3 * DAY, false],
    ['a fifth failure a day after the first', { checkFailures: failures(4, at(0)) }, DAY, true],
    ['a fifth failure of a subscription already paused', { enabled: false, checkFailures: failures(4, at(0)) }, DAY, false],
  ])('decides whether %s pauses the subscription', (_case, current, ms, pauses) => {
    const { patch, autoPaused } = progressAfterCheckEnd(record(current), ended(ms));
    const count = current.checkFailures!.count + 1;
    expect(autoPaused).toEqual(pauses ? failures(count, at(0)) : null);
    expect(patch).toEqual({
      lastCheckedAt: at(ms), checkFailures: failures(count, at(0)),
      ...(pauses ? { enabled: false, nextCheckAt: null, autoPausedAt: at(ms) } : {}),
    });
  });
});

describe('progressAfterItemFailed', () => {
  const item = { key: 'a', title: '項目', url: 'https://fake.example/item/a' };
  const context = { now: new Date(at(MINUTE)), keepsUrl: false };
  const failure = (current: Partial<SubscriptionRecord>, failureClass: FailureClass) =>
    progressAfterItemFailed(record(current), item, { code: 'capture_failed', message: '收集失敗。' }, failureClass, context);

  it.each<[string, Partial<SubscriptionRecord>, FailureClass, number, boolean]>([
    ['counts a first failure', {}, 'retry_next_check', 1, false],
    ['counts a second failure', { failures: [failed('a', 1)] }, 'retry_next_check', 2, false],
    ['skips the item at its third failure', { failures: [failed('a', 2)] }, 'retry_next_check', 3, true],
    ['skips at once an item whose failure is not retried', {}, 'skip', 1, true],
  ])('%s', (_case, current, failureClass, attempts, skipped) => {
    const entry = { key: 'a', title: '項目', attempts, errorCode: 'capture_failed', failedAt: at(MINUTE), skipped, url: null };
    expect(failure(current, failureClass)).toEqual({ entry, patch: { failures: [entry] } });
  });

  it.each<FailureClass>(['login_required', 'rate_limited'])('counts nothing for a %s failure', (failureClass) => {
    expect(failure({ failures: [failed('a', 2)] }, failureClass)).toBeNull();
  });

  it('keeps the other items, the earlier title when the listing gave none, and the address only when the key does not give it', () => {
    const current = record({ failures: [failed('a', 1), failed('b', 1)] });
    const result = progressAfterItemFailed(current, { ...item, title: null }, { code: 'capture_failed', message: '收集失敗。' }, 'retry_next_check', { ...context, keepsUrl: true });
    expect(result?.patch.failures).toEqual([failed('b', 1), expect.objectContaining({ key: 'a', title: 'a', attempts: 2, url: item.url })]);
  });
});

describe('progressAfterItemCollected', () => {
  it.each<[string, ItemFailureEntry[] | undefined, Partial<SubscriptionRecord> | null]>([
    ['forgets the collected item', [failed('a', 1), failed('b', 1)], { failures: [failed('b', 1)] }],
    ['returns an empty list when the last failure is cleared', [failed('a', 1)], { failures: [] }],
    ['changes nothing for an item that never failed', [failed('b', 1)], null],
    ['changes nothing without failures', undefined, null],
  ])('%s', (_case, entries, patch) => {
    expect(progressAfterItemCollected(record(entries ? { failures: entries } : {}), 'a')).toEqual(patch);
  });
});

describe('progressAfterItemOutOfRange', () => {
  it('replaces the earlier entry of the item and keeps the others', () => {
    const current = record({ outOfRange: [{ key: 'a', before: at(0) }, { key: 'b', before: at(0) }] });
    expect(progressAfterItemOutOfRange(current, 'a', at(DAY))).toEqual({
      outOfRange: [{ key: 'b', before: at(0) }, { key: 'a', before: at(DAY) }],
    });
  });
});

describe('progressAfterCheck', () => {
  const report = (candidates: string[], collecting: string[] = []) => ({ candidates: new Set(candidates), collecting: new Set(collecting) });

  it.each<[string, Partial<SubscriptionRecord>, ReturnType<typeof report>, Partial<SubscriptionRecord> | null]>([
    ['drops out-of-range items the listing no longer gives', { outOfRange: [{ key: 'a', before: at(0) }, { key: 'b', before: at(0) }] },
      report(['b']), { outOfRange: [{ key: 'b', before: at(0) }] }],
    ['drops failed items the listing no longer gives', { failures: [failed('a', 1, true), failed('b', 1, true)] },
      report(['b']), { failures: [failed('b', 1, true)] }],
    ['drops a failed item this check is not collecting again', { failures: [failed('a', 1)] }, report(['a']), { failures: [] }],
    ['keeps a failed item this check collects again and a skipped one', { failures: [failed('a', 1), failed('b', 3, true)] },
      report(['a', 'b'], ['a']), null],
    ['changes nothing without progress', {}, report([]), null],
  ])('%s', (_case, current, checked, patch) => {
    expect(progressAfterCheck(record(current), checked)).toEqual(patch);
  });
});

describe('excludedItems', () => {
  it.each<[string, Partial<SubscriptionRecord>, string, string[]]>([
    ['leaves out an item found out of a range that starts no earlier', { outOfRange: [{ key: 'a', before: at(DAY) }] }, at(DAY), ['a']],
    ['includes an item found out of a range that started later', { outOfRange: [{ key: 'a', before: at(DAY) }] }, at(0), []],
    ['leaves out a skipped item and includes one to try again', { failures: [failed('a', 3, true), failed('b', 1)] }, at(0), ['a']],
  ])('%s', (_case, current, since, excluded) => {
    expect([...excludedItems(record(current), since)]).toEqual(excluded);
  });
});
