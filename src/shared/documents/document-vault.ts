import type {
  DocumentKey, DocumentMetadata, DocumentStatus, SavedDocument, TrashedDocument, TrashedDocumentMetadata,
} from './document-types.js';
import type { TrashRetentionDays } from './trash-retention.js';
import type { SourceDeclarations } from '../sources/source-registry.js';
import type { CapturedDocument } from '../sources/source-contract.js';

/** Filter value that selects documents saved without a publisher ID. */
export const NO_PUBLISHER_ID = 'none';

/** `read`, `list` and `getByKey` see the documents outside the trash only. */
export interface DocumentVault {
  readonly sources: SourceDeclarations;
  getByKey(key: DocumentKey): Promise<SavedDocument | null>;
  /** Saves a new document with `status`, `published` when omitted; an existing document is returned unchanged. */
  add(document: CapturedDocument, options?: { status?: DocumentStatus; collectedAt?: Date }): Promise<SavedDocument>;
  list(): Promise<DocumentMetadata[]>;
  read(id: string): Promise<SavedDocument | null>;
  /** Sets a visible document's status and stamps its change time. */
  writeStatus(id: string, status: DocumentStatus): Promise<SavedDocument>;
  /**
   * Replaces a visible document's title and body and stamps its change time. Top-level Markdown blocks
   * the new body shares with the file keep their bytes in the file.
   */
  writeContent(id: string, content: { title?: string; bodyMarkdown?: string }): Promise<SavedDocument>;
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
