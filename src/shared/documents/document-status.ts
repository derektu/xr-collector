import { isOneOf } from '../lib/guards.js';
import type { DocumentStatus, DocumentStatusCounts } from './document-types.js';

/** Every valid document status. */
export const DOCUMENT_STATUSES = ['published', 'draft'] as const;

/** Display label for each document status. */
export const DOCUMENT_STATUS_LABELS: Readonly<Record<DocumentStatus, string>> = {
  published: '正式',
  draft: '草稿',
};

const ZERO_STATUS_COUNTS: Readonly<DocumentStatusCounts> = { draft: 0, published: 0 };

/** Fresh zeroed counts for every document status. */
export function emptyDocumentStatusCounts(): DocumentStatusCounts {
  return { ...ZERO_STATUS_COUNTS };
}

/** Total documents across every status in `counts`. */
export function totalDocumentStatusCounts(counts: DocumentStatusCounts): number {
  let total = 0;
  for (const status of DOCUMENT_STATUSES) total += counts[status];
  return total;
}

/** The status a value names; null when it names none. */
export function parseDocumentStatus(value: unknown): DocumentStatus | null {
  return isOneOf(value, DOCUMENT_STATUSES) ? value : null;
}

export function storedDocumentStatus(value: unknown): DocumentStatus {
  return parseDocumentStatus(value) ?? 'published';
}
