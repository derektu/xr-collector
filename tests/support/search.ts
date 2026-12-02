import { bundledResources, checkoutRoot } from '../../src/app/runtime/bundled-resources.js';
import { SqliteSearchBackend } from '../../src/domain/search/sqlite-search-backend.js';

/** The checkout's search lexicon, as the development App finds it. */
export const bundledLexicon = bundledResources({ packaged: false, checkout: checkoutRoot() }, { env: {} }).searchLexicon;

/** The App's search backend on the database file at `databasePath`, with the checkout's lexicon; the caller closes it. */
export function openSearchBackend(databasePath: string): Promise<SqliteSearchBackend> {
  return SqliteSearchBackend.open({ databasePath, lexiconPath: bundledLexicon });
}
