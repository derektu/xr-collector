// Broken, an import overwrites a person's newer change, or another machine's progress overwrites this machine's.
import { describe, expect, it } from 'vitest';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import { importedSubscription, subscriptionContent, SUBSCRIPTION_FIELDS } from '../../../../src/domain/subscriptions/storage/subscription-fields.js';

const checkFailures = { count: 2, since: '2026-10-17T00:00:00.000Z', error: { code: 'network_error', message: '無法連線。' } };

const record: Required<SubscriptionRecord> = {
  id: 'UCa', title: '頻道 A', url: 'https://www.youtube.com/channel/UCa', enabled: true, addedAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-02T00:00:00.000Z', settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
  nextCheckAt: '2026-10-20T00:00:00.000Z', lastDispatchedAt: '2026-10-19T00:00:00.000Z', lastCheckedAt: '2026-10-19T00:10:00.000Z',
  checkFailures, autoPausedAt: '2026-10-18T00:00:00.000Z',
  outOfRange: [{ key: 'aaaaaaaaaa1', before: '2026-09-01T00:00:00.000Z' }],
  failures: [{ key: 'aaaaaaaaaa2', title: '影片', attempts: 1, errorCode: 'network_error', failedAt: '2026-10-19T00:00:00.000Z', skipped: false, url: null }],
};

const other: Required<SubscriptionRecord> = {
  id: 'UCa', title: '頻道 A（改名）', url: 'https://www.youtube.com/channel/UCa/videos', enabled: false, addedAt: '2026-09-05T00:00:00.000Z',
  updatedAt: '2026-10-21T00:00:00.000Z', settings: { intervalMinutes: 360, backfillDays: 7, backfillMaxItems: 5, documentStatus: 'published' },
  nextCheckAt: '2026-10-25T00:00:00.000Z', lastDispatchedAt: '2026-10-24T00:00:00.000Z', lastCheckedAt: '2026-10-24T00:10:00.000Z',
  checkFailures: { ...checkFailures, count: 4 }, autoPausedAt: '2026-10-24T00:20:00.000Z',
  outOfRange: [{ key: 'bbbbbbbbbb1', before: '2026-10-01T00:00:00.000Z' }],
  failures: [{ key: 'bbbbbbbbbb2', title: '另一支', attempts: 2, errorCode: 'capture_failed', failedAt: '2026-10-24T00:00:00.000Z', skipped: false, url: null }],
};

const base: SubscriptionRecord = { ...record, autoPausedAt: null };
const otherByPerson: SubscriptionRecord = { ...other, autoPausedAt: null };
const pausedItself: SubscriptionRecord = { ...record, enabled: false };

const fields = Object.keys(SUBSCRIPTION_FIELDS) as Array<keyof SubscriptionRecord>;
const partOf = (part: string) => fields.filter((field) => SUBSCRIPTION_FIELDS[field] === part);

describe('the field table', () => {
  it('classes every field of a record', () => {
    expect([...fields].sort()).toEqual(Object.keys(record).sort());
    expect(partOf('person').sort()).toEqual(['enabled', 'settings', 'title', 'updatedAt', 'url']);
  });

  it('counts a change of a person field other than updatedAt as a change of content, and no other', () => {
    const changed = fields.filter((field) => subscriptionContent({ ...base, [field]: other[field] }) !== subscriptionContent(base));
    expect(changed.sort()).toEqual(['enabled', 'settings', 'title', 'url']);
  });

  it('counts a pause the subscription made itself, and the end of it, as no change of content', () => {
    expect(subscriptionContent(pausedItself)).toBe(subscriptionContent(base));
    expect(subscriptionContent({ ...base, enabled: false })).not.toBe(subscriptionContent(base));
  });
});

describe('an imported subscription', () => {
  it('takes the person fields from the other machine, keeps the local identity and progress, and starts the schedule over', () => {
    expect(importedSubscription(base, otherByPerson)).toEqual({
      id: 'UCa', addedAt: base.addedAt,
      title: other.title, url: other.url, enabled: false, settings: other.settings, updatedAt: other.updatedAt,
      lastCheckedAt: base.lastCheckedAt, checkFailures: base.checkFailures, outOfRange: base.outOfRange, failures: base.failures,
      nextCheckAt: null, lastDispatchedAt: null, autoPausedAt: null,
    });
  });

  it('keeps the local lastCheckedAt, also when the local record has none', () => {
    expect(importedSubscription(record, other).lastCheckedAt).toBe(record.lastCheckedAt);
    const { outOfRange: _outOfRange, failures: _failures, ...withoutOptionalLists } = record;
    const imported = importedSubscription({ ...withoutOptionalLists, lastCheckedAt: null, checkFailures: null }, other);
    expect(imported.lastCheckedAt).toBeNull();
    expect(imported.checkFailures).toBeNull();
    expect('outOfRange' in imported).toBe(false);
    expect('failures' in imported).toBe(false);
  });

  it('leaves the local subscription on when it paused itself only on the other machine', () => {
    const imported = importedSubscription(base, other);
    expect(imported).toMatchObject({ enabled: true, settings: other.settings, checkFailures: base.checkFailures, autoPausedAt: null });
  });

  it('keeps a pause the local subscription made itself while the person setting leaves it on, on either machine', () => {
    for (const incoming of [{ ...otherByPerson, enabled: true }, other]) {
      expect(importedSubscription(pausedItself, incoming)).toMatchObject({
        enabled: false, autoPausedAt: record.autoPausedAt, checkFailures: record.checkFailures, settings: other.settings,
      });
    }
  });

  it('replaces a pause the local subscription made itself with a pause by the person', () => {
    const imported = importedSubscription(pausedItself, otherByPerson);
    expect(imported.enabled).toBe(false);
    expect(imported.autoPausedAt).toBeNull();
  });

  it('arrives whole with a fresh schedule when the Vault does not have it, keeping fields the program does not define', () => {
    const incoming = { ...otherByPerson, cursor: 'kept' } as SubscriptionRecord;
    expect(importedSubscription(undefined, incoming)).toEqual({ ...otherByPerson, cursor: 'kept', nextCheckAt: null, lastDispatchedAt: null, autoPausedAt: null });
  });

  it('arrives on, without the failures that paused it, when it paused itself on the other machine', () => {
    expect(importedSubscription(undefined, other)).toEqual({
      ...otherByPerson, enabled: true, checkFailures: null, nextCheckAt: null, lastDispatchedAt: null, autoPausedAt: null,
    });
  });
});
