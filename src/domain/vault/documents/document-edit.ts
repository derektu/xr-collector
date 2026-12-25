import { parseDocument, stringify } from 'yaml';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { isRecord } from '../../../shared/lib/records.js';
import { splitFrontmatter } from './frontmatter.js';
import { keepUneditedBlocks } from './markdown-blocks.js';

export interface DocumentEdit {
  title?: string;
  bodyMarkdown?: string;
  status?: DocumentStatus;
  updatedAt?: string;
  deletedAt?: string | null;
}

const ROOT_KEY_ORDER = ['type', 'title', 'resource', 'tags', 'status', 'collector'] as const;
const COLLECTOR_HEAD_KEYS = [
  'id', 'source', 'source_id', 'publisher', 'collected_at', 'updated_at', 'deleted_at', 'content_extent',
] as const;
const COLLECTOR_TAIL_KEYS = ['source_tags', 'publisher_id', 'published_at'] as const;

export const RESERVED_COLLECTOR_KEYS: ReadonlySet<string> = new Set([
  ...COLLECTOR_HEAD_KEYS,
  ...COLLECTOR_TAIL_KEYS,
]);

export function stringifyFrontmatter(metadata: Record<string, unknown>): string {
  const root = new Map<unknown, unknown>(Object.entries(metadata));
  const collector = root.get('collector');
  if (isRecord(collector)) root.set('collector', new Map<unknown, unknown>(Object.entries(collector)));
  return stringifyOrderedMap(root);
}

export function editDocumentText(text: string, edit: DocumentEdit): string | null {
  const parts = splitFrontmatter(text);
  if (!parts) return null;
  const editedBody = edit.bodyMarkdown === undefined ? parts.body : keepUneditedBlocks(parts.body, edit.bodyMarkdown);
  return `---\n${editFrontmatter(parts.frontmatter, edit)}${parts.closingFence}${editedBody}`;
}

export function editFrontmatter(frontmatter: string, edit: DocumentEdit): string {
  const document = parseDocument(frontmatter);
  if (document.errors.length > 0) throw new Error('Invalid document frontmatter', { cause: document.errors[0] });
  const parsed: unknown = document.toJS({ mapAsMap: true });
  if (!(parsed instanceof Map)) throw new Error('Frontmatter root must be a mapping');

  const next = new Map<unknown, unknown>(parsed);
  if (edit.title !== undefined) next.set('title', edit.title);
  if (edit.status !== undefined) next.set('status', edit.status);
  const existingCollector = next.get('collector');
  const updatingCollector = edit.updatedAt !== undefined || (edit.deletedAt !== undefined && edit.deletedAt !== null);
  if (updatingCollector || (edit.deletedAt === null && existingCollector instanceof Map)) {
    const collector = existingCollector instanceof Map
      ? new Map<unknown, unknown>(existingCollector)
      : new Map<unknown, unknown>();
    if (edit.updatedAt !== undefined) collector.set('updated_at', edit.updatedAt);
    if (edit.deletedAt === null) collector.delete('deleted_at');
    else if (edit.deletedAt !== undefined) collector.set('deleted_at', edit.deletedAt);
    next.set('collector', collector);
  }
  return stringifyOrderedMap(next);
}

function stringifyOrderedMap(root: Map<unknown, unknown>): string {
  const ordered = orderMap(root, ROOT_KEY_ORDER);
  const collector = ordered.get('collector');
  if (collector instanceof Map) {
    ordered.set('collector', orderMap(collector, COLLECTOR_HEAD_KEYS, COLLECTOR_TAIL_KEYS));
  }
  return stringify(ordered, { lineWidth: 0 }).trimEnd();
}

function orderMap(
  map: ReadonlyMap<unknown, unknown>,
  head: readonly string[],
  tail: readonly string[] = [],
): Map<unknown, unknown> {
  const fixed = new Set<unknown>([...head, ...tail]);
  const ordered = new Map<unknown, unknown>();
  for (const key of head) {
    if (map.has(key)) ordered.set(key, map.get(key));
  }
  for (const [key, value] of map.entries()) {
    if (!fixed.has(key)) ordered.set(key, value);
  }
  for (const key of tail) {
    if (map.has(key)) ordered.set(key, map.get(key));
  }
  return ordered;
}
