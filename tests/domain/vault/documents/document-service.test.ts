// Broken, a document is lost when indexing fails, or a video is captured twice.
import { describe, expect, it } from 'vitest';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, unusedVaultWrite } from '../../../support/document-vault-stubs.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { CapturedDocument } from '../../../../src/shared/sources/source-contract.js';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
import { transcriptDocument } from '../../../support/youtube-documents.js';
import { transcriptOf } from '../../../support/youtube-documents.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { recordingLog } from '../../../support/log.js';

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
});
