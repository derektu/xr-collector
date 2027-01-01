// Broken, a document the user deleted cannot be brought back, comes back changed, comes back on its own through
// collection, loses serialization between document and trash mutations, or the trash purges what it should keep.
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
import { youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { DocumentService, type DocumentServiceOptions } from '../../../../src/domain/vault/documents/document-service.js';
import { PURGED_FILE } from '../../../../src/domain/vault/documents/purged-documents.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { eventSpec } from '../../../../src/shared/activity/event-catalog.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { Timers } from '../../../../src/shared/lib/time.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { ScriptedYouTubeSource, TestResources, waitForJobSettled, watchUrl } from '../../../support/job-harness.js';
import { createJobManager } from '../../../support/job-manager.js';
import { memoryJobRecords } from '../../../support/job-records.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { SubscriptionRecorder } from '../../../support/subscription-recorder.js';
import { eventually } from '../../../support/wait.js';
import { transcriptDocument, youtubeKey } from '../../../support/youtube-documents.js';

const T0 = new Date('2026-10-16T00:00:00.000Z');
const CHANNEL = 'UCdeletiontestchannel000';
const DAY = 24 * 60 * 60 * 1000;

const resources = new TestResources();
afterEach(() => resources.dispose());

const vid = (name: string) => name.padEnd(11, '0').slice(0, 11);

function captured(id: string): CapturedTranscript {
  return {
    videoId: id, sourceUrl: watchUrl(id), title: `影片 ${id}`, channelId: CHANNEL, channelTitle: '刪除測試頻道',
    publishedAt: null, languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual', bodyMarkdown: `正文 ${id}`,
  };
}

const SUBSCRIPTION: SubscriptionRecord = {
  id: CHANNEL, title: '刪除測試頻道', url: `https://www.youtube.com/channel/${CHANNEL}/videos`, enabled: true, addedAt: T0.toISOString(), updatedAt: T0.toISOString(),
  settings: { intervalMinutes: 30, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'published' },
  nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null,
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  resources.onDispose(resolve);
  return { promise, resolve };
}

async function trashWorld() {
  const root = await resources.tempDir('xr-deletion-');
  const clock = { now: new Date(T0) };
  const tick = (ms = 1000) => { clock.now = new Date(clock.now.getTime() + ms); };
  const vault = resources.trackStore(memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now }));
  const indexed = new Map<string, SavedDocument>();
  const removed: string[] = [];
  let removeGate: Promise<void> | null = null;
  const search = {
    index: async (document: SavedDocument) => { indexed.set(document.id, document); },
    remove: async (id: string) => {
      removed.push(id);
      if (removeGate) await removeGate;
      indexed.delete(id);
    },
  };
  const events: Parameters<NonNullable<DocumentServiceOptions['recordEvent']>>[0][] = [];
  const documents = new DocumentService(vault, search, {
    log: recordingLog(),
    recordEvent: (entry) => events.push({ ...entry, severity: entry.severity ?? eventSpec(entry.eventType)!.severity }),
  });

  return {
    root, vault, documents, clock, tick, indexed, removed, events,
    async addIndexed(id: string) {
      const { document } = await documents.save(transcriptDocument(captured(id)));
      await documents.index(document);
      return document;
    },
    holdRemovals() {
      const gate = deferred();
      removeGate = gate.promise;
      return () => { removeGate = null; gate.resolve(); };
    },
  };
}

async function collectionWorld() {
  const base = await trashWorld();
  const subs = new SubscriptionRecorder();
  const subscription = subs.add('youtube', SUBSCRIPTION, { settings: SUBSCRIPTION.settings });
  const source = new ScriptedYouTubeSource();
  resources.onDispose(() => source.releaseAll());
  const records = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now: () => base.clock.now }));
  const plugins = [youtubePlugin(source)];
  let sequence = 0;
  const manager = resources.track(createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: base.root, vaultId: 'vault-id', store: records.jobs, plugins, documents: base.documents,
    limits: { discovery: 1, capture: 1 }, now: () => base.clock.now, createId: () => `job-${++sequence}`,
  }));
  subs.attach(manager, { plugins, documents: base.documents, now: () => base.clock.now });

  return {
    ...base, subs, subscription, source, manager,
    setListing(ids: string[]) {
      source.channelVideos.set(CHANNEL, ids.map((id) => ({ id, title: `影片 ${id}`, url: watchUrl(id), publishedAt: null, upcoming: false })));
    },
    release(id: string) {
      source.holdCaptures.delete(id);
      if (source.holds.has(id)) source.release(id);
    },
    async collect(id: string) {
      const submission = await manager.submitItem('youtube', watchUrl(id));
      return waitForJobSettled(manager, submission.job.id);
    },
    async checkChannel() {
      const submission = await subs.submitCheck('youtube', subscription, 'manual');
      return waitForJobSettled(manager, submission.job.id);
    },
  };
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

const documentFile = (root: string, id: string) => path.join(root, 'documents/youtube', `${id}.md`);
const trashFile = (root: string, id: string) => path.join(root, '.trash/youtube', `${id}.md`);
const bodyOf = (text: string) => text.slice(text.indexOf('\n---\n'));
const withoutLines = (text: string, pattern: RegExp) => text.split('\n').filter((line) => !pattern.test(line)).join('\n');

async function purgedRecords(root: string): Promise<Array<{ sourceType: string; sourceId: string; purgedAt: string }>> {
  if (!(await exists(path.join(root, PURGED_FILE)))) return [];
  return (JSON.parse(await readFile(path.join(root, PURGED_FILE), 'utf8')) as { purged: Array<{ sourceType: string; sourceId: string; purgedAt: string }> }).purged;
}

describe('deleting moves the document into the trash, and restoring brings it back (#1)', () => {
  it('moves the whole file into .trash with its deletion time, hides it from every read, and restores the same body and status', async () => {
    const w = await trashWorld();
    const a = vid('alpha');
    const b = vid('bravo');
    await w.addIndexed(a);
    await w.addIndexed(b);
    w.tick();
    const loaded = await w.documents.read(`youtube:${a}`);
    await w.documents.setStatus(`youtube:${a}`, 'draft', loaded.revision);
    const original = await readFile(documentFile(w.root, a), 'utf8');
    w.tick();

    const result = await w.documents.delete(`youtube:${a}`);

    const deletedAt = w.clock.now.toISOString();
    expect(result).toEqual({ deleted: { id: `youtube:${a}`, sourceType: 'youtube', sourceId: a, title: `影片 ${a}`, deletedAt }, indexed: true });
    expect(await exists(documentFile(w.root, a))).toBe(false);
    const trashed = await readFile(trashFile(w.root, a), 'utf8');
    expect(bodyOf(trashed)).toBe(bodyOf(original));
    expect(withoutLines(trashed, /^ {2}deleted_at: /u)).toBe(original);
    expect(trashed).toContain(`  deleted_at: ${deletedAt}\n`);
    expect((await everyDocument(w.documents)).map((document) => document.id)).toEqual([`youtube:${b}`]);
    expect(await w.documents.publishers()).toEqual([expect.objectContaining({ sourceType: 'youtube', count: 1 })]);
    expect(await w.documents.findExisting(youtubeKey(a))).toBeNull();
    expect([...w.indexed.keys()]).toEqual([`youtube:${b}`]);
    expect(await w.documents.trash.list()).toEqual([expect.objectContaining({ id: `youtube:${a}`, status: 'draft', deletedAt })]);
    await expect(w.documents.read(`youtube:${a}`)).rejects.toMatchObject({ code: 'document_deleted' });
    await expect(w.documents.delete(`youtube:${a}`)).rejects.toMatchObject({ code: 'document_deleted' });
    await expect(w.documents.delete(`youtube:${vid('nothing')}`)).rejects.toMatchObject({ code: 'document_not_found' });

    w.tick();
    const restored = await w.documents.trash.restore(`youtube:${a}`);

    const back = await readFile(documentFile(w.root, a), 'utf8');
    expect(bodyOf(back)).toBe(bodyOf(original));
    expect(withoutLines(back, /^ {2}updated_at: /u)).toBe(withoutLines(original, /^ {2}updated_at: /u));
    expect(back).toContain(`  updated_at: ${w.clock.now.toISOString()}\n`);
    expect(restored).toMatchObject({ id: `youtube:${a}`, status: 'draft' });
    expect(await exists(trashFile(w.root, a))).toBe(false);
    expect(await w.documents.trash.list()).toEqual([]);
    expect(w.indexed.get(`youtube:${a}`)).toMatchObject({ status: 'draft' });
    await expect(w.documents.trash.restore(`youtube:${a}`)).rejects.toMatchObject({ code: 'document_not_found' });
    expect(w.events.map((event) => [event.eventType, event.documentId])).toEqual([
      ['document.status_changed', `youtube:${a}`], ['document.deleted', `youtube:${a}`], ['document.restored', `youtube:${a}`],
    ]);
  });

  it('answers before the index removal finishes, so a rebuild never holds up a deletion', async () => {
    const w = await trashWorld();
    const a = vid('alpha');
    await w.addIndexed(a);
    const open = w.holdRemovals();

    const result = await w.documents.delete(`youtube:${a}`);

    expect(result.indexed).toBe(true);
    expect(w.removed).toEqual([`youtube:${a}`]);
    expect(w.indexed.has(`youtube:${a}`)).toBe(true);
    open();
    await eventually(() => expect(w.indexed.has(`youtube:${a}`)).toBe(false));
  });

  it('reports no search exclusion when no search service runs', async () => {
    const root = await resources.tempDir('xr-deletion-nosearch-');
    const vault = resources.trackStore(memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES)));
    await vault.add(transcriptDocument(captured(vid('alpha'))));
    const result = await new DocumentService(vault, undefined, { log: recordingLog() }).delete(`youtube:${vid('alpha')}`);
    expect(result).toMatchObject({ indexed: false, indexMessage: expect.stringContaining('搜尋服務尚未啟用') });
  });
});

const IN_TRASH = async (w: Awaited<ReturnType<typeof trashWorld>>, id: string) => { await w.documents.delete(`youtube:${id}`); };
const PURGED = async (w: Awaited<ReturnType<typeof trashWorld>>, id: string) => { await w.documents.delete(`youtube:${id}`); w.tick(); await w.documents.trash.purge(`youtube:${id}`); };

describe('trashed and purged items and collection (#3)', () => {
  it.each([['in the trash', IN_TRASH], ['purged', PURGED]])('a channel check passes over an item %s without fetching it, where it still takes its place within the item limit', async (_case, remove) => {
    const w = await collectionWorld();
    const [a, b, c] = [vid('alpha'), vid('bravo'), vid('charlie')];
    await w.collect(a);
    w.tick();
    await remove(w, a);
    w.subscription.settings = { ...w.subscription.settings, backfillMaxItems: 3 };
    w.setListing([a, b, c, vid('delta')]);

    const job = await w.checkChannel();

    expect(job.items?.map((item) => item.sourceId)).toEqual([b, c]);
    expect(w.source.captures).toEqual([a, b, c]);
    expect((await everyDocument(w.documents)).map((document) => document.sourceId)).not.toContain(a);
  });

  it.each([['in the trash', IN_TRASH], ['purged', PURGED]])('an item a check queued ends skipped (deleted) without a capture once it is %s', async (_case, remove) => {
    const w = await collectionWorld();
    const [hold, a] = [vid('hold'), vid('alpha')];
    w.source.holdCaptures.add(hold);
    w.setListing([hold, a]);
    const check = await w.subs.submitCheck('youtube', w.subscription, 'manual');
    await w.source.holds.started(hold);
    await w.vault.add(transcriptDocument(captured(a)));
    w.tick();
    await remove(w, a);
    w.release(hold);

    const job = await waitForJobSettled(w.manager, check.job.id);

    expect(job.items?.find((item) => item.sourceId === a)).toMatchObject({ outcome: 'skipped', skipReason: 'deleted' });
    expect(w.source.captures).toEqual([hold]);
  });

  it.each([['in the trash', IN_TRASH], ['purged', PURGED]])('collects an item %s again for an explicit request that succeeds, clearing its trashed copy and purged record', async (_case, remove) => {
    const w = await collectionWorld();
    const a = vid('alpha');
    await w.collect(a);
    w.tick();
    await remove(w, a);
    w.tick();

    w.source.captureFailures.set(a, [new CollectorError('no_subtitles', '這支影片沒有字幕。')]);
    const failed = await w.collect(a);
    expect(failed.state).toBe('failed');
    expect(await w.vault.trash.deletedAt(`youtube:${a}`)).not.toBeNull();
    w.setListing([a]);
    expect((await w.checkChannel()).result?.outcome).toBe('empty');

    w.tick();
    const retry = await w.manager.retry(failed.id);
    const retried = await waitForJobSettled(w.manager, retry.job.id);
    expect(retried.result).toMatchObject({ outcome: 'created', documentId: `youtube:${a}` });
    expect(await exists(documentFile(w.root, a))).toBe(true);
    expect(await exists(trashFile(w.root, a))).toBe(false);
    expect(await purgedRecords(w.root)).toEqual([]);
    expect(w.indexed.has(`youtube:${a}`)).toBe(true);

    const captures = w.source.captures.length;
    expect((await w.checkChannel()).result?.outcome).toBe('empty');
    expect(w.source.captures).toHaveLength(captures);
  });

  it('refuses an explicit request made at the deletion time and saves a later one anew', async () => {
    const w = await trashWorld();
    const a = vid('alpha');
    await w.vault.add(transcriptDocument(captured(a)));
    await w.documents.delete(`youtube:${a}`);

    await expect(w.documents.save(transcriptDocument(captured(a)), { explicitAt: T0.toISOString(), status: 'published' })).rejects.toMatchObject({ code: 'document_deleted' });
    await expect(w.documents.save(transcriptDocument(captured(a)))).rejects.toMatchObject({ code: 'document_deleted' });

    const later = new Date(T0.getTime() + 1).toISOString();
    const result = await w.documents.save(transcriptDocument({ ...captured(a), bodyMarkdown: '重新收集的正文' }), { explicitAt: later, status: 'published' });
    expect(result.document.collectedAt).toBe(later);
    expect(await readFile(documentFile(w.root, a), 'utf8')).toContain('重新收集的正文');
    expect(await w.vault.trash.list()).toEqual([]);
  });

  it('skips an explicit job accepted before the deletion and collects one accepted after it', async () => {
    const w = await collectionWorld();
    const [hold, a] = [vid('hold'), vid('alpha')];
    w.source.holdCaptures.add(hold);
    const blocker = await w.manager.submitItem('youtube', watchUrl(hold));
    await w.source.holds.started(hold);
    const early = await w.manager.submitItem('youtube', watchUrl(a));
    w.tick();
    await w.vault.add(transcriptDocument(captured(a)));
    w.tick();
    await w.documents.delete(`youtube:${a}`);
    w.release(hold);
    await waitForJobSettled(w.manager, blocker.job.id);

    expect((await waitForJobSettled(w.manager, early.job.id)).result).toMatchObject({ outcome: 'skipped', skipReason: 'deleted' });
    expect(await w.documents.findExisting(youtubeKey(a))).toBeNull();

    w.tick();
    expect((await w.collect(a)).result).toMatchObject({ outcome: 'created' });
  });
});

describe('automatic purge (#4)', () => {
  it.each<[string, number, boolean, boolean]>([
    ['six days in the trash', 6 * DAY, false, false],
    ['eight days in the trash', 8 * DAY, false, true],
    ['exactly thirty days in the trash', 30 * DAY, false, true],
    ['thirty days and a moment in the trash', 30 * DAY + 1, true, true],
    ['forty days in the trash', 40 * DAY, true, true],
  ])('a document %s is purged by a 30-day retention: %s, and once the retention changes to 7 days: %s', async (_case, age, at30, at7) => {
    const w = await trashWorld();
    const a = vid('alpha');
    await w.vault.add(transcriptDocument(captured(a)));
    await w.documents.delete(`youtube:${a}`);
    w.clock.now = new Date(T0.getTime() + age);
    const expected = (purged: boolean) => ({ trashed: !purged, purged: purged ? [{ sourceType: 'youtube', sourceId: a, purgedAt: w.clock.now.toISOString() }] : [] });
    const state = async () => ({ trashed: await exists(trashFile(w.root, a)), purged: await purgedRecords(w.root) });

    expect(await w.documents.trash.retentionDays()).toBe(30);
    expect(await w.documents.trash.purgeExpired()).toBe(at30 ? 1 : 0);
    expect(await state()).toEqual(expected(at30));

    await w.documents.trash.setRetentionDays(7);
    expect(await w.documents.trash.purgeExpired()).toBe(at7 && !at30 ? 1 : 0);
    expect(await state()).toEqual(expected(at7));
    expect(await exists(documentFile(w.root, a))).toBe(false);
  });

  it('purges at start and then every day, until stopped', async () => {
    const w = await trashWorld();
    const [a, b] = [vid('alpha'), vid('bravo')];
    for (const id of [a, b]) await w.vault.add(transcriptDocument(captured(id)));
    await w.documents.delete(`youtube:${a}`);
    w.clock.now = new Date(T0.getTime() + 20 * DAY);
    await w.documents.delete(`youtube:${b}`);
    const daily: Array<{ ms: number; run: () => void }> = [];
    let stopped = false;
    const timers: Timers = { after: () => () => undefined, every: (ms, run) => { daily.push({ ms, run }); return () => { stopped = true; }; } };
    w.clock.now = new Date(T0.getTime() + 31 * DAY);
    const purgedIds = async () => (await purgedRecords(w.root)).map((record) => record.sourceId).sort();

    const stop = w.documents.trash.purgeEveryDay(timers);
    expect(daily.map((timer) => timer.ms)).toEqual([DAY]);
    await eventually(async () => {
      expect(await purgedIds()).toEqual([a]);
      expect((await w.documents.trash.list()).map((document) => document.sourceId)).toEqual([b]);
    });

    w.clock.now = new Date(T0.getTime() + 51 * DAY);
    daily[0]!.run();
    await eventually(async () => {
      expect(await purgedIds()).toEqual([a, b].sort());
      expect(await w.documents.trash.list()).toEqual([]);
    });
    stop();
    expect(stopped).toBe(true);
  });
});

describe('permanent deletion and emptying the trash (#5)', () => {
  it('leaves a document that a stopped move left in both places out of the trash, so purging never records it while it stays', async () => {
    const w = await trashWorld();
    const a = vid('alpha');
    await w.vault.add(transcriptDocument(captured(a)));
    const text = await readFile(documentFile(w.root, a), 'utf8');
    await w.documents.delete(`youtube:${a}`);
    await writeFile(documentFile(w.root, a), text);

    expect(await w.documents.trash.list()).toEqual([]);
    await expect(w.documents.trash.purge(`youtube:${a}`)).rejects.toMatchObject({ code: 'document_not_found' });
    expect(await w.documents.trash.empty()).toEqual({ purged: 0 });
    expect(await purgedRecords(w.root)).toEqual([]);
    expect((await w.documents.read(`youtube:${a}`)).id).toBe(`youtube:${a}`);
  });

  it('removes a trashed file for good and leaves a purged record; a document outside the trash is not purged', async () => {
    const w = await trashWorld();
    const [a, b] = [vid('alpha'), vid('bravo')];
    await w.vault.add(transcriptDocument(captured(a)));
    await w.vault.add(transcriptDocument(captured(b)));
    await w.documents.delete(`youtube:${a}`);
    w.tick();

    expect(await w.documents.trash.purge(`youtube:${a}`)).toEqual({
      purged: { id: `youtube:${a}`, sourceType: 'youtube', sourceId: a, title: `影片 ${a}`, purgedAt: w.clock.now.toISOString() },
    });
    expect(await exists(trashFile(w.root, a))).toBe(false);
    expect(await purgedRecords(w.root)).toEqual([{ sourceType: 'youtube', sourceId: a, purgedAt: w.clock.now.toISOString() }]);
    await expect(w.documents.trash.purge(`youtube:${b}`)).rejects.toMatchObject({ code: 'document_not_found' });
    expect(await exists(documentFile(w.root, b))).toBe(true);
    await expect(w.documents.read(`youtube:${a}`)).rejects.toMatchObject({ code: 'document_deleted' });
  });

  it('empties every trashed document into purged records and leaves the documents outside the trash', async () => {
    const w = await trashWorld();
    const [a, b, c] = [vid('alpha'), vid('bravo'), vid('charlie')];
    for (const id of [a, b, c]) await w.vault.add(transcriptDocument(captured(id)));
    await w.documents.delete(`youtube:${a}`);
    await w.documents.delete(`youtube:${b}`);
    w.tick();

    expect(await w.documents.trash.empty()).toEqual({ purged: 2 });

    expect(await w.documents.trash.list()).toEqual([]);
    expect((await purgedRecords(w.root)).map((record) => record.sourceId).sort()).toEqual([a, b].sort());
    expect((await everyDocument(w.documents)).map((document) => document.sourceId)).toEqual([c]);
    expect(w.events.filter((event) => event.eventType === 'trash.emptied')).toHaveLength(1);
  });
});

describe('shared per-document exclusive lock between DocumentService and DocumentService.trash', () => {
  async function lockVault(prefix: string, ids: string[]) {
    const root = await resources.tempDir(prefix);
    const clock = { now: new Date(T0) };
    const vault = resources.trackStore(memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now }));
    for (const id of ids) await vault.add(transcriptDocument(captured(id)));
    return { root, clock, vault };
  }

  function trackInFlight<T>(promise: Promise<T>): Promise<T> {
    resources.track({ close: () => Promise.allSettled([promise]) });
    return promise;
  }

  it('serializes trash.restore with concurrent DocumentService.delete on the same document', async () => {
    const [a, b] = [vid('alpha'), vid('bravo')];
    const { clock, vault } = await lockVault('xr-lock-restore-', [a, b]);
    const trace: string[] = [];
    const indexEntered = deferred();
    const indexGate = deferred();

    const originalPut = vault.trash.put.bind(vault.trash);
    vi.spyOn(vault.trash, 'put').mockImplementation(async (id, deletedAt) => {
      if (id === `youtube:${a}` && trace.length > 0) trace.push('delete:put');
      return originalPut(id, deletedAt);
    });

    const documents = new DocumentService(vault, {
      index: async (doc) => {
        if (doc.id === `youtube:${a}`) {
          trace.push('restore:index-start');
          indexEntered.resolve();
          await indexGate.promise;
          trace.push('restore:index-end');
        }
      },
      remove: async () => undefined,
    }, { log: recordingLog() });

    await documents.delete(`youtube:${a}`);
    clock.now = new Date(clock.now.getTime() + 1000);

    const restoring = trackInFlight(documents.trash.restore(`youtube:${a}`));
    await indexEntered.promise;
    const deletingSame = trackInFlight(documents.delete(`youtube:${a}`));
    await documents.delete(`youtube:${b}`);

    expect(trace).toEqual(['restore:index-start']);
    indexGate.resolve();
    await Promise.all([restoring, deletingSame]);

    expect(trace).toEqual(['restore:index-start', 'restore:index-end', 'delete:put']);
    expect((await documents.trash.list()).map((item) => item.id).sort()).toEqual([`youtube:${a}`, `youtube:${b}`].sort());
  });

  it('serializes DocumentService.save re-collection with concurrent trash.purgeExpired so the saved copy is never purged', async () => {
    const a = vid('alpha');
    const { root, clock, vault } = await lockVault('xr-lock-purge-', [a]);
    const trace: string[] = [];
    const addEntered = deferred();
    const addGate = deferred();
    const trashListed = deferred();

    const originalAdd = vault.add.bind(vault);
    const originalList = vault.trash.list.bind(vault.trash);
    const originalRead = vault.trash.read.bind(vault.trash);
    const originalForget = vault.trash.forget.bind(vault.trash);

    vi.spyOn(vault, 'add').mockImplementation(async (doc, options) => {
      trace.push('save:add-start');
      addEntered.resolve();
      await addGate.promise;
      const saved = await originalAdd(doc, options);
      trace.push('save:add-end');
      return saved;
    });
    vi.spyOn(vault.trash, 'list').mockImplementation(async () => {
      const items = await originalList();
      if (trace.length > 0) trashListed.resolve();
      return items;
    });
    vi.spyOn(vault.trash, 'read').mockImplementation(async (id) => {
      if (trace.length > 0) trace.push('purgeExpired:read');
      return originalRead(id);
    });
    vi.spyOn(vault.trash, 'forget').mockImplementation(async (id) => {
      await originalForget(id);
      trace.push('save:forget');
    });

    const documents = new DocumentService(vault, { index: async () => undefined, remove: async () => undefined }, { log: recordingLog() });
    await documents.delete(`youtube:${a}`);
    clock.now = new Date(T0.getTime() + 31 * DAY);

    const saving = trackInFlight(documents.save(transcriptDocument({ ...captured(a), bodyMarkdown: '重新收集的正文' }), {
      explicitAt: clock.now.toISOString(),
      status: 'published',
    }));
    await addEntered.promise;
    const purging = trackInFlight(documents.trash.purgeExpired());
    await trashListed.promise;

    expect(trace).toEqual(['save:add-start']);
    addGate.resolve();
    const [saved, purgedCount] = await Promise.all([saving, purging]);

    expect(purgedCount).toBe(0);
    expect(trace).toEqual(['save:add-start', 'save:add-end', 'save:forget', 'purgeExpired:read']);
    expect(saved.document.id).toBe(`youtube:${a}`);
    expect(await exists(documentFile(root, a))).toBe(true);
    expect(await purgedRecords(root)).toEqual([]);
  });
});
