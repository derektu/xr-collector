// Broken, starting the App reads the whole Vault again, lists and counts miss what changed outside the
// App, or a lost catalog brings back different lists than the Vault holds.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { transcriptDocument } from '../../../support/youtube-documents.js';
import { ManagedTranscriptSearch, type SearchBackend } from '../../../../src/domain/search/managed-transcript-search.js';
import { catalogFile } from '../../../../src/domain/vault/documents/catalog-file.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { DocumentCatalog } from '../../../../src/domain/vault/documents/document-catalog.js';
import { MarkdownVault } from '../../../../src/domain/vault/documents/markdown-vault.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { video } from '../../../support/exchange-fixtures.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { openSearchBackend } from '../../../support/search.js';

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function temporary(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-catalog-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

function documentFile(root: string, videoId: string): string {
  return path.join(root, 'vault', 'documents', 'youtube', `${videoId}.md`);
}

async function vaultWithCatalog(root: string, clock: { now: Date }): Promise<{ vault: MarkdownVault; reads: string[] }> {
  const reads: string[] = [];
  const vault = new MarkdownVault(new VaultFileWriter(path.join(root, 'vault'), PRODUCT_SOURCES), {
    now: () => clock.now,
    catalog: DocumentCatalog.open(catalogFile(path.join(root, 'catalog'), path.join(root, 'vault'))),
    readText: async (file) => {
      reads.push(path.basename(file, '.md'));
      return readFile(file, 'utf8');
    },
  });
  cleanup.push(() => vault.close());
  await vault.rescan();
  return { vault, reads };
}

function recordingSearch(backend: SearchBackend) {
  const calls = { upserts: [] as string[], removes: [] as string[] };
  const recording: SearchBackend = {
    count: () => backend.count(),
    versions: () => backend.versions(),
    clear: () => backend.clear(),
    upsert: async (documents) => { calls.upserts.push(...documents.map(({ id }) => id)); await backend.upsert(documents); },
    remove: async (ids) => { calls.removes.push(...ids); await backend.remove(ids); },
    search: (query, excludeIds) => backend.search(query, excludeIds),
  };
  return { recording, calls };
}

async function listed(vault: MarkdownVault): Promise<Array<[string, string]>> {
  return (await vault.page({}, { offset: 0, limit: 100 })).documents.map(({ id, title }) => [id, title]);
}

describe('the document catalog at startup', () => {
  it('reads only the files changed, added or removed outside the App, and search updates only those documents', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const backend = await openSearchBackend(path.join(root, 'search.sqlite'));
    cleanup.push(() => backend.close());
    const first = await vaultWithCatalog(root, clock);
    for (const id of ['keep0000001', 'edit0000001', 'gone0000001']) {
      clock.now = new Date(clock.now.getTime() + 60_000);
      await first.vault.add(transcriptDocument(video(id)));
    }
    await new ManagedTranscriptSearch(backend, first.vault, recordingLog()).start();
    first.vault.close();

    const edited = (await readFile(documentFile(root, 'edit0000001'), 'utf8')).replace('影片 edit0000001', '外部改過的標題').replace('的字幕。', '外部改寫的冰河字幕。');
    await writeFile(documentFile(root, 'edit0000001'), edited);
    await rm(documentFile(root, 'gone0000001'));
    const added = (await readFile(documentFile(root, 'keep0000001'), 'utf8')).replaceAll('keep0000001', 'added000001');
    await writeFile(documentFile(root, 'added000001'), added);

    const restarted = await vaultWithCatalog(root, clock);
    expect(restarted.reads.sort()).toEqual(['added000001', 'edit0000001']);
    expect(await listed(restarted.vault)).toEqual([
      ['youtube:edit0000001', '外部改過的標題'],
      ['youtube:added000001', '影片 added000001'],
      ['youtube:keep0000001', '影片 keep0000001'],
    ]);

    restarted.reads.length = 0;
    const { recording, calls } = recordingSearch(backend);
    const search = new ManagedTranscriptSearch(recording, restarted.vault, recordingLog());
    await search.start();
    expect(restarted.reads.sort()).toEqual(['added000001', 'edit0000001']);
    expect(calls.upserts.sort()).toEqual(['youtube:added000001', 'youtube:edit0000001']);
    expect(calls.removes).toEqual(['youtube:gone0000001']);
    expect((await search.search({ query: '冰河' })).hits.map(({ id }) => id)).toEqual(['youtube:edit0000001']);
    expect((await search.search({ query: 'gone0000001' })).total).toBe(0);
  });

  it('rebuilds a deleted catalog from the Vault with the same lists and counts', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const first = await vaultWithCatalog(root, clock);
    await first.vault.add(transcriptDocument(video('aaaaaaaaaa1', { channelId: 'UC-a' })));
    await first.vault.add(transcriptDocument(video('aaaaaaaaaa2', { channelId: 'UC-a' })));
    clock.now = new Date('2026-10-02T00:00:00.000Z');
    await first.vault.add(transcriptDocument(video('bbbbbbbbbb1', { channelId: null, channelTitle: '沒有 ID 的頻道' })), { status: 'draft' });
    const views = async (vault: MarkdownVault) => ({
      page: await vault.page({}, { offset: 0, limit: 100 }),
      drafts: await vault.page({ status: 'draft' }, { offset: 0, limit: 100 }),
      publishers: await vault.publishers(),
      channel: await vault.publisherDocuments('youtube', 'UC-a'),
      versions: await vault.versions(),
    });
    const before = await views(first.vault);
    first.vault.close();
    const file = catalogFile(path.join(root, 'catalog'), path.join(root, 'vault'));
    for (const entry of [file, `${file}-wal`, `${file}-shm`]) await rm(entry, { force: true });

    const rebuilt = await vaultWithCatalog(root, clock);

    expect(rebuilt.reads.sort()).toEqual(['aaaaaaaaaa1', 'aaaaaaaaaa2', 'bbbbbbbbbb1']);
    expect(await views(rebuilt.vault)).toEqual(before);
  });

  it('rejects the query whose scan fails and scans again at the next query', async () => {
    const root = await temporary();
    await mkdir(path.join(root, 'vault', 'documents'), { recursive: true });
    await writeFile(path.join(root, 'vault', 'documents', 'youtube'), 'a file where the folder belongs');
    const vault = new MarkdownVault(new VaultFileWriter(path.join(root, 'vault'), PRODUCT_SOURCES), { catalog: DocumentCatalog.open(':memory:') });
    cleanup.push(() => vault.close());

    await expect(vault.page({}, { offset: 0, limit: 10 })).rejects.toThrow();

    await rm(path.join(root, 'vault', 'documents', 'youtube'));
    await vault.add(transcriptDocument(video('aaaaaaaaaa1')));
    expect((await vault.page({}, { offset: 0, limit: 10 })).total).toBe(1);
  });

  it('fails lists with the file to fix while a document file cannot be read, and lists again once it is fixed', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const first = await vaultWithCatalog(root, clock);
    await first.vault.add(transcriptDocument(video('aaaaaaaaaa1')));
    first.vault.close();
    const original = await readFile(documentFile(root, 'aaaaaaaaaa1'), 'utf8');
    await writeFile(documentFile(root, 'aaaaaaaaaa1'), 'not a document');

    const restarted = await vaultWithCatalog(root, clock);
    await expect(restarted.vault.page({}, { offset: 0, limit: 10 })).rejects.toMatchObject({
      code: 'vault_invalid', file: 'documents/youtube/aaaaaaaaaa1.md',
    });

    await writeFile(documentFile(root, 'aaaaaaaaaa1'), original);
    expect((await restarted.vault.page({}, { offset: 0, limit: 10 })).total).toBe(1);
  });
});

describe('the document catalog while the App writes', () => {
  it('shows every write the App makes in lists and counts at once', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const { vault, reads } = await vaultWithCatalog(root, clock);
    const documents = new DocumentService(vault, undefined, { log: recordingLog() });
    await documents.save(transcriptDocument(video('aaaaaaaaaa1', { channelId: 'UC-a' })));
    let note = '';
    const steps: Array<{ write: string; act: () => Promise<unknown>; titles: string[]; drafts: number; channel: number }> = [
      { write: 'collect', act: () => documents.save(transcriptDocument(video('aaaaaaaaaa2', { channelId: 'UC-a' }))), titles: ['影片 aaaaaaaaaa2', '影片 aaaaaaaaaa1'], drafts: 0, channel: 2 },
      { write: 'create a note', act: async () => { note = (await documents.createNote({ title: '筆記', bodyMarkdown: '內容', status: 'draft' })).id; }, titles: ['筆記', '影片 aaaaaaaaaa2', '影片 aaaaaaaaaa1'], drafts: 1, channel: 2 },
      { write: 'edit', act: async () => documents.updateContent(note, { title: '改過的筆記', revision: (await documents.read(note)).revision }), titles: ['改過的筆記', '影片 aaaaaaaaaa2', '影片 aaaaaaaaaa1'], drafts: 1, channel: 2 },
      { write: 'change the status', act: async () => documents.setStatus(note, 'published', (await documents.read(note)).revision), titles: ['改過的筆記', '影片 aaaaaaaaaa2', '影片 aaaaaaaaaa1'], drafts: 0, channel: 2 },
      { write: 'delete', act: () => documents.delete('youtube:aaaaaaaaaa1'), titles: ['改過的筆記', '影片 aaaaaaaaaa2'], drafts: 0, channel: 1 },
      { write: 'restore', act: () => documents.trash.restore('youtube:aaaaaaaaaa1'), titles: ['改過的筆記', '影片 aaaaaaaaaa2', '影片 aaaaaaaaaa1'], drafts: 0, channel: 2 },
      { write: 'delete again', act: () => documents.delete('youtube:aaaaaaaaaa2'), titles: ['改過的筆記', '影片 aaaaaaaaaa1'], drafts: 0, channel: 1 },
      { write: 'purge', act: () => documents.trash.purge('youtube:aaaaaaaaaa2'), titles: ['改過的筆記', '影片 aaaaaaaaaa1'], drafts: 0, channel: 1 },
    ];
    for (const step of steps) {
      clock.now = new Date(clock.now.getTime() + 60_000);
      await step.act();
      reads.length = 0;
      const page = await documents.listDocuments({}, { offset: 0, limit: 100 });
      const publishers = await documents.publishers();
      expect({
        write: step.write,
        titles: page.documents.map(({ title }) => title),
        drafts: page.statusCounts.draft,
        channel: publishers.find((row) => row.publisher?.id === 'UC-a')?.count ?? 0,
        count: await documents.count(),
      }).toEqual({ write: step.write, titles: step.titles, drafts: step.drafts, channel: step.channel, count: step.titles.length });
      expect(reads.sort()).toEqual(page.documents.map(({ sourceId }) => sourceId).sort());
    }
  });
});

describe('the document catalog with malformed SQLite rows', () => {
  it('rejects a corrupt document status in the catalog instead of returning broken counts', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const { vault } = await vaultWithCatalog(root, clock);
    await vault.add(transcriptDocument(video('aaaaaaaaaa1')));
    const file = catalogFile(path.join(root, 'catalog'), path.join(root, 'vault'));
    const raw = new DatabaseSync(file);
    try {
      raw.prepare("update documents set status = 'bogus' where id = ?").run('youtube:aaaaaaaaaa1');
    } finally {
      raw.close();
    }

    const catalog = DocumentCatalog.open(file);
    cleanup.push(() => catalog.close());
    expect(() => catalog.page({}, { offset: 0, limit: 10 })).toThrow(/status.*bogus/u);
  });

  it.each([
    ['broken JSON', '{'],
    ['missing required fields', JSON.stringify({ id: 'youtube:aaaaaaaaaa1' })],
    ['invalid status inside metadata', JSON.stringify({
      id: 'youtube:aaaaaaaaaa1', type: 'Transcript', sourceType: 'youtube', sourceId: 'aaaaaaaaaa1',
      sourceUrl: null, title: 'T', publisher: null, publishedAt: null, collectedAt: '2026-10-01T00:00:00.000Z',
      status: 'bogus', details: null,
    })],
  ])('rejects corrupt metadata JSON (%s) when reading pages or publisher documents', async (_label, broken) => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const { vault } = await vaultWithCatalog(root, clock);
    await vault.add(transcriptDocument(video('aaaaaaaaaa1', { channelId: 'UC-a' })));
    const file = catalogFile(path.join(root, 'catalog'), path.join(root, 'vault'));
    const raw = new DatabaseSync(file);
    try {
      raw.prepare('update documents set metadata = ? where id = ?').run(broken, 'youtube:aaaaaaaaaa1');
    } finally {
      raw.close();
    }

    const catalog = DocumentCatalog.open(file);
    cleanup.push(() => catalog.close());
    expect(() => catalog.page({}, { offset: 0, limit: 10 })).toThrow(/Invalid document metadata/u);
    expect(() => catalog.publisherDocuments('youtube', 'UC-a')).toThrow(/Invalid document metadata/u);
  });
});

describe('the document catalog ordering, filters and excerpts', () => {
  it('orders pages newest first with ties broken by ID, strips markdown in excerpts, and keeps unknown frontmatter untouched on read', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const { vault } = await vaultWithCatalog(root, clock);
    const documents = new DocumentService(vault, undefined, { log: recordingLog() });

    const ids = Array.from({ length: 12 }, (_, index) => `page${String(index).padStart(7, '0')}`);
    for (let index = 0; index < ids.length; index += 1) {
      clock.now = new Date(Date.UTC(2026, 9, 1, 0, Math.floor(index / 2)));
      const videoId = ids[index]!;
      await vault.add(transcriptDocument(video(videoId, {
        channelId: 'UC-a',
        bodyMarkdown: `## 段落標題\n\n這是 **${videoId}** 的[字幕](https://example.com)正文。`,
      })));
    }
    const targetFile = documentFile(root, 'page0000011');
    const withUnknown = (await readFile(targetFile, 'utf8')).replace('tags: []\n', 'tags: []\ncollector_extension:\n  note: kept\n');
    await writeFile(targetFile, withUnknown);
    await vault.rescan();

    const pages = await Promise.all([0, 5, 10].map((offset) => documents.listDocuments({}, { offset, limit: 5 })));
    expect(pages.map((page) => [page.offset, page.limit, page.total, page.documents.length, page.nextOffset]))
      .toEqual([[0, 5, 12, 5, 5], [5, 5, 12, 5, 10], [10, 5, 12, 2, null]]);
    const expected = [...ids].sort((left, right) => Math.floor(ids.indexOf(right) / 2) - Math.floor(ids.indexOf(left) / 2) || left.localeCompare(right));
    expect(pages.flatMap((page) => page.documents.map((doc) => doc.id))).toEqual(expected.map((id) => `youtube:${id}`));
    expect(pages[0]!.documents[0]).toMatchObject({
      id: 'youtube:page0000010',
      excerpt: '段落標題 這是 page0000010 的字幕正文。',
    });

    const loaded = await documents.read('youtube:page0000011');
    expect(loaded.bodyMarkdown).toContain('## 段落標題');
    expect(loaded).not.toHaveProperty('excerpt');
    expect(await readFile(targetFile, 'utf8')).toContain('collector_extension');
  });

  it('filters by sourceType, publisherId, publisherId=none and status with source-scoped statusCounts', async () => {
    const root = await temporary();
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const { vault } = await vaultWithCatalog(root, clock);
    const documents = new DocumentService(vault, undefined, { log: recordingLog() });

    await vault.add(transcriptDocument(video('samename001', { channelId: 'UC-a', channelTitle: '同名頻道' })), { status: 'published' });
    clock.now = new Date('2026-10-02T00:00:00.000Z');
    await vault.add(transcriptDocument(video('samename002', { channelId: 'UC-a', channelTitle: '同名頻道' })), { status: 'draft' });
    clock.now = new Date('2026-10-03T00:00:00.000Z');
    await vault.add(transcriptDocument(video('samename003', { channelId: 'UC-b', channelTitle: '同名頻道' })), { status: 'published' });
    clock.now = new Date('2026-10-04T00:00:00.000Z');
    await vault.add(transcriptDocument(video('nopubid0001', { channelId: null, channelTitle: '未記錄 ID 的頻道' })), { status: 'draft' });

    const pageA = await documents.listDocuments({ sourceType: 'youtube', publisherId: 'UC-a' }, { offset: 0, limit: 20 });
    expect(pageA.documents.map((doc) => doc.id)).toEqual(['youtube:samename002', 'youtube:samename001']);
    expect(pageA.statusCounts).toEqual({ draft: 1, published: 1 });

    const pageAPublished = await documents.listDocuments({ sourceType: 'youtube', publisherId: 'UC-a', status: 'published' }, { offset: 0, limit: 20 });
    expect(pageAPublished.documents.map((doc) => doc.id)).toEqual(['youtube:samename001']);
    expect(pageAPublished).toMatchObject({ total: 1, statusCounts: { draft: 1, published: 1 } });

    const pageB = await documents.listDocuments({ sourceType: 'youtube', publisherId: 'UC-b' }, { offset: 0, limit: 20 });
    expect(pageB.documents.map((doc) => doc.id)).toEqual(['youtube:samename003']);

    const pageNone = await documents.listDocuments({ sourceType: 'youtube', publisherId: 'none' }, { offset: 0, limit: 20 });
    expect(pageNone.documents.map((doc) => [doc.id, doc.publisher])).toEqual([
      ['youtube:nopubid0001', { id: null, name: '未記錄 ID 的頻道' }],
    ]);

    const allDrafts = await documents.listDocuments({ status: 'draft' }, { offset: 0, limit: 20 });
    expect(allDrafts.documents.map((doc) => doc.id)).toEqual(['youtube:nopubid0001', 'youtube:samename002']);
    expect(allDrafts).toMatchObject({ total: 2, statusCounts: { draft: 2, published: 2 } });
  });
});
