// Broken, a document is lost when indexing fails, a video is captured twice, edits or status changes
// overwrite concurrent or external modifications, no-op writes touch the disk, or synchronously provided
// files and web pages duplicate, overwrite user edits, or fail to re-collect after deletion.
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import type { Change } from '../../../../src/shared/api/changes.js';
import { DocumentService, type DocumentServiceOptions } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { DocumentVault, NewDocument } from '../../../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, memoryCatalogVault, unusedVaultWrite } from '../../../support/document-vault-stubs.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { CapturedDocument } from '../../../../src/shared/sources/source-contract.js';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
import { video } from '../../../support/exchange-fixtures.js';
import { transcriptDocument, transcriptOf } from '../../../support/youtube-documents.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { recordingLog } from '../../../support/log.js';

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function realVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-doc-service-'));
  directories.push(root);
  return { root, vault: memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES)) };
}

const captureResult: CapturedTranscript = {
  videoId: 'dQw4w9WgXcQ',
  sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: '測試影片',
  channelId: 'channel-1',
  channelTitle: '測試頻道',
  publishedAt: '2026-09-01T00:00:00.000Z',
  languageCode: 'zh-Hant',
  languageName: '繁體中文',
  subtitleKind: 'manual',
  bodyMarkdown: '第一句',
};

class MemoryVault extends MemoryListing implements DocumentVault {
  readonly sources = PRODUCT_SOURCES;
  document: SavedDocument | null = null;

  async getByKey(): Promise<SavedDocument | null> {
    return this.document;
  }

  async add(document: CapturedDocument): Promise<SavedDocument> {
    const capture = transcriptOf(document);
    this.document = {
      id: `youtube:${capture.videoId}`,
      type: 'Transcript',
      title: capture.title,
      sourceType: 'youtube',
      sourceUrl: capture.sourceUrl,
      sourceId: capture.videoId,
      publisher: { id: capture.channelId, name: capture.channelTitle },
      publishedAt: capture.publishedAt,
      collectedAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z', revision: 'rev-test', status: 'published', contentExtent: 'full',
      details: { languageCode: capture.languageCode, languageName: capture.languageName, subtitleKind: capture.subtitleKind },
      bodyMarkdown: capture.bodyMarkdown,
    };
    return this.document;
  }

  protected held() {
    return this.document ? [this.document] : [];
  }

  async read(): Promise<SavedDocument | null> {
    return this.document;
  }

  readonly writeEdit = unusedVaultWrite;
  readonly trash = EMPTY_TRASH;
  readonly now = () => new Date();
}

describe('DocumentService', () => {
  it('keeps a newly saved document when its search-index update fails', async () => {
    const vault = new MemoryVault();
    let indexAttempted = false;
    const documents = new DocumentService(
      vault,
      {
        index: async () => {
          indexAttempted = true;
          throw new Error('index unavailable');
        },
      },
      { log: recordingLog() },
    );

    const { document } = await documents.save(transcriptDocument(captureResult));
    const outcome = await documents.index(document);

    expect(indexAttempted).toBe(true);
    expect(outcome).toEqual({ indexed: false, message: expect.any(String) });
    expect(await documents.read('youtube:dQw4w9WgXcQ')).toMatchObject({ title: '測試影片' });
  });

  it('finds an existing document by its YouTube ID', async () => {
    const vault = new MemoryVault();
    const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
    expect(await documents.findExisting({ sourceType: 'youtube', sourceId: 'dQw4w9WgXcQ' })).toBeNull();
    const { document } = await documents.save(transcriptDocument(captureResult));
    expect(await documents.findExisting({ sourceType: 'youtube', sourceId: 'dQw4w9WgXcQ' })).toEqual(document);
    expect(await documents.index(document)).toEqual({ indexed: true });
  });

  it('saveProvided deduplicates by key without overwriting edits, saves distinct keys separately, and reports missing search', async () => {
    const { root, vault } = await realVault();
    const events: Parameters<NonNullable<DocumentServiceOptions['recordEvent']>>[0][] = [];
    const documents = new DocumentService(vault, undefined, { log: recordingLog(), recordEvent: (entry) => events.push(entry) });
    const firstFile: NewDocument = {
      sourceType: 'file',
      key: 'aaaaaaaaaaaaaaaa',
      sourceUrl: null,
      title: '2026_展望',
      publisher: null,
      publishedAt: null,
      contentExtent: 'full',
      details: { fileName: '2026_展望.md', originalFormat: 'md', sizeBytes: 42 },
      bodyMarkdown: '# 2026 半導體展望\n\n第一段研究內容。',
    };

    const created = await documents.saveProvided(firstFile, 'draft', { detail: 'decoded_as_big5' });
    expect(created).toMatchObject({
      outcome: 'created',
      indexed: false,
      indexMessage: expect.any(String),
      document: {
        id: 'file:aaaaaaaaaaaaaaaa',
        type: 'File',
        sourceType: 'file',
        title: '2026_展望',
        status: 'draft',
        sourceUrl: null,
        publisher: null,
        details: { fileName: '2026_展望.md', originalFormat: 'md', sizeBytes: 42 },
      },
    });
    expect(events).toContainEqual(expect.objectContaining({ eventType: 'document.saved', documentId: 'file:aaaaaaaaaaaaaaaa', detail: 'decoded_as_big5' }));
    expect(events).toContainEqual(expect.objectContaining({ eventType: 'document.index_failed', documentId: 'file:aaaaaaaaaaaaaaaa' }));

    await documents.updateContent(created.document.id, {
      title: '使用者已修改的標題',
      revision: created.document.revision,
    });

    const duplicate = await documents.saveProvided({ ...firstFile, title: '改了檔名' }, 'published');
    expect(duplicate).toMatchObject({
      outcome: 'existing',
      indexed: true,
      document: { id: 'file:aaaaaaaaaaaaaaaa', title: '使用者已修改的標題', status: 'draft' },
    });

    const changed = await documents.saveProvided({ ...firstFile, key: 'bbbbbbbbbbbbbbbb', bodyMarkdown: '新增第二段。' }, 'published');
    expect(changed.outcome).toBe('created');
    expect(changed.document.id).toBe('file:bbbbbbbbbbbbbbbb');

    const diskText = await readFile(path.join(root, 'documents', 'file', 'aaaaaaaaaaaaaaaa.md'), 'utf8');
    expect(diskText).toContain('type: File');
    expect(diskText).toContain('file_name: 2026_展望.md');
  });

  it('saveProvided serializes concurrent submissions for the same key and re-collects a trashed document', async () => {
    const { vault } = await realVault();
    const indexed: string[] = [];
    const documents = new DocumentService(vault, {
      index: async (doc) => { indexed.push(doc.id); },
      remove: async () => undefined,
    }, { log: recordingLog() });
    const webPage: NewDocument = {
      sourceType: 'web',
      key: '1234567890abcdef',
      sourceUrl: 'https://blog.example.com/posts/dedup-1',
      title: '並發去重文章',
      publisher: null,
      publishedAt: null,
      contentExtent: 'full',
      details: null,
      bodyMarkdown: '並發與去重測試文章內容。',
    };

    const [first, second] = await Promise.all([
      documents.saveProvided(webPage, 'published'),
      documents.saveProvided({ ...webPage, title: '重複送出' }, 'draft'),
    ]);
    expect([first.outcome, second.outcome].sort()).toEqual(['created', 'existing']);
    expect(first.document.id).toBe('web:1234567890abcdef');
    expect(second.document.id).toBe('web:1234567890abcdef');
    expect(await documents.count()).toBe(1);
    expect(indexed).toEqual(['web:1234567890abcdef']);

    await documents.delete('web:1234567890abcdef');
    expect(await documents.trash.list()).toHaveLength(1);

    const recollected = await documents.saveProvided(webPage, 'draft');
    expect(recollected).toMatchObject({
      outcome: 'created',
      indexed: true,
      document: { id: 'web:1234567890abcdef', status: 'draft' },
    });
    expect(await documents.trash.list()).toEqual([]);
  });
});

async function editableVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-doc-edit-service-'));
  directories.push(root);
  const clock = { now: new Date('2026-11-01T00:00:00.000Z') };
  const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now });
  await vault.add(transcriptDocument(video('edit0000001', { bodyMarkdown: '\\>\\> 第一段 \\[music\\]。\n\n第二段。' })));
  await vault.add(transcriptDocument(video('edit0000002', { bodyMarkdown: '會被刪除的文件。' })));
  const events: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = [];
  const changes: Change[] = [];
  const indexed: SavedDocument[] = [];
  const documents = new DocumentService(
    vault,
    { index: async (document) => { indexed.push(document); } },
    { log: recordingLog(), recordEvent: (entry) => events.push(entry), noteChange: (change) => changes.push(change) },
  );
  const file = path.join(root, 'documents', 'youtube', 'edit0000001.md');
  return { clock, documents, events, changes, indexed, file };
}

describe('DocumentService editing and status', () => {
  const ID = 'youtube:edit0000001';

  it('updateContent writes changes, indexes, notifies and records, and does nothing when content is unchanged', async () => {
    const { clock, documents, events, changes, indexed, file } = await editableVault();
    const initial = await documents.read(ID);
    expect(initial.updatedAt).toBe(initial.collectedAt);
    expect(initial.revision).toMatch(/^[0-9a-f]{64}$/u);

    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(file, old, old);
    const [beforeText, { mtimeMs }] = [await readFile(file, 'utf8'), await stat(file)];
    clock.now = new Date('2026-11-02T00:00:00.000Z');

    const noop = await documents.updateContent(ID, {
      title: initial.title,
      bodyMarkdown: '\\>> 第一段 \\[music]。\n\n第二段。\n',
      revision: initial.revision,
    });
    expect(noop.updatedAt).toBe(initial.updatedAt);
    expect(noop.revision).toBe(initial.revision);
    expect(await readFile(file, 'utf8')).toBe(beforeText);
    expect((await stat(file)).mtimeMs).toBe(mtimeMs);
    expect([indexed, changes, events]).toEqual([[], [], []]);

    const saved = await documents.updateContent(ID, {
      title: '新標題',
      bodyMarkdown: '\\>> 第一段 \\[music]。\n\n修改後的第二段。\n',
      revision: initial.revision,
    });
    expect(saved).toMatchObject({
      id: ID,
      title: '新標題',
      updatedAt: '2026-11-02T00:00:00.000Z',
      bodyMarkdown: '\\>\\> 第一段 \\[music\\]。\n\n修改後的第二段。',
    });
    expect(saved.revision).not.toBe(initial.revision);
    const text = await readFile(file, 'utf8');
    expect(text).toContain('\ntitle: 新標題\n');
    expect(text).toContain('  updated_at: 2026-11-02T00:00:00.000Z\n');
    expect(indexed.map((doc) => [doc.id, doc.title])).toEqual([[ID, '新標題']]);
    expect(changes).toEqual([{ kind: 'document', id: ID }]);
    expect(events.map(({ eventType, documentId }) => [eventType, documentId])).toEqual([['document.edited', ID]]);
  });

  it('updateContent rejects stale revisions, external disk edits and concurrent writes with document_changed', async () => {
    const { clock, documents, events, indexed, file } = await editableVault();
    const initial = await documents.read(ID);

    clock.now = new Date('2026-11-02T00:00:00.000Z');
    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', revision: initial.revision });
    const newer = await readFile(file, 'utf8');
    await expect(documents.updateContent(ID, { bodyMarkdown: '舊版本的修改。', revision: initial.revision }))
      .rejects.toMatchObject({ code: 'document_changed' });
    expect(await readFile(file, 'utf8')).toBe(newer);

    const beforeExternal = await documents.read(ID);
    events.length = 0;
    indexed.length = 0;
    const external = newer.replace('別處的修改。', '外部直接改寫的正文。');
    await writeFile(file, external);
    await expect(documents.updateContent(ID, { bodyMarkdown: '過期修改。', revision: beforeExternal.revision }))
      .rejects.toMatchObject({ code: 'document_changed' });
    await expect(documents.updateContent(ID, { title: beforeExternal.title, status: beforeExternal.status, revision: beforeExternal.revision }))
      .rejects.toMatchObject({ code: 'document_changed' });
    expect(await readFile(file, 'utf8')).toBe(external);
    expect([events, indexed]).toEqual([[], []]);

    const fresh = await documents.read(ID);
    const settled = await Promise.allSettled([
      documents.updateContent(ID, { title: '並發修改一', revision: fresh.revision }),
      documents.updateContent(ID, { title: '並發修改二', revision: fresh.revision }),
    ]);
    const fulfilled = settled.filter((result): result is PromiseFulfilledResult<SavedDocument> => result.status === 'fulfilled');
    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'document_changed' });
    expect(fulfilled[0]!.value.revision).not.toBe(fresh.revision);
    expect(await readFile(file, 'utf8')).toContain(`\ntitle: ${fulfilled[0]!.value.title}\n`);
  });

  it('updateContent writes content and status together when publishing, keeps body untouched for status-only edits, and rejects stale publish', async () => {
    const { clock, documents, events, indexed, file } = await editableVault();
    const initial = await documents.read(ID);
    await documents.setStatus(ID, 'draft', initial.revision);
    events.length = 0;
    indexed.length = 0;

    const draft = await documents.read(ID);
    clock.now = new Date('2026-11-03T00:00:00.000Z');
    const published = await documents.updateContent(ID, { title: '發布的標題', status: 'published', revision: draft.revision });
    expect(published).toMatchObject({ title: '發布的標題', status: 'published', updatedAt: '2026-11-03T00:00:00.000Z' });
    const publishedText = await readFile(file, 'utf8');
    expect(publishedText).toContain('\ntitle: 發布的標題\n');
    expect(publishedText).toContain('\nstatus: published\n');
    expect(indexed.map((doc) => [doc.title, doc.status])).toEqual([['發布的標題', 'published']]);
    expect(events.map(({ eventType, detail }) => [eventType, detail])).toEqual([
      ['document.edited', undefined],
      ['document.status_changed', 'published'],
    ]);

    events.length = 0;
    clock.now = new Date('2026-11-04T00:00:00.000Z');
    const drafted = await documents.updateContent(ID, { title: published.title, status: 'draft', revision: published.revision });
    expect(drafted).toMatchObject({ status: 'draft', updatedAt: '2026-11-04T00:00:00.000Z' });
    const draftedText = await readFile(file, 'utf8');
    expect(draftedText.split('\n---\n')[1]).toBe(publishedText.split('\n---\n')[1]);
    expect(events.map(({ eventType }) => eventType)).toEqual(['document.status_changed']);

    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', revision: drafted.revision });
    const newer = await readFile(file, 'utf8');
    await expect(documents.updateContent(ID, { bodyMarkdown: '舊版本。', status: 'published', revision: drafted.revision }))
      .rejects.toMatchObject({ code: 'document_changed' });
    expect(await readFile(file, 'utf8')).toBe(newer);
    expect((await documents.read(ID)).status).toBe('draft');
  });

  it('setStatus handles transitions, no-op without touching disk, external modification, concurrent writes and missing or trashed documents', async () => {
    const { documents, events, changes, indexed, file } = await editableVault();
    const initial = await documents.read(ID);

    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(file, old, old);
    const [beforeText, { mtimeMs }] = [await readFile(file, 'utf8'), await stat(file)];
    const same = await documents.setStatus(ID, 'published', initial.revision);
    expect([same.status, same.revision]).toEqual(['published', initial.revision]);
    expect(await readFile(file, 'utf8')).toBe(beforeText);
    expect((await stat(file)).mtimeMs).toBe(mtimeMs);
    expect([indexed, changes, events]).toEqual([[], [], []]);

    const external = beforeText.replace('第二段。', '外部改寫且保留 updated_at');
    await writeFile(file, external);
    await expect(documents.setStatus(ID, 'draft', initial.revision)).rejects.toMatchObject({ code: 'document_changed' });
    await expect(documents.setStatus(ID, 'published', initial.revision)).rejects.toMatchObject({ code: 'document_changed' });
    expect(await readFile(file, 'utf8')).toBe(external);
    expect([indexed, changes, events]).toEqual([[], [], []]);

    const fresh = await documents.read(ID);
    const settled = await Promise.allSettled([
      documents.setStatus(ID, 'draft', fresh.revision),
      documents.setStatus(ID, 'draft', fresh.revision),
    ]);
    const fulfilled = settled.filter((result): result is PromiseFulfilledResult<SavedDocument> => result.status === 'fulfilled');
    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'document_changed' });
    expect(fulfilled[0]!.value).toMatchObject({ status: 'draft' });
    expect(fulfilled[0]!.value.revision).not.toBe(fresh.revision);
    expect(events.map(({ eventType, detail, documentId }) => [eventType, detail, documentId])).toEqual([
      ['document.status_changed', 'draft', ID],
    ]);
    expect(changes).toEqual([{ kind: 'document', id: ID }]);
    expect(indexed.map((doc) => [doc.id, doc.status])).toEqual([[ID, 'draft']]);

    await documents.delete('youtube:edit0000002');
    await expect(documents.updateContent('youtube:edit0000002', { title: '改', revision: fresh.revision }))
      .rejects.toMatchObject({ code: 'document_deleted' });
    await expect(documents.setStatus('youtube:edit0000002', 'draft', fresh.revision))
      .rejects.toMatchObject({ code: 'document_deleted' });
    await expect(documents.updateContent('youtube:zzzzzzzzzzz', { title: '改', revision: fresh.revision }))
      .rejects.toMatchObject({ code: 'document_not_found' });
    await expect(documents.setStatus('youtube:zzzzzzzzzzz', 'draft', fresh.revision))
      .rejects.toMatchObject({ code: 'document_not_found' });
    await expect(documents.trash.read('youtube:zzzzzzzzzzz'))
      .rejects.toMatchObject({ code: 'document_not_found' });
  });
});
