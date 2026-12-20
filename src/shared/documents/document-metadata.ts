import { isRecord } from '../lib/records.js';
import { parseDocumentStatus } from './document-status.js';
import type { ContentExtent, DocumentMetadata, DocumentPublisher } from './document-types.js';

function parsePublisher(value: unknown): DocumentPublisher | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new Error('Invalid document metadata: publisher must be an object or null');
  if ((value.id !== null && typeof value.id !== 'string') || typeof value.name !== 'string') {
    throw new Error('Invalid document metadata: invalid publisher fields');
  }
  return { id: value.id, name: value.name };
}

function parseContentExtent(value: unknown): ContentExtent | undefined {
  if (value === undefined) return undefined;
  if (value === 'full' || value === 'summary') return value;
  throw new Error('Invalid document metadata: invalid contentExtent');
}

/** Parses and validates a JSON-serialized `DocumentMetadata` record read from SQLite. */
export function parseDocumentMetadata(json: string): DocumentMetadata {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new Error('Invalid document metadata JSON', { cause: error });
  }
  if (!isRecord(raw)) throw new Error('Invalid document metadata: expected an object');
  const { id, type, sourceType, sourceId, sourceUrl, title, publisher, publishedAt, collectedAt, status, contentExtent, details } = raw;
  if (typeof id !== 'string' || id.length === 0) throw new Error('Invalid document metadata: missing id');
  if (typeof type !== 'string' || type.length === 0) throw new Error('Invalid document metadata: missing type');
  if (typeof sourceType !== 'string' || sourceType.length === 0) throw new Error('Invalid document metadata: missing sourceType');
  if (typeof sourceId !== 'string' || sourceId.length === 0) throw new Error('Invalid document metadata: missing sourceId');
  if (sourceUrl !== null && typeof sourceUrl !== 'string') throw new Error('Invalid document metadata: invalid sourceUrl');
  if (typeof title !== 'string') throw new Error('Invalid document metadata: missing title');
  const parsedPublisher = parsePublisher(publisher);
  if (publishedAt !== null && typeof publishedAt !== 'string') throw new Error('Invalid document metadata: invalid publishedAt');
  if (typeof collectedAt !== 'string' || collectedAt.length === 0) throw new Error('Invalid document metadata: missing collectedAt');
  const parsedStatus = parseDocumentStatus(status);
  if (parsedStatus === null) throw new Error('Invalid document metadata: invalid status');
  const parsedContentExtent = parseContentExtent(contentExtent);
  if (details !== null && !isRecord(details)) throw new Error('Invalid document metadata: invalid details');
  return {
    id,
    type,
    sourceType,
    sourceId,
    sourceUrl,
    title,
    publisher: parsedPublisher,
    publishedAt,
    collectedAt,
    status: parsedStatus,
    ...(parsedContentExtent !== undefined ? { contentExtent: parsedContentExtent } : {}),
    details,
  };
}
