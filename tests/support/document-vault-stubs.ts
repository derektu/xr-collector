import type { VaultEventRecorder } from '../../src/shared/activity/activity-types.js';
import type { TranscriptSearch } from '../../src/shared/api/search-types.js';
import type {
  DocumentListPage, DocumentTrash, DocumentVault, DocumentVersion, PublisherDocuments,
} from '../../src/shared/documents/document-vault.js';
import type { DocumentFilter, DocumentMetadata, SavedDocument } from '../../src/shared/documents/document-types.js';
import { DocumentCatalog } from '../../src/domain/vault/documents/document-catalog.js';
import { DocumentService } from '../../src/domain/vault/documents/document-service.js';
import { MarkdownVault, type MarkdownVaultOptions } from '../../src/domain/vault/documents/markdown-vault.js';
import type { VaultFiles } from '../../src/shared/vault/vault-files.js';
import { recordingLog } from './log.js';
import { NOOP_SEARCH } from './search.js';

export async function unusedVaultWrite(): Promise<never> {
  throw new Error('this test does not change documents');
}

/** A trash that holds nothing and refuses every change. */
export const EMPTY_TRASH: DocumentTrash = {
  put: unusedVaultWrite,
  restore: unusedVaultWrite,
  purge: unusedVaultWrite,
  list: async () => [],
  read: async () => null,
  deletedAt: async () => null,
  forget: unusedVaultWrite,
  retentionDays: async () => 30,
  setRetentionDays: unusedVaultWrite,
};

export function withoutDocumentChanges(
  now: () => Date = () => new Date(),
): Pick<DocumentVault, 'writeEdit' | 'trash' | 'now'> {
  return { writeEdit: unusedVaultWrite, trash: EMPTY_TRASH, now };
}

type ListingMethod = 'page' | 'publishers' | 'publisherDocuments' | 'versions' | 'rescan';

/**
 * The catalog queries of a `DocumentVault` over the documents a subclass holds in memory, each answered
 * by an in-memory `DocumentCatalog` filled with those documents.
 */
export abstract class MemoryListing implements Pick<DocumentVault, ListingMethod> {
  protected abstract held(): Iterable<SavedDocument>;

  async page(filter: DocumentFilter, range: { offset: number; limit: number }): Promise<DocumentListPage> {
    return this.query((catalog) => catalog.page(filter, range));
  }

  async publishers(): Promise<PublisherDocuments[]> {
    return this.query((catalog) => catalog.publishers());
  }

  async publisherDocuments(sourceType: string, publisherId: string): Promise<DocumentMetadata[]> {
    return this.query((catalog) => catalog.publisherDocuments(sourceType, publisherId));
  }

  async versions(): Promise<DocumentVersion[]> {
    return this.query((catalog) => catalog.versions());
  }

  async rescan(): Promise<void> {}

  private query<T>(read: (catalog: DocumentCatalog) => T): T {
    const catalog = DocumentCatalog.open(':memory:');
    try {
      catalog.apply({ put: [...this.held()].map((document) => ({ document, tags: [], stamp: { mtimeMs: 0, size: 0 } })) });
      return read(catalog);
    } finally {
      catalog.close();
    }
  }
}

/** A Markdown Vault on `files` whose catalog lives in memory. */
export function memoryCatalogVault(files: VaultFiles, options: Omit<MarkdownVaultOptions, 'catalog'> = {}): MarkdownVault {
  return new MarkdownVault(files, { ...options, catalog: DocumentCatalog.open(':memory:') });
}

/** The catalog queries of a Vault without documents. */
export const EMPTY_LISTING: Pick<DocumentVault, ListingMethod> = {
  page: async () => ({ documents: [], total: 0, statusCounts: { draft: 0, published: 0 } }),
  publishers: async () => [],
  publisherDocuments: async () => [],
  versions: async () => [],
  rescan: async () => undefined,
};

/** Every document outside the trash, in list order, as the documents page lists them. */
export async function everyDocument(from: Pick<DocumentVault, 'page'> | { listDocuments: DocumentVault['page'] }): Promise<DocumentMetadata[]> {
  const range = { offset: 0, limit: Number.MAX_SAFE_INTEGER };
  return ('page' in from ? await from.page({}, range) : await from.listDocuments({}, range)).documents;
}

/** Builds a `DocumentService` with recording log and no-op search, event and change callbacks by default. */
export function testDocumentService(
  vault: DocumentVault,
  options: {
    search?: Pick<TranscriptSearch, 'index' | 'remove'>;
    recordEvent?: VaultEventRecorder;
  } = {},
): DocumentService {
  return new DocumentService(vault, options.search ?? NOOP_SEARCH, {
    log: recordingLog(),
    recordEvent: options.recordEvent ?? (() => undefined),
    noteChange: () => undefined,
  });
}
