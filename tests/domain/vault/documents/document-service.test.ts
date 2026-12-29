// Broken, a document is lost when indexing fails, a video is captured twice, or synchronously provided
// files and web pages duplicate, overwrite user edits, or fail to re-collect after deletion.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentService, type DocumentServiceOptions } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { DocumentVault, NewDocument } from '../../../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, memoryCatalogVault, unusedVaultWrite } from '../../../support/document-vault-stubs.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { CapturedDocument } from '../../../../src/shared/sources/source-contract.js';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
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
