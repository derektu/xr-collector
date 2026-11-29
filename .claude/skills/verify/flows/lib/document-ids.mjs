// The documents a run holds, read from each source of `instance.state()` on its own: the API list,
// the Vault files and the search index. A flow compares the three to prove a write reached the data,
// not only the API that the ticket may have changed.

/** Meilisearch keys are the document IDs in base64url. */
const fromIndexKey = (key) => Buffer.from(key, 'base64url').toString('utf8');

/** The sorted document IDs of the API list. */
export const apiIds = (state) => (state.api.documents?.documents ?? []).map((document) => document.id).sort();

const idsUnder = (state, folder) => (state.vault.documents ?? []).filter((document) => document.path.startsWith(folder))
  .map((document) => document.frontmatter?.collector?.id).filter(Boolean).sort();

/** The sorted document IDs of the Vault's Markdown files outside the trash. */
export const vaultIds = (state) => idsUnder(state, 'documents/');

/** The sorted document IDs of the files in the Vault's trash. */
export const trashedIds = (state) => idsUnder(state, '.trash/');

/** The sorted document IDs of the search index; null when the index cannot be read. */
export const indexIds = (state) => {
  const index = state.index.indexes?.find((entry) => entry.uid === 'documents');
  return index ? index.keys.map(fromIndexKey).sort() : null;
};

/** The `sourceType:sourceId` of every purged record in the Vault; an empty list when the file is missing. */
export const purgedIds = (state) => (state.vault.files?.['settings/purged-documents.json']?.purged ?? [])
  .map((entry) => `${entry.sourceType}:${entry.sourceId}`).sort();

/** Whether two sorted ID lists are the same; a null list (unreadable) never is. */
export const sameIds = (actual, expected) => actual !== null && JSON.stringify(actual) === JSON.stringify(expected);
