import type { CONTENT_EXTENTS } from './document-metadata.js';

export type DocumentSourceType = string;

export interface DocumentKey {
  sourceType: DocumentSourceType;
  sourceId: string;
}

/** Who published a document; `id` is null for documents saved without a stable publisher ID. */
export interface DocumentPublisher {
  id: string | null;
  name: string;
}

/**
 * How much of the item a document body holds: `full` for the whole content, `summary` for only the
 * summary the source offers.
 */
export type ContentExtent = (typeof CONTENT_EXTENTS)[number];

export type DocumentStatus = 'draft' | 'published';

export interface DocumentStatusCounts {
  draft: number;
  published: number;
}

export interface DocumentMetadata {
  id: string;
  /** The frontmatter `type` its source type gives its documents. */
  type: string;
  sourceType: DocumentSourceType;
  sourceId: string;
  /** The item's address; null for a note, which has none. */
  sourceUrl: string | null;
  title: string;
  /** Null for a note, which has no publisher. */
  publisher: DocumentPublisher | null;
  publishedAt: string | null;
  collectedAt: string;
  status: DocumentStatus;
  /** How much of the item the body holds on a full document read; null in document lists, trash and search hits. */
  contentExtent: ContentExtent | null;
  /** Source-specific details parsed by the source plugin; null when the document carries none. */
  details: object | null;
}

/** A readable document with full body and change time, shared by saved and trashed documents. */
export interface DocumentRecord extends DocumentMetadata {
  /** When the app last changed the document, else when it was collected. */
  updatedAt: string;
  contentExtent: ContentExtent;
  bodyMarkdown: string;
}

/** A readable document outside the trash. */
export interface SavedDocument extends DocumentRecord {
  /** SHA-256 hex digest of the document file's full UTF-8 text; edits and status changes carry it to detect changes made meanwhile. */
  revision: string;
}

/**
 * An edit of a document's title, body and status, written together or not at all; `revision` is the
 * `revision` of the document the edit started from.
 */
export interface DocumentContentEdit {
  title?: string;
  bodyMarkdown?: string;
  status?: DocumentStatus;
  revision: string;
}

/** A note to create; it is saved with `status`. */
export interface NewNote {
  title: string;
  bodyMarkdown: string;
  status: DocumentStatus;
}

export interface DocumentSummary extends DocumentMetadata {
  /** Plain-text opening of the body, not a generated summary. */
  excerpt: string;
}

export interface DocumentFilter {
  sourceType?: DocumentSourceType;
  /** A publisher ID, or `none` for documents without one. */
  publisherId?: string;
  status?: DocumentStatus;
}

export interface DocumentPage {
  documents: DocumentSummary[];
  /** Documents matching the whole filter. */
  total: number;
  /** Documents matching every filter but the status, by status. */
  statusCounts: DocumentStatusCounts;
  offset: number;
  limit: number;
  nextOffset: number | null;
}

export interface DocumentSourcePublisher {
  id: string | null;
  name: string;
  count: number;
  /**
   * Whether the publisher is in the source's subscription list. False covers both a removed
   * subscription whose documents stay and a publisher only collected item by item; null when the
   * documents carry no publisher ID to match.
   */
  subscribed: boolean | null;
  /** The publisher's subscription was removed and not added again; its documents stay. */
  removed: boolean;
}

export interface DocumentSourceGroup {
  sourceType: DocumentSourceType;
  label: string;
  count: number;
  publishers: DocumentSourcePublisher[];
}

export interface DocumentSources {
  total: number;
  groups: DocumentSourceGroup[];
}

export interface DeletedDocumentSummary {
  id: string;
  sourceType: DocumentSourceType;
  sourceId: string;
  title: string;
  deletedAt: string;
}

/**
 * Result of moving a document to the trash. `indexed: true` means search already excludes the
 * document and its index entry is removed in the background; `indexed: false` means no search
 * service runs, carrying `indexMessage`, and the next search start leaves the document out.
 */
export type DocumentDeletion =
  | { deleted: DeletedDocumentSummary; indexed: true }
  | { deleted: DeletedDocumentSummary; indexed: false; indexMessage: string };

/** A document in the trash; `deletedAt` is when it was deleted. */
export interface TrashedDocumentMetadata extends DocumentMetadata {
  deletedAt: string;
}

export interface TrashedDocument extends DocumentRecord {
  deletedAt: string;
}

export interface DocumentPurge {
  purged: { id: string; sourceType: DocumentSourceType; sourceId: string; title: string; purgedAt: string };
}

/** A purged item: the trash no longer holds it, and collection without an explicit request passes over it. */
export interface PurgedRecord extends DocumentKey {
  purgedAt: string;
}
