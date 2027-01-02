import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { documentId } from '../../../shared/documents/document-id.js';
import { isContentExtent } from '../../../shared/documents/document-metadata.js';
import { storedDocumentStatus } from '../../../shared/documents/document-status.js';
import type {
  ContentExtent, DocumentKey, DocumentMetadata, DocumentRecord, DocumentStatus, SavedDocument, TrashedDocument,
} from '../../../shared/documents/document-types.js';
import type { NewDocument } from '../../../shared/documents/document-vault.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { errorCode } from '../../../shared/lib/errors.js';
import { isRecord } from '../../../shared/lib/records.js';
import type { SourceDefinition } from '../../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type { CatalogEntry, FileStamp } from './document-catalog.js';
import {
  RESERVED_COLLECTOR_KEYS, editDocumentText, stringifyFrontmatter, type DocumentEdit,
} from './document-edit.js';
import { documentKeyFromPath } from './document-paths.js';
import { splitFrontmatter } from './frontmatter.js';

export const READ_CONCURRENCY = 16;

interface ListedFile {
  relative: string;
  key: DocumentKey;
}

interface ParsedFrontmatter {
  type: string;
  title: string;
  resource: string | null;
  tags: string[];
  status: DocumentStatus;
  collector: {
    id: string;
    source: string;
    sourceId: string;
    publisher: string | null;
    publisherId: string | null;
    publishedAt: string | null;
    collectedAt: string;
    updatedAt: string | null;
    deletedAt: string | null;
    contentExtent: ContentExtent;
    raw: Record<string, unknown>;
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseFrontmatter(sources: SourceRegistry, content: string): { metadata: ParsedFrontmatter; body: string } {
  const parts = splitFrontmatter(content);
  if (!parts || !parts.frontmatter) throw new Error('Invalid document frontmatter');
  const parsed: unknown = parse(parts.frontmatter);
  if (!isRecord(parsed) || !isRecord(parsed.collector)) throw new Error('Invalid document frontmatter');
  const collector = parsed.collector;
  const source = typeof collector.source === 'string' && collector.source.length > 0 ? collector.source : null;
  const definition = source ? sources.definition(source) : undefined;
  if (!definition || parsed.type !== definition.item.documentType) {
    throw new Error('Unsupported document format');
  }
  if (
    typeof parsed.title !== 'string'
    || typeof collector.id !== 'string' || collector.id.length === 0
    || typeof collector.source_id !== 'string' || collector.source_id.length === 0
    || typeof collector.collected_at !== 'string' || collector.collected_at.length === 0
  ) {
    throw new Error('Invalid document frontmatter');
  }
  return {
    metadata: {
      type: parsed.type,
      title: parsed.title,
      resource: optionalString(parsed.resource),
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      status: storedDocumentStatus(parsed.status),
      collector: {
        id: collector.id,
        source: definition.id,
        sourceId: collector.source_id,
        publisher: optionalString(collector.publisher),
        publisherId: optionalString(collector.publisher_id),
        publishedAt: optionalString(collector.published_at),
        collectedAt: collector.collected_at,
        updatedAt: optionalString(collector.updated_at),
        deletedAt: optionalString(collector.deleted_at),
        contentExtent: isContentExtent(collector.content_extent) ? collector.content_extent : 'full',
        raw: collector,
      },
    },
    body: parts.body,
  };
}

export function documentRevision(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function toDocumentRecord(sources: SourceRegistry, metadata: ParsedFrontmatter, bodyMarkdown: string): DocumentRecord {
  const sourceType = metadata.collector.source;
  const details = sources.require(sourceType).frontmatter.read(metadata.collector.raw);
  return {
    id: metadata.collector.id,
    type: metadata.type,
    sourceType,
    sourceId: metadata.collector.sourceId,
    sourceUrl: metadata.resource,
    title: metadata.title,
    publisher: metadata.collector.publisher === null ? null : {
      id: metadata.collector.publisherId,
      name: metadata.collector.publisher,
    },
    publishedAt: metadata.collector.publishedAt,
    collectedAt: metadata.collector.collectedAt,
    updatedAt: metadata.collector.updatedAt ?? metadata.collector.collectedAt,
    status: metadata.status,
    contentExtent: metadata.collector.contentExtent,
    details,
    bodyMarkdown,
  };
}

function toSavedDocument(sources: SourceRegistry, metadata: ParsedFrontmatter, bodyMarkdown: string, content: string): SavedDocument {
  return {
    ...toDocumentRecord(sources, metadata, bodyMarkdown),
    revision: documentRevision(content),
  };
}

export class DocumentFileError extends CollectorError {
  constructor(readonly file: string, options?: ErrorOptions) {
    super('vault_invalid', `知識庫文件無法讀取，請修正或移除這個檔案後再試：${file}`, options);
    this.name = 'DocumentFileError';
  }
}

export function serializeDocument(
  definition: SourceDefinition,
  capture: NewDocument,
  id: string,
  options: { status?: DocumentStatus; collectedAt: string },
): string {
  const detailsFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(definition.frontmatter.write(capture.details))) {
    if (!RESERVED_COLLECTOR_KEYS.has(key)) detailsFields[key] = value;
  }
  const collector: Record<string, unknown> = {
    id,
    source: capture.sourceType,
    source_id: capture.key,
    ...(capture.publisher === null ? {} : { publisher: capture.publisher.name }),
    collected_at: options.collectedAt,
    content_extent: capture.contentExtent,
    ...detailsFields,
    source_tags: [],
  };
  if (capture.publisher?.id) collector.publisher_id = capture.publisher.id;
  if (capture.publishedAt) collector.published_at = capture.publishedAt;
  const metadata: Record<string, unknown> = {
    type: definition.item.documentType,
    title: capture.title,
    ...(capture.sourceUrl === null ? {} : { resource: capture.sourceUrl }),
    tags: [],
    status: options.status ?? 'published',
    collector,
  };
  const body = capture.bodyMarkdown.trim();
  return `---\n${stringifyFrontmatter(metadata)}\n---\n\n${body}\n`;
}

export function parseDocument(sources: SourceRegistry, content: string): SavedDocument {
  const { metadata, body } = parseFrontmatter(sources, content);
  return toSavedDocument(sources, metadata, body.trim(), content);
}

export function parseCatalogEntry(sources: SourceRegistry, content: string, stamp: FileStamp): CatalogEntry {
  const { metadata, body } = parseFrontmatter(sources, content);
  return { document: toDocumentRecord(sources, metadata, body.trim()), tags: metadata.tags, stamp };
}

export function parseTrashedDocument(sources: SourceRegistry, content: string): TrashedDocument {
  const { metadata, body } = parseFrontmatter(sources, content);
  const deletedAt = metadata.collector.deletedAt;
  if (deletedAt === null) throw new Error('A trashed document has no deletion time');
  return { ...toDocumentRecord(sources, metadata, body.trim()), deletedAt };
}

function metadataOf<T extends DocumentMetadata & { bodyMarkdown: string; updatedAt: string; revision?: string }>(
  document: T,
): Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt' | 'revision'> & { contentExtent: null } {
  const { bodyMarkdown: _body, contentExtent: _extent, updatedAt: _updated, revision: _revision, ...rest } = document;
  // External: V8 keeps a whole file's text alive while a substring sliced from it lives: https://crbug.com/v8/2869
  return structuredClone({ ...rest, contentExtent: null });
}

export async function listFolder(
  root: string, sources: SourceRegistry, top: string, keyOf: (relative: string) => DocumentKey | null,
): Promise<ListedFile[]> {
  const listed: ListedFile[] = [];
  for (const definition of sources.definitions) {
    const folder = `${top}/${definition.id}`;
    let files: string[];
    try {
      files = await readdir(path.join(root, ...folder.split('/')));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      throw error;
    }
    for (const file of files) {
      const relative = `${folder}/${file}`;
      const key = keyOf(relative);
      if (key !== null) listed.push({ relative, key });
    }
  }
  return listed;
}

export async function readFolder<T extends DocumentMetadata & { bodyMarkdown: string; updatedAt: string; revision?: string }>(
  root: string, sources: SourceRegistry, top: string, keyOf: (relative: string) => DocumentKey | null, parseContent: (content: string) => T,
): Promise<Array<Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt' | 'revision'> & { contentExtent: null }>> {
  const listed = await listFolder(root, sources, top, keyOf);
  const documents: Array<Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt' | 'revision'> & { contentExtent: null }> = [];
  for (let start = 0; start < listed.length; start += READ_CONCURRENCY) {
    const batch = await Promise.all(listed.slice(start, start + READ_CONCURRENCY).map(async ({ relative, key }) => {
      let document: T | null;
      try {
        document = await readOptional(path.join(root, ...relative.split('/')), parseContent);
      } catch (error) {
        throw new DocumentFileError(relative, { cause: error });
      }
      if (document && document.id !== documentId(key)) throw new DocumentFileError(relative);
      return document;
    }));
    for (const document of batch) if (document) documents.push(metadataOf(document));
  }
  return documents;
}

export async function readEveryDocument(root: string, sources: SourceRegistry): Promise<DocumentMetadata[]> {
  const documents = await readFolder(root, sources, 'documents', (relative) => documentKeyFromPath(sources, relative),
    (content) => parseDocument(sources, content));
  return documents.sort((left, right) => right.collectedAt.localeCompare(left.collectedAt) || left.id.localeCompare(right.id));
}

export async function editedFile(root: string, relative: string, edit: DocumentEdit): Promise<string | null> {
  const content = await readOptional(path.join(root, ...relative.split('/')), (text) => text);
  return content === null ? null : editDocumentText(content, edit);
}

export async function readOptional<T>(
  filePath: string, parseContent: (content: string) => T, readText: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
): Promise<T | null> {
  try {
    return parseContent(await readText(filePath));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}
