import { createHash } from 'node:crypto';
import type { DocumentMetadata, SavedDocument } from './document-types.js';

/** The metadata a document shows in lists and search results, its fields in a fixed order. */
export function documentMetadata(document: SavedDocument): DocumentMetadata {
  const details = (document as unknown as Record<string, unknown>)[document.sourceType];
  return {
    id: document.id,
    type: document.type,
    sourceType: document.sourceType,
    sourceId: document.sourceId,
    sourceUrl: document.sourceUrl,
    title: document.title,
    publisher: document.publisher ? { id: document.publisher.id ?? null, name: document.publisher.name } : null,
    publishedAt: document.publishedAt,
    collectedAt: document.collectedAt,
    status: document.status,
    ...(details ? { [document.sourceType]: details } : {}),
  };
}

/**
 * The hash of a document's metadata and body: equal hashes mean equal content in lists and search.
 * The Vault's catalog records it per document and the search index stores the hash of what it holds.
 */
export function documentHash(document: SavedDocument): string {
  return createHash('sha256').update(JSON.stringify([documentMetadata(document), document.bodyMarkdown])).digest('hex');
}
