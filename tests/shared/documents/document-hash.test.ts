// Broken, catalog and search hashes drift across property insertion orders or miss changes to source-specific details.
import { describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { documentHash, documentMetadata } from '../../../src/shared/documents/document-hash.js';

function baseDocument(overrides: Partial<SavedDocument> = {}): SavedDocument {
  return {
    id: 'youtube:aaaaaaaaaa1',
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId: 'aaaaaaaaaa1',
    sourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaa1',
    title: '影片標題',
    publisher: { id: 'UC-1', name: '測試頻道' },
    publishedAt: '2026-10-01T00:00:00.000Z',
    collectedAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-03T00:00:00.000Z',
    revision: 'a'.repeat(64),
    status: 'published',
    contentExtent: 'full',
    details: { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    bodyMarkdown: '字幕正文',
    ...overrides,
  };
}

describe('documentMetadata and documentHash', () => {
  it('projects fixed metadata keys including details with null contentExtent and excludes body, updatedAt and source-type keys', () => {
    const withDetails = documentMetadata(baseDocument());
    expect(Object.keys(withDetails)).toEqual([
      'id', 'type', 'sourceType', 'sourceId', 'sourceUrl', 'title', 'publisher', 'publishedAt', 'collectedAt', 'status', 'contentExtent', 'details',
    ]);
    expect(withDetails.contentExtent).toBeNull();
    expect(withDetails.details).toEqual({ languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' });
    expect(withDetails).not.toHaveProperty('youtube');
    expect(withDetails).not.toHaveProperty('bodyMarkdown');
    expect(withDetails).not.toHaveProperty('updatedAt');
    expect(withDetails).not.toHaveProperty('revision');

    const withoutDetails = documentMetadata(baseDocument({ sourceType: 'note', type: 'Note', details: null }));
    expect(withoutDetails.details).toBeNull();
    expect(Object.keys(withoutDetails)).toEqual(Object.keys(withDetails));
  });

  it('produces identical hashes regardless of input key order or contentExtent and changes whenever details change', () => {
    const first = baseDocument();
    const reordered: SavedDocument = {
      bodyMarkdown: first.bodyMarkdown,
      details: first.details,
      contentExtent: 'summary',
      status: first.status,
      updatedAt: '2026-10-09T00:00:00.000Z',
      revision: 'b'.repeat(64),
      collectedAt: first.collectedAt,
      publishedAt: first.publishedAt,
      publisher: { name: '測試頻道', id: 'UC-1' },
      title: first.title,
      sourceUrl: first.sourceUrl,
      sourceId: first.sourceId,
      sourceType: first.sourceType,
      type: first.type,
      id: first.id,
    };

    expect(documentHash(reordered)).toBe(documentHash(first));
    expect(documentHash(baseDocument({ details: { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'automatic' } })))
      .not.toBe(documentHash(first));
    expect(documentHash(baseDocument({ details: { languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual' } })))
      .not.toBe(documentHash(first));
    expect(documentHash(baseDocument({ details: null }))).not.toBe(documentHash(first));
  });
});
