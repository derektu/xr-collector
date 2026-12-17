import type { DocumentStatus } from './document-types.js';

const STATUSES: { readonly [K in DocumentStatus]: K } = { draft: 'draft', published: 'published' };

/** Every valid document status. */
export const DOCUMENT_STATUSES: readonly DocumentStatus[] = Object.values(STATUSES);

function isDocumentStatus(value: unknown): value is DocumentStatus {
  return typeof value === 'string' && Object.hasOwn(STATUSES, value);
}

/** The status a value names; null when it names none. */
export function parseDocumentStatus(value: unknown): DocumentStatus | null {
  return isDocumentStatus(value) ? value : null;
}

export function storedDocumentStatus(value: unknown): DocumentStatus {
  return parseDocumentStatus(value) ?? 'published';
}
