import type {
  DocumentFilter, DocumentKey, DocumentMetadata, DocumentPublisher, DocumentSourceType, DocumentStatus, DocumentStatusCounts,
  SavedDocument, TrashedDocument, TrashedDocumentMetadata,
} from './document-types.js';
import type { TrashRetentionDays } from './trash-retention.js';
import type { SourceDeclarations } from '../sources/source-registry.js';
import type { CapturedDocument } from '../sources/source-contract.js';

/** Filter value that selects documents saved without a publisher ID. */
export const NO_PUBLISHER_ID = 'none';

/** A document to save: a captured item, or a note, which has no address and no publisher. */
export interface NewDocument extends Omit<CapturedDocument, 'sourceUrl' | 'publisher'> {
  sourceUrl: string | null;
  publisher: DocumentPublisher | null;
}

/** The parts of a visible document one write changes; the parts left out stay. */
export interface DocumentWrite {
  title?: string;
  bodyMarkdown?: string;
  status?: DocumentStatus;
}

/** One page of the documents a filter matches. */
export interface DocumentListPage {
  documents: DocumentMetadata[];
  /** Documents matching the whole filter. */
  total: number;
  /** Documents matching every filter but the status, by status. */
  statusCounts: DocumentStatusCounts;
}

/**
 * The documents of one source type that share a publisher. `publisher` is null for the documents
 * without one, such as notes; its name is the one the newest of these documents carries.
 */
export interface PublisherDocuments {
  sourceType: DocumentSourceType;
  publisher: DocumentPublisher | null;
  count: number;
  /** When the newest of these documents was collected. */
  latestCollectedAt: string;
}

/** The counts by publisher, and one publisher's documents, as subscription lists show them. */
export type PublisherCounts = Pick<DocumentVault, 'publishers' | 'publisherDocuments'>;

/** A document's ID and the `documentHash` of its content. */
export interface DocumentVersion {
  id: string;
  hash: string;
}

/**
 * The documents outside the trash. `read` and `getByKey` read the document's file. `page`,
 * `publishers`, `publisherDocuments` and `versions` are answered from a catalog the Vault keeps
 * without reading document files; the catalog follows every write made through the Vault, and
 * follows changes made outside the app when `rescan` runs. List order is newest collection first,
 * then by document ID in code-point order.
 */
export interface DocumentVault {
  readonly sources: SourceDeclarations;
  getByKey(key: DocumentKey): Promise<SavedDocument | null>;
  /** Saves a new document with `status`, `published` when omitted; an existing document is returned unchanged. */
  add(document: NewDocument, options?: { status?: DocumentStatus; collectedAt?: Date }): Promise<SavedDocument>;
  read(id: string): Promise<SavedDocument | null>;
  /** The documents matching `filter` from `offset` in list order, at most `limit` of them. */
  page(filter: DocumentFilter, range: { offset: number; limit: number }): Promise<DocumentListPage>;
  /** Every source type and publisher with documents, with their counts. */
  publishers(): Promise<PublisherDocuments[]>;
  /** The documents of `sourceType` whose publisher ID is `publisherId`, in list order. */
  publisherDocuments(sourceType: DocumentSourceType, publisherId: string): Promise<DocumentMetadata[]>;
  /** Every document's version, in list order. */
  versions(): Promise<DocumentVersion[]>;
  /**
   * Brings the catalog in line with the document files: reads the files whose modification time or
   * size changed and the new ones, and drops the ones that are gone.
   */
  rescan(): Promise<void>;
  /**
   * Writes a visible document's new title, body and status in one file write and stamps its change time.
   * Refuses with `document_changed` when the file's current revision differs from `options.expectedRevision`.
   * Top-level Markdown blocks the new body shares with the file keep their bytes in the file.
   */
  writeEdit(id: string, edit: DocumentWrite, options: { expectedRevision: string }): Promise<SavedDocument>;
  trash: DocumentTrash;
  now: () => Date;
}

/**
 * The trash of one Vault and the records of the items purged from it, keyed by document ID. A document
 * is outside the trash or in it, never both on purpose; when an interrupted move leaves both, the one
 * outside the trash is the document.
 */
export interface DocumentTrash {
  /** Moves a document into the trash stamped `deletedAt`; false when the Vault holds no such document. */
  put(id: string, deletedAt: string): Promise<boolean>;
  /** Moves a trashed document back with the status it had, stamping `updatedAt`; null when the trash does not hold it. */
  restore(id: string, updatedAt: string): Promise<SavedDocument | null>;
  /** Removes a trashed document and records it as purged at `purgedAt`; false when the trash does not hold it. */
  purge(id: string, purgedAt: string): Promise<boolean>;
  list(): Promise<TrashedDocumentMetadata[]>;
  read(id: string): Promise<TrashedDocument | null>;
  /** When the item was deleted: its time in the trash, else the time it was purged; null when it is neither. */
  deletedAt(id: string): Promise<string | null>;
  /** Drops the trashed copy and the purged record of one item; nothing happens when it has neither. */
  forget(id: string): Promise<void>;
  retentionDays(): Promise<TrashRetentionDays>;
  setRetentionDays(days: TrashRetentionDays): Promise<void>;
}
