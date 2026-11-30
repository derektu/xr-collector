import type { DocumentTrash, DocumentVault } from '../../src/shared/documents/document-vault.js';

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
): Pick<DocumentVault, 'writeStatus' | 'writeContent' | 'trash' | 'now'> {
  return { writeStatus: unusedVaultWrite, writeContent: unusedVaultWrite, trash: EMPTY_TRASH, now };
}
