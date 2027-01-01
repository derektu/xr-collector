import type { TranscriptSearch } from '../../src/shared/api/search-types.js';
import { bundledResources, checkoutRoot } from '../../src/app/runtime/bundled-resources.js';
import { SqliteSearchBackend } from '../../src/domain/search/sqlite-search-backend.js';
import type { SearchSource } from '../../src/domain/search/managed-transcript-search.js';
import type { SavedDocument } from '../../src/shared/documents/document-types.js';
import { documentHash } from '../../src/shared/documents/document-hash.js';

/** A no-op search indexer and remover for tests that do not exercise search. */
export const NOOP_SEARCH: Pick<TranscriptSearch, 'index' | 'remove'> = {
  index: async () => undefined,
  remove: async () => undefined,
};

/** The checkout's search lexicon, as the development App finds it. */
export const bundledLexicon = bundledResources({ packaged: false, checkout: checkoutRoot() }, { env: {} }).searchLexicon;

/** The App's search backend on the database file at `databasePath`, with the checkout's lexicon; the caller closes it. */
export function openSearchBackend(databasePath: string): Promise<SqliteSearchBackend> {
  return SqliteSearchBackend.open({ databasePath, lexiconPath: bundledLexicon });
}

/** A search source over the documents `held` returns at each call, in that order. */
export function documentSource(held: () => readonly SavedDocument[]): SearchSource {
  return {
    versions: async () => held().map((document) => ({ id: document.id, hash: documentHash(document) })),
    read: async (id) => held().find((document) => document.id === id) ?? null,
  };
}
