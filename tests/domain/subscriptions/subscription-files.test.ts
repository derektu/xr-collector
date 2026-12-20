// Broken, a Vault's subscription files are misread, overwritten or lost across a restart.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonScheduleStore } from '../../../src/domain/subscriptions/schedule-store.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/subscription-store.js';
import { channel, settings } from '../../support/exchange-fixtures.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function vault(files: { channels?: unknown; schedule?: unknown }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscription-files-'));
  roots.push(root);
  await mkdir(path.join(root, 'settings'));
  if (files.channels !== undefined) await writeFile(path.join(root, 'settings', 'youtube-channels.json'), JSON.stringify(files.channels));
  if (files.schedule !== undefined) await writeFile(path.join(root, 'settings', 'schedule.json'), JSON.stringify(files.schedule));
  return root;
}

const read = async (root: string, name: string) => JSON.parse(await readFile(path.join(root, 'settings', name), 'utf8')) as unknown;

function row(id: string, enabled = true) {
  return {
    id, title: `頻道 ${id}`, url: `https://www.youtube.com/channel/${id}/videos`, enabled, addedAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z', nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: '2026-10-15T03:30:00.000Z',
    checkFailures: null, autoPausedAt: null,
  };
}

function rowWithUnknownFields(id: string, enabled = true) {
  return { ...row(id, enabled), extraObject: { name: 'extra', items: ['one'] }, extraFlag: false };
}

describe('subscription file versions', () => {
  it('reads no file of another version, leaves it untouched and does not convert it', async () => {
    const shared = { version: 1, enabled: true, intervalMinutes: 60, lastAttemptAt: null, nextRunAt: null };
    const root = await vault({ channels: [row('UCa')], schedule: shared });
    const before = await readFile(path.join(root, 'settings', 'youtube-channels.json'));
    await expect(new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
    await expect(new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES)).load()).rejects.toThrow('Invalid collection schedule settings');
    expect(await readFile(path.join(root, 'settings', 'youtube-channels.json'))).toEqual(before);
    expect(await read(root, 'schedule.json')).toEqual(shared);
  });

  it('rejects files it cannot read instead of guessing', async () => {
    const valid = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
    for (const channels of [
      {}, { version: 2, channels: [] }, { version: 4, channels: [] },
      { version: 3, channels: [{ ...row('UCa'), settings: { ...valid, intervalMinutes: 45 } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: valid }, { ...row('UCb'), settings: { ...valid, backfillDays: 61 } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: { intervalMinutes: 30, backfillWindow: '1m', backfillMaxItems: 10 } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: { ...valid, documentStatus: 'final' } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: valid, checkFailures: { count: 0, since: '2026-10-15T03:30:00.000Z', error: { code: 'x', message: 'x' } } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: valid, checkFailures: { count: 2, since: '2026-10-15T03:30:00.000Z' } }] },
      { version: 3, channels: [{ ...row('UCa'), settings: valid, autoPausedAt: 1 }] },
    ]) {
      const root = await vault({ channels });
      await expect(new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
    }
    const root = await vault({ schedule: { version: 2 } });
    await expect(new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES)).load()).rejects.toThrow('Invalid collection schedule settings');
  });

  it('rejects the whole file when any subscription lacks updatedAt, since import merge decides between two copies by it', async () => {
    const valid = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
    const { updatedAt: _updatedAt, ...withoutUpdatedAt } = row('UCb');
    const root = await vault({ channels: { version: 3, channels: [{ ...row('UCa'), settings: valid }, { ...withoutUpdatedAt, settings: valid }] } });
    await expect(new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
  });
});

describe('JsonSubscriptionStore', () => {
  it('persists subscriptions with their settings as version 3 across instances', async () => {
    const root = await vault({});
    const first = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    const settings = { intervalMinutes: 15, backfillDays: 7, backfillMaxItems: 5, documentStatus: 'published' as const };
    await first.add({ ...row('UCa'), settings });
    await first.add({ ...row('UCb'), settings });
    await first.update('UCa', { enabled: false });
    expect(await first.updateWith(() => new Map([['UCa', { nextCheckAt: null }], ['UCmissing', { nextCheckAt: null }]]))).toHaveLength(1);

    const restarted = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    expect(await restarted.list()).toEqual([
      expect.objectContaining({ id: 'UCa', enabled: false, settings, nextCheckAt: null }),
      expect.objectContaining({ id: 'UCb', enabled: true, settings }),
    ]);
    expect(await read(root, 'youtube-channels.json')).toMatchObject({ version: 3 });
    await restarted.remove('UCa');
    expect((await new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list()).map((channel) => channel.id)).toEqual(['UCb']);
  });

  it('reads a subscription saved without documentStatus as published, the same rule as a document without status', async () => {
    const { documentStatus: _documentStatus, ...withoutStatus } = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' };
    const root = await vault({ channels: { version: 3, channels: [{ ...row('UCa'), settings: withoutStatus }] } });
    expect((await new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list())[0]!.settings)
      .toEqual({ ...withoutStatus, documentStatus: 'published' });
  });

  it('rejects records missing any nullable progress/schedule field or holding invalid values', async () => {
    const valid = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
    const full = row('UCa');
    for (const missing of ['nextCheckAt', 'lastDispatchedAt', 'lastCheckedAt', 'checkFailures', 'autoPausedAt'] as const) {
      const record: Record<string, unknown> = { ...full, settings: valid };
      delete record[missing];
      const root = await vault({ channels: { version: 3, channels: [record] } });
      await expect(new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list())
        .rejects.toThrow('Invalid YouTube channel settings');
    }
    for (const invalid of [{ nextCheckAt: 1 }, { lastDispatchedAt: true }, { lastCheckedAt: {} }]) {
      const broken = await vault({ channels: { version: 3, channels: [{ ...full, settings: valid, ...invalid }] } });
      await expect(new JsonSubscriptionStore(new VaultFileWriter(broken, PRODUCT_SOURCES), 'youtube').list())
        .rejects.toThrow('Invalid YouTube channel settings');
    }
  });

  it('keeps fields the store does not know through reads and saves (R-10)', async () => {
    const settings = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
    const root = await vault({ channels: { version: 3, channels: [{ ...rowWithUnknownFields('UCa'), settings }, { ...row('UCb'), settings }] } });
    const store = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
    expect(await store.list()).toEqual([{ ...rowWithUnknownFields('UCa'), settings }, { ...row('UCb'), settings }]);
    await store.update('UCa', { enabled: false });
    const saved = await read(root, 'youtube-channels.json') as { channels: Array<Record<string, unknown>> };
    expect(saved.channels[0]).toMatchObject({ enabled: false, extraObject: rowWithUnknownFields('UCa').extraObject, extraFlag: false });
  });

  it('reads and writes failed items with a subscription, as collection progress that is not a change of it (N69-T1)', async () => {
    const settings = { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };
    const failure = { key: 'aaaaaaaaaaa', title: '影片', attempts: 2, errorCode: 'no_subtitles', failedAt: '2026-10-15T03:30:00.000Z', skipped: false, url: null };
    const failureWithUrl = { ...failure, key: 'bbbbbbbbbbb', url: 'https://example.com/item/b' };
    const root = await vault({ channels: { version: 3, channels: [{ ...row('UCa'), settings, updatedAt: '2026-09-01T00:00:00.000Z' }] } });
    const store = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now: () => new Date('2026-10-16T00:00:00.000Z') });
    expect((await store.list())[0]!.failures).toBeUndefined();
    await store.update('UCa', { failures: [failure, failureWithUrl], outOfRange: [{ key: 'ccccccccccc', before: '2026-09-01T00:00:00.000Z' }] });
    const saved = await read(root, 'youtube-channels.json') as { version: number; channels: Array<Record<string, unknown>> };
    expect(saved.version).toBe(3);
    expect(saved.channels[0]).toMatchObject({
      failures: [failure, failureWithUrl],
      outOfRange: [{ key: 'ccccccccccc', before: '2026-09-01T00:00:00.000Z' }],
      updatedAt: '2026-09-01T00:00:00.000Z',
    });
    expect((await new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube').list())[0]!.failures).toEqual([failure, failureWithUrl]);
    await store.update('UCa', { failures: [], outOfRange: [] });
    const cleared = (await read(root, 'youtube-channels.json') as { channels: Array<Record<string, unknown>> }).channels[0]!;
    expect(cleared).not.toHaveProperty('failures');
    expect(cleared).not.toHaveProperty('outOfRange');

    for (const broken of [
      { ...failure, attempts: 0 },
      { ...failure, skipped: 'no' },
      { title: '影片', attempts: 1, errorCode: 'x', failedAt: 'y', skipped: false, url: null },
      { key: 'aaaaaaaaaaa', title: '影片', attempts: 1, errorCode: 'x', failedAt: 'y', skipped: false },
    ]) {
      const invalid = await vault({ channels: { version: 3, channels: [{ ...row('UCa'), settings, failures: [broken] }] } });
      await expect(new JsonSubscriptionStore(new VaultFileWriter(invalid, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
    }
    for (const broken of [
      { before: '2026-09-01T00:00:00.000Z' },
      { key: 'aaaaaaaaaaa' },
    ]) {
      const invalid = await vault({ channels: { version: 3, channels: [{ ...row('UCa'), settings, outOfRange: [broken] }] } });
      await expect(new JsonSubscriptionStore(new VaultFileWriter(invalid, PRODUCT_SOURCES), 'youtube').list()).rejects.toThrow('Invalid YouTube channel settings');
    }
  });

  it('keeps other fields of the schedule file when saving the switch', async () => {
    const root = await vault({ schedule: { version: 2, enabled: true, note: 'kept' } });
    await new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES)).save({ enabled: false });
    expect(await read(root, 'schedule.json')).toEqual({ version: 2, enabled: false, note: 'kept' });
  });

  it('saves the automatic collection switch as version 2; a Vault without the file collects automatically', async () => {
    const root = await vault({});
    const store = new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES));
    expect(await store.load()).toEqual({ enabled: true });
    await store.save({ enabled: false });
    expect(await new JsonScheduleStore(new VaultFileWriter(root, PRODUCT_SOURCES)).load()).toEqual({ enabled: false });
    expect(await read(root, 'schedule.json')).toEqual({ version: 2, enabled: false });
  });
});

const at = (n: number) => `2030-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const store = (root: string, when?: string) => new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', when ? { now: () => new Date(when) } : {});

describe('subscription change and removal times', () => {
  it('stamps a subscription when a person changes its name, address, pause or settings, and not for collection progress', async () => {
    const root = await vault({});
    let day = 1;
    const store = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now: () => new Date(at(day)) });
    await store.add(channel('UC123'));
    expect((await store.list())[0]!.updatedAt).toBe('2026-09-18T00:00:00.000Z');
    const stamp = async () => (await store.list())[0]!.updatedAt;
    await store.update('UC123', { lastCheckedAt: '2026-10-18T00:00:00.000Z', nextCheckAt: null, outOfRange: [] });
    expect(await stamp()).toBe('2026-09-18T00:00:00.000Z');
    let previous = await stamp();
    for (const change of [
      () => store.update('UC123', { title: '新名稱' }), () => store.update('UC123', { url: 'https://www.youtube.com/@new' }),
      () => store.update('UC123', { enabled: false }), () => store.update('UC123', { settings: { ...settings, backfillMaxItems: 5 } }),
    ]) {
      day += 1;
      await change();
      const now = await stamp();
      expect(now! > previous!).toBe(true);
      previous = now;
    }
  });

  it('records a removal with the store clock and lifts it when the channel is subscribed again', async () => {
    const root = await vault({});
    await store(root).add(channel('UC123'));
    expect(await store(root, at(3)).remove('UC123')).toBe(true);
    expect(await store(root).removals()).toEqual([{ id: 'UC123', title: '頻道 UC123', url: 'https://www.youtube.com/channel/UC123', removedAt: at(3) }]);
    expect(await store(root).remove('UC123')).toBe(false);
    await store(root).add(channel('UC123', { addedAt: at(4) }));
    expect(await store(root).removals()).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, 'settings/youtube-channels.json'), 'utf8'))).not.toHaveProperty('removed');
  });
});
