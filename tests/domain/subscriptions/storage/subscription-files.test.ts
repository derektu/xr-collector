// Broken, a Vault's subscription files are misread, overwritten or lost across a restart.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonScheduleStore } from '../../../../src/domain/subscriptions/storage/schedule-store.js';
import { SUBSCRIPTION_FIELDS } from '../../../../src/domain/subscriptions/storage/subscription-fields.js';
import { subscriptionsFromJson } from '../../../../src/domain/subscriptions/storage/subscription-files.js';
import { JsonSubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import { channel } from '../../../support/exchange-fixtures.js';
import { TestResources } from '../../../support/job-harness.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const YOUTUBE_SPEC = PRODUCT_SOURCES.requireSubscribing('youtube').urlCollection.subscription;
const VALID_SETTINGS = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
const VALID_FAILURE = {
  key: 'aaaaaaaaaaa', title: '影片', attempts: 2, errorCode: 'no_subtitles',
  failedAt: '2026-10-15T03:30:00.000Z', skipped: false, url: null,
};

const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

async function vault(files: { channels?: unknown; schedule?: unknown }): Promise<string> {
  const root = await resources.tempDir('xr-subscription-files-');
  await mkdir(path.join(root, 'settings'));
  if (files.channels !== undefined) await writeFile(path.join(root, 'settings', 'youtube-channels.json'), JSON.stringify(files.channels));
  if (files.schedule !== undefined) await writeFile(path.join(root, 'settings', 'schedule.json'), JSON.stringify(files.schedule));
  return root;
}

const read = async (root: string, name: string) => JSON.parse(await readFile(path.join(root, 'settings', name), 'utf8')) as unknown;

function row(id: string, enabled = true): SubscriptionRecord {
  return {
    id, title: `頻道 ${id}`, url: `https://www.youtube.com/channel/${id}/videos`, enabled,
    addedAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    settings: VALID_SETTINGS,
    nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: '2026-10-15T03:30:00.000Z',
    checkFailures: null, autoPausedAt: null,
  };
}

function omitField<T extends object, K extends keyof T>(record: T, field: K): Omit<T, K> {
  const copy = { ...record };
  delete copy[field];
  return copy;
}

function rowWithUnknownFields(id: string, enabled = true) {
  return { ...row(id, enabled), extraObject: { name: 'extra', items: ['one'] }, extraFlag: false };
}

describe('subscription file versions and validation', () => {
  it('reads no file of another version, leaves it untouched and does not convert it', async () => {
    const shared = { version: 1, enabled: true, intervalMinutes: 60, lastAttemptAt: null, nextRunAt: null };
    const root = await vault({ channels: [row('UCa')], schedule: shared });
    const before = await readFile(path.join(root, 'settings', 'youtube-channels.json'));
    await expect(new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
    await expect(new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES)).load()).rejects.toThrow('Invalid collection schedule settings');
    expect(await readFile(path.join(root, 'settings', 'youtube-channels.json'))).toEqual(before);
    expect(await read(root, 'schedule.json')).toEqual(shared);
    const brokenSchedule = await vault({ schedule: { version: 2 } });
    await expect(new JsonScheduleStore(new VaultFileWriter(brokenSchedule, PRODUCT_SOURCES)).load()).rejects.toThrow('Invalid collection schedule settings');
  });

  it.each<[string, unknown]>([
    ['empty object', {}],
    ['version 2 envelope', { version: 2, channels: [] }],
    ['version 4 envelope', { version: 4, channels: [] }],
    ['invalid intervalMinutes', { version: 3, channels: [{ ...row('UCa'), settings: { ...VALID_SETTINGS, intervalMinutes: 45 } }] }],
    ['mixed valid and invalid backfillDays', { version: 3, channels: [row('UCa'), { ...row('UCb'), settings: { ...VALID_SETTINGS, backfillDays: 61 } }] }],
    ['legacy backfillWindow setting', { version: 3, channels: [{ ...row('UCa'), settings: { intervalMinutes: 30, backfillWindow: '1m', backfillMaxItems: 10 } }] }],
    ['invalid documentStatus value', { version: 3, channels: [{ ...row('UCa'), settings: { ...VALID_SETTINGS, documentStatus: 'final' } }] }],
    ['missing documentStatus in settings', { version: 3, channels: [{ ...row('UCa'), settings: omitField(VALID_SETTINGS, 'documentStatus') }] }],
    ['missing updatedAt in one row of a mixed file', { version: 3, channels: [row('UCa'), omitField(row('UCb'), 'updatedAt')] }],
    ['missing nextCheckAt', { version: 3, channels: [omitField(row('UCa'), 'nextCheckAt')] }],
    ['missing lastDispatchedAt', { version: 3, channels: [omitField(row('UCa'), 'lastDispatchedAt')] }],
    ['missing lastCheckedAt', { version: 3, channels: [omitField(row('UCa'), 'lastCheckedAt')] }],
    ['missing checkFailures', { version: 3, channels: [omitField(row('UCa'), 'checkFailures')] }],
    ['missing autoPausedAt', { version: 3, channels: [omitField(row('UCa'), 'autoPausedAt')] }],
    ['invalid nextCheckAt type', { version: 3, channels: [{ ...row('UCa'), nextCheckAt: 1 }] }],
    ['invalid lastDispatchedAt type', { version: 3, channels: [{ ...row('UCa'), lastDispatchedAt: true }] }],
    ['invalid lastCheckedAt type', { version: 3, channels: [{ ...row('UCa'), lastCheckedAt: {} }] }],
    ['invalid autoPausedAt type', { version: 3, channels: [{ ...row('UCa'), autoPausedAt: 1 }] }],
    ['checkFailures count < 1', { version: 3, channels: [{ ...row('UCa'), checkFailures: { count: 0, since: '2026-10-15T03:30:00.000Z', error: { code: 'x', message: 'x' } } }] }],
    ['checkFailures missing error', { version: 3, channels: [{ ...row('UCa'), checkFailures: { count: 2, since: '2026-10-15T03:30:00.000Z' } }] }],
    ['failure attempts < 1', { version: 3, channels: [{ ...row('UCa'), failures: [{ ...VALID_FAILURE, attempts: 0 }] }] }],
    ['failure skipped non-boolean', { version: 3, channels: [{ ...row('UCa'), failures: [{ ...VALID_FAILURE, skipped: 'no' }] }] }],
    ['failure missing key', { version: 3, channels: [{ ...row('UCa'), failures: [omitField(VALID_FAILURE, 'key')] }] }],
    ['failure missing url', { version: 3, channels: [{ ...row('UCa'), failures: [omitField(VALID_FAILURE, 'url')] }] }],
    ['outOfRange missing key', { version: 3, channels: [{ ...row('UCa'), outOfRange: [{ before: '2026-09-01T00:00:00.000Z' }] }] }],
    ['outOfRange missing before', { version: 3, channels: [{ ...row('UCa'), outOfRange: [{ key: 'aaaaaaaaaaa' }] }] }],
  ])('rejects malformed channel payload: %s', (_case, payload) => {
    expect(() => subscriptionsFromJson(YOUTUBE_SPEC, payload)).toThrow('Invalid YouTube channel settings');
  });
});

describe('JsonSubscriptionStore and JsonScheduleStore', () => {
  it('persists subscriptions with their settings as version 3 across instances', async () => {
    const root = await vault({});
    const first = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    const customSettings = { intervalMinutes: 15, backfillDays: 7, backfillMaxItems: 5, documentStatus: 'published' as const };
    await first.add({ ...row('UCa'), settings: customSettings });
    await first.add({ ...row('UCb'), settings: customSettings });
    await first.update('UCa', { enabled: false });
    expect(await first.updateWith(() => new Map([['UCa', { nextCheckAt: null }], ['UCmissing', { nextCheckAt: null }]]))).toHaveLength(1);

    const restarted = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    expect(await restarted.list()).toEqual([
      expect.objectContaining({ id: 'UCa', enabled: false, settings: customSettings, nextCheckAt: null }),
      expect.objectContaining({ id: 'UCb', enabled: true, settings: customSettings }),
    ]);
    expect(await read(root, 'youtube-channels.json')).toMatchObject({ version: 3 });
    await restarted.remove('UCa');
    expect((await new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).map((entry) => entry.id)).toEqual(['UCb']);
  });

  it('keeps fields the store does not know through reads and saves (R-10)', async () => {
    const root = await vault({ channels: { version: 3, channels: [rowWithUnknownFields('UCa'), row('UCb')] } });
    const store = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    expect(await store.list()).toEqual([rowWithUnknownFields('UCa'), row('UCb')]);
    await store.update('UCa', { enabled: false });
    const saved = await read(root, 'youtube-channels.json') as { channels: Array<Record<string, unknown>> };
    expect(saved.channels[0]).toMatchObject({ enabled: false, extraObject: rowWithUnknownFields('UCa').extraObject, extraFlag: false });
  });

  it('reads and writes failed items and outOfRange as collection progress, omitting empty lists', async () => {
    const failureWithUrl = { ...VALID_FAILURE, key: 'bbbbbbbbbbb', url: 'https://example.com/item/b' };
    const root = await vault({ channels: { version: 3, channels: [row('UCa')] } });
    const store = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now: () => new Date('2026-10-16T00:00:00.000Z') });
    expect((await store.list())[0]!.failures).toBeUndefined();
    await store.update('UCa', { failures: [VALID_FAILURE, failureWithUrl], outOfRange: [{ key: 'ccccccccccc', before: '2026-09-01T00:00:00.000Z' }] });
    const saved = await read(root, 'youtube-channels.json') as { version: number; channels: Array<Record<string, unknown>> };
    expect(saved.version).toBe(3);
    expect(saved.channels[0]).toMatchObject({
      failures: [VALID_FAILURE, failureWithUrl],
      outOfRange: [{ key: 'ccccccccccc', before: '2026-09-01T00:00:00.000Z' }],
      updatedAt: '2026-09-01T00:00:00.000Z',
    });
    expect((await new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list())[0]!.failures).toEqual([VALID_FAILURE, failureWithUrl]);
    await store.update('UCa', { failures: [], outOfRange: [] });
    const cleared = (await read(root, 'youtube-channels.json') as { channels: Array<Record<string, unknown>> }).channels[0]!;
    expect(cleared).not.toHaveProperty('failures');
    expect(cleared).not.toHaveProperty('outOfRange');
  });

  it('keeps other fields of the schedule file when saving the switch, and defaults missing schedule files to enabled', async () => {
    const withExtra = await vault({ schedule: { version: 2, enabled: true, note: 'kept' } });
    await new JsonScheduleStore(new VaultFileWriter(withExtra, PRODUCT_SOURCES)).save({ enabled: false });
    expect(await read(withExtra, 'schedule.json')).toEqual({ version: 2, enabled: false, note: 'kept' });

    const empty = await vault({});
    const scheduleStore = new JsonScheduleStore(new VaultFileWriter(empty, PRODUCT_SOURCES));
    expect(await scheduleStore.load()).toEqual({ enabled: true });
    await scheduleStore.save({ enabled: false });
    expect(await new JsonScheduleStore(new VaultFileWriter(empty, PRODUCT_SOURCES)).load()).toEqual({ enabled: false });
    expect(await read(empty, 'schedule.json')).toEqual({ version: 2, enabled: false });
  });
});

const at = (day: number) => `2030-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
const storeAt = (root: string, when?: string) => new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', when ? { now: () => new Date(when) } : {});

describe('subscription change and removal times', () => {
  it('stamps updatedAt only for person fields, and not for collection progress or automatic pause/resume', async () => {
    const root = await vault({});
    const store = storeAt(root, at(1));
    const alternative: Required<SubscriptionRecord> = {
      id: 'UCalt', title: '頻道改名', url: 'https://www.youtube.com/@new', enabled: false,
      addedAt: '2026-09-05T00:00:00.000Z', updatedAt: '2026-10-21T00:00:00.000Z',
      settings: { intervalMinutes: 360, backfillDays: 7, backfillMaxItems: 5, documentStatus: 'draft' },
      nextCheckAt: '2026-10-25T00:00:00.000Z', lastDispatchedAt: '2026-10-24T00:00:00.000Z', lastCheckedAt: '2026-10-24T00:10:00.000Z',
      checkFailures: { count: 2, since: '2026-10-17T00:00:00.000Z', error: { code: 'network_error', message: '無法連線。' } },
      autoPausedAt: '2026-10-24T00:20:00.000Z',
      outOfRange: [{ key: 'bbbbbbbbbb1', before: '2026-10-01T00:00:00.000Z' }],
      failures: [VALID_FAILURE],
    };
    const mutableFields = (Object.keys(SUBSCRIPTION_FIELDS) as Array<keyof SubscriptionRecord>)
      .filter((field) => !['id', 'addedAt', 'updatedAt'].includes(field));

    const stamped: string[] = [];
    for (const field of mutableFields) {
      const id = `UC-${field}`;
      const base = row(id);
      await store.add(base);
      await store.update(id, { [field]: alternative[field] });
      const saved = (await store.get(id))!;
      expect(saved[field]).toEqual(alternative[field]);
      if (saved.updatedAt !== base.updatedAt) stamped.push(field);
    }
    expect(stamped.sort()).toEqual(['enabled', 'settings', 'title', 'url']);

    const autoPausedBase = row('UC-autopause');
    await store.add(autoPausedBase);
    await store.update('UC-autopause', { enabled: false, nextCheckAt: null, autoPausedAt: alternative.autoPausedAt });
    expect((await store.get('UC-autopause'))!.updatedAt).toBe(autoPausedBase.updatedAt);
    await store.update('UC-autopause', { enabled: true, autoPausedAt: null });
    expect((await store.get('UC-autopause'))!.updatedAt).toBe(autoPausedBase.updatedAt);
  });

  it('records a removal with the store clock and lifts it when the channel is subscribed again', async () => {
    const root = await vault({});
    await storeAt(root).add(channel('UC123'));
    expect(await storeAt(root, at(3)).remove('UC123')).toBe(true);
    expect(await storeAt(root).removals()).toEqual([{ id: 'UC123', title: '頻道 UC123', url: 'https://www.youtube.com/channel/UC123', removedAt: at(3) }]);
    expect(await storeAt(root).remove('UC123')).toBe(false);
    await storeAt(root).add(channel('UC123', { addedAt: at(4) }));
    expect(await storeAt(root).removals()).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, 'settings/youtube-channels.json'), 'utf8'))).not.toHaveProperty('removed');
  });
});
