import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import type {
  DocumentListPage, DocumentTrash, DocumentVault, DocumentVersion, DocumentWrite, NewDocument, PublisherDocuments,
} from '../../../shared/documents/document-vault.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type {
  ContentExtent, DocumentFilter, DocumentKey, DocumentMetadata, DocumentStatus, SavedDocument, TrashedDocument, TrashedDocumentMetadata,
} from '../../../shared/documents/document-types.js';
import type { TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import { storedDocumentStatus } from '../../../shared/documents/document-status.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';
import { documentId } from '../../../shared/documents/document-id.js';
import { PurgedLedger } from './purged-documents.js';
import {
  TRASH_FOLDER, documentIdFromPath, documentKeyFromId, documentKeyFromPath, documentKeyFromTrashPath, documentPath, trashPath,
} from './document-paths.js';
import { editDocumentText, type DocumentEdit } from './document-edit.js';
import { TrashSettings } from './trash-settings.js';
import { errorCode } from '../errno.js';
import { DocumentCatalog, type CatalogChange, type CatalogEntry, type FileStamp } from './document-catalog.js';

interface StoredMetadata {
  type: string;
  title: string;
  resource?: string;
  tags: string[];
  status?: DocumentStatus;
  collector: {
    id: string;
    source: string;
    source_id: string;
    publisher?: string;
    publisher_id?: string;
    published_at?: string;
    collected_at: string;
    updated_at?: string;
    content_extent: ContentExtent;
    source_tags: [];
    [field: string]: unknown;
  };
}

interface ListedFile {
  relative: string;
  key: DocumentKey;
}

const DOCUMENT_FILE = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;

function parseFrontmatter(sources: SourceRegistry, content: string): { metadata: StoredMetadata; body: string } {
  const match = content.match(DOCUMENT_FILE);
  if (!match?.[1]) throw new Error('Invalid document frontmatter');
  const metadata = parse(match[1]) as StoredMetadata;
  const definition = typeof metadata?.collector?.source === 'string' ? sources.definition(metadata.collector.source) : undefined;
  if (!definition || metadata.type !== definition.item.documentType) {
    throw new Error('Unsupported document format');
  }
  return {
    metadata,
    body: match[2] ?? '',
  };
}

export class DocumentFileError extends CollectorError {
  constructor(readonly file: string, options?: ErrorOptions) {
    super('vault_invalid', `知識庫文件無法讀取，請修正或移除這個檔案後再試：${file}`, options);
    this.name = 'DocumentFileError';
  }
}

export function parseDocument(sources: SourceRegistry, content: string): SavedDocument {
  const { metadata, body } = parseFrontmatter(sources, content);
  return toSavedDocument(sources, metadata, body.trim());
}

function parseCatalogEntry(sources: SourceRegistry, content: string, stamp: FileStamp): CatalogEntry {
  const { metadata, body } = parseFrontmatter(sources, content);
  const tags = Array.isArray(metadata.tags) ? metadata.tags.filter((tag): tag is string => typeof tag === 'string') : [];
  return { document: toSavedDocument(sources, metadata, body.trim()), tags, stamp };
}

function parseTrashedDocument(sources: SourceRegistry, content: string): TrashedDocument {
  const { metadata, body } = parseFrontmatter(sources, content);
  const deletedAt = metadata.collector.deleted_at;
  if (typeof deletedAt !== 'string') throw new Error('A trashed document has no deletion time');
  return { ...toSavedDocument(sources, metadata, body.trim()), deletedAt };
}

const READ_CONCURRENCY = 16;
const STAT_CONCURRENCY = 64;
const CATALOG_BATCH = 500;

function toSavedDocument(sources: SourceRegistry, metadata: StoredMetadata, bodyMarkdown: string): SavedDocument {
  const sourceType = metadata.collector.source;
  const details = sources.require(sourceType).frontmatter.read(metadata.collector);
  return {
    id: metadata.collector.id,
    type: metadata.type,
    sourceType,
    sourceId: metadata.collector.source_id,
    sourceUrl: metadata.resource ?? null,
    title: metadata.title,
    publisher: metadata.collector.publisher === undefined ? null : {
      id: metadata.collector.publisher_id ?? null,
      name: metadata.collector.publisher,
    },
    publishedAt: metadata.collector.published_at ?? null,
    collectedAt: metadata.collector.collected_at,
    updatedAt: metadata.collector.updated_at ?? metadata.collector.collected_at,
    status: storedDocumentStatus(metadata.status),
    contentExtent: metadata.collector.content_extent === 'summary' ? 'summary' : 'full',
    ...(details ? { [sourceType]: details } : {}),
    bodyMarkdown,
  };
}

function metadataOf<T extends SavedDocument>(document: T): Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt'> {
  const { bodyMarkdown: _body, contentExtent: _extent, updatedAt: _updated, ...rest } = document;
  // External: V8 keeps a whole file's text alive while a substring sliced from it lives: https://crbug.com/v8/2869
  return structuredClone(rest);
}

export interface MarkdownVaultOptions {
  now?: () => Date;
  catalog: DocumentCatalog;
  readText?: (file: string) => Promise<string>;
}

interface CatalogWrites {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  record(relative: string, text: string): Promise<void>;
  drop(id: string): void;
}

interface ListedDocumentFile {
  relative: string;
  id: string;
}

export class MarkdownVault implements DocumentVault {
  readonly trash: DocumentTrash;
  readonly now: () => Date;
  readonly sources: SourceRegistry;
  private readonly rootDir: string;
  private readonly catalog: DocumentCatalog;
  private readonly readText: (file: string) => Promise<string>;
  private writing: Promise<unknown> = Promise.resolve();
  private scanned: Promise<void> | null = null;

  constructor(private readonly files: VaultFiles, options: MarkdownVaultOptions) {
    this.rootDir = files.root;
    this.sources = files.sources;
    this.now = options.now ?? (() => new Date());
    this.catalog = options.catalog;
    this.readText = options.readText ?? ((file) => readFile(file, 'utf8'));
    this.trash = new MarkdownTrash(files, {
      exclusive: (work) => this.exclusive(work),
      record: (relative, text) => this.record(relative, text),
      drop: (id) => this.catalog.apply({ remove: [id] }),
    });
  }

  close(): void {
    this.catalog.close();
  }

  async getByKey(key: DocumentKey): Promise<SavedDocument | null> {
    return this.read(documentId(key));
  }

  async add(capture: NewDocument, options: { status?: DocumentStatus; collectedAt?: Date } = {}): Promise<SavedDocument> {
    const definition = this.sources.definition(capture.sourceType);
    if (!definition) throw new Error(`Source type ${capture.sourceType} is not registered`);
    await this.scannedOnce();
    return this.exclusive(async () => {
      const key: DocumentKey = { sourceType: capture.sourceType, sourceId: capture.key };
      const file = documentPath(key);
      const id = documentId(key);
      const existing = await this.read(id);
      if (existing) return existing;
      await this.files.remove(file);

      const collectedAt = (options.collectedAt ?? this.now()).toISOString();
      const metadata: StoredMetadata = {
        type: definition.item.documentType,
        title: capture.title,
        ...(capture.sourceUrl === null ? {} : { resource: capture.sourceUrl }),
        tags: [],
        status: options.status ?? 'published',
        collector: {
          id,
          source: capture.sourceType,
          source_id: capture.key,
          ...(capture.publisher === null ? {} : { publisher: capture.publisher.name }),
          collected_at: collectedAt,
          content_extent: capture.contentExtent,
          ...definition.frontmatter.write(capture.details),
          source_tags: [],
        },
      };
      if (capture.publisher?.id) metadata.collector.publisher_id = capture.publisher.id;
      if (capture.publishedAt) metadata.collector.published_at = capture.publishedAt;

      const body = capture.bodyMarkdown.trim();
      const serialized = `---\n${stringify(metadata, { lineWidth: 0 }).trimEnd()}\n---\n\n${body}\n`;
      await this.files.create(file, serialized);

      const saved = await this.read(id);
      if (!saved) throw new Error('Document was not saved');
      await this.record(file, serialized);
      return saved;
    });
  }

  async read(id: string): Promise<SavedDocument | null> {
    const key = documentKeyFromId(this.sources, id);
    if (!key) return null;
    return readOptional(this.absolute(documentPath(key)), (content) => parseDocument(this.sources, content), this.readText);
  }

  async writeEdit(id: string, edit: DocumentWrite): Promise<SavedDocument> {
    const key = documentKeyFromId(this.sources, id);
    if (!key) throw new Error(`Not a document ID: ${id}`);
    await this.scannedOnce();
    return this.exclusive(async () => {
      const text = await editedFile(this.rootDir, documentPath(key), { ...edit, updatedAt: this.now().toISOString() });
      if (text === null) throw new DocumentFileError(documentPath(key));
      const document = parseDocument(this.sources, text);
      await this.files.writeText(documentPath(key), text);
      await this.record(documentPath(key), text);
      return document;
    });
  }

  async page(filter: DocumentFilter, range: { offset: number; limit: number }): Promise<DocumentListPage> {
    await this.readable();
    return this.catalog.page(filter, range);
  }

  async publishers(): Promise<PublisherDocuments[]> {
    await this.readable();
    return this.catalog.publishers();
  }

  async publisherDocuments(sourceType: string, publisherId: string): Promise<DocumentMetadata[]> {
    await this.readable();
    return this.catalog.publisherDocuments(sourceType, publisherId);
  }

  async versions(): Promise<DocumentVersion[]> {
    await this.scannedOnce();
    return this.catalog.versions();
  }

  rescan(): Promise<void> {
    const scan = this.exclusive(() => this.scan()).catch((error: unknown) => {
      throw error instanceof CollectorError ? error : new CollectorError('vault_invalid', '無法讀取知識庫的文件，請確認知識庫資料夾可以讀取後再試。', { cause: error });
    });
    this.scanned = scan;
    scan.catch(() => {
      if (this.scanned === scan) this.scanned = null;
    });
    return scan;
  }

  private scannedOnce(): Promise<void> {
    return this.scanned ?? this.rescan();
  }

  private async readable(): Promise<void> {
    await this.scannedOnce();
    if (this.catalog.unreadable().size === 0) return;
    await this.exclusive(async () => {
      for (const relative of this.catalog.unreadable().keys()) {
        const entry = await this.catalogEntry(relative);
        if (entry === 'unreadable') throw new DocumentFileError(relative);
        this.catalog.apply({ readable: [relative], ...(entry ? { put: [entry] } : {}) });
      }
    });
  }

  private async scan(): Promise<void> {
    const listed = await listDocumentFiles(this.rootDir, this.sources);
    const known = this.catalog.stamps();
    const unreadable = this.catalog.unreadable();
    const present = await mapInBatches(listed, STAT_CONCURRENCY, async (file) => {
      const stamp = await fileStamp(this.absolute(file.relative));
      return stamp ? { ...file, stamp } : null;
    });
    const onDisk = present.filter((file) => file !== null);
    const ids = new Set(onDisk.map((file) => file.id));
    const paths = new Set(onDisk.map((file) => file.relative));
    this.catalog.apply({
      remove: [...known.keys()].filter((id) => !ids.has(id)),
      readable: [...unreadable.keys()].filter((relative) => !paths.has(relative)),
    });
    const changed = onDisk.filter((file) => !sameStamp(known.get(file.id) ?? unreadable.get(file.relative), file.stamp));
    for (let start = 0; start < changed.length; start += CATALOG_BATCH) {
      const batch = changed.slice(start, start + CATALOG_BATCH);
      const entries = await mapInBatches(batch, READ_CONCURRENCY, async (file) => ({ file, entry: await this.catalogEntry(file.relative) }));
      const change: Required<CatalogChange> = { put: [], remove: [], unreadable: [], readable: [] };
      for (const { file, entry } of entries) {
        if (entry === null) {
          change.remove.push(file.id);
          change.readable.push(file.relative);
        } else if (entry === 'unreadable') {
          change.remove.push(file.id);
          change.unreadable.push({ path: file.relative, stamp: file.stamp });
        } else {
          change.put.push(entry);
          change.readable.push(file.relative);
        }
      }
      this.catalog.apply(change);
    }
  }

  private async catalogEntry(relative: string): Promise<CatalogEntry | 'unreadable' | null> {
    const absolute = this.absolute(relative);
    const stamp = await fileStamp(absolute);
    if (!stamp) return null;
    let entry: CatalogEntry | null;
    try {
      entry = await readOptional(absolute, (content) => parseCatalogEntry(this.sources, content, stamp), this.readText);
    } catch {
      return 'unreadable';
    }
    if (entry && entry.document.id !== documentIdFromPath(this.sources, relative)) return 'unreadable';
    return entry;
  }

  private async record(relative: string, text: string): Promise<void> {
    const stamp = await fileStamp(this.absolute(relative));
    if (!stamp) return;
    this.catalog.apply({ put: [parseCatalogEntry(this.sources, text, stamp)], readable: [relative] });
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writing.then(work, work);
    this.writing = run.catch(() => undefined);
    return run;
  }

  private absolute(relative: string): string {
    return path.join(this.rootDir, ...relative.split('/'));
  }
}

class MarkdownTrash implements DocumentTrash {
  private readonly purged: PurgedLedger;
  private readonly settings: TrashSettings;
  private readonly sources: SourceRegistry;

  constructor(private readonly files: VaultFiles, private readonly catalog: CatalogWrites) {
    this.sources = files.sources;
    this.purged = new PurgedLedger(files);
    this.settings = new TrashSettings(files);
  }

  async put(id: string, deletedAt: string): Promise<boolean> {
    const key = this.key(id);
    if (!key) return false;
    return this.catalog.exclusive(async () => {
      const text = await editedFile(this.files.root, documentPath(key), { deletedAt });
      if (text === null) return false;
      await this.files.writeText(trashPath(key), text);
      await this.files.remove(documentPath(key));
      this.catalog.drop(id);
      return true;
    });
  }

  async restore(id: string, updatedAt: string): Promise<SavedDocument | null> {
    const key = this.key(id);
    if (!key) return null;
    return this.catalog.exclusive(async () => {
      if (await this.outsideTrash(key)) return null;
      const text = await editedFile(this.files.root, trashPath(key), { deletedAt: null, updatedAt });
      if (text === null) return null;
      const document = parseDocument(this.sources, text);
      await this.files.writeText(documentPath(key), text);
      await this.catalog.record(documentPath(key), text);
      await this.files.remove(trashPath(key));
      return document;
    });
  }

  async purge(id: string, purgedAt: string): Promise<boolean> {
    const key = this.key(id);
    if (!key || !(await this.read(id))) return false;
    await this.purged.record(key, purgedAt);
    await this.files.remove(trashPath(key));
    return true;
  }

  list(): Promise<TrashedDocumentMetadata[]> {
    return listTrash(this.files.root, this.sources);
  }

  async read(id: string): Promise<TrashedDocument | null> {
    const key = this.key(id);
    if (!key) return null;
    const relative = trashPath(key);
    if (await this.outsideTrash(key)) return null;
    try {
      return await readOptional(path.join(this.files.root, ...relative.split('/')), (content) => parseTrashedDocument(this.sources, content));
    } catch (error) {
      throw new DocumentFileError(relative, { cause: error });
    }
  }

  async deletedAt(id: string): Promise<string | null> {
    return (await this.read(id))?.deletedAt ?? (await this.purged.get(id))?.purgedAt ?? null;
  }

  async forget(id: string): Promise<void> {
    const key = this.key(id);
    if (!key) return;
    await this.files.remove(trashPath(key));
    await this.purged.clear(id);
  }

  retentionDays(): Promise<TrashRetentionDays> {
    return this.settings.retentionDays();
  }

  setRetentionDays(days: TrashRetentionDays): Promise<void> {
    return this.settings.setRetentionDays(days);
  }

  private key(id: string): DocumentKey | null {
    return documentKeyFromId(this.sources, id);
  }

  private outsideTrash(key: DocumentKey): Promise<boolean> {
    return outsideTrash(this.files.root, key);
  }
}

export async function listTrash(root: string, sources: SourceRegistry): Promise<TrashedDocumentMetadata[]> {
  const documents = await readFolder(root, sources, TRASH_FOLDER, (relative) => documentKeyFromTrashPath(sources, relative),
    (content) => parseTrashedDocument(sources, content));
  const inTrash = await Promise.all(documents.map(async (document) => !(await outsideTrash(root, document))));
  return documents.filter((_document, index) => inTrash[index]).sort((left, right) => right.deletedAt.localeCompare(left.deletedAt) || left.id.localeCompare(right.id));
}

async function outsideTrash(root: string, key: DocumentKey): Promise<boolean> {
  try {
    await access(path.join(root, ...documentPath(key).split('/')));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function readEveryDocument(root: string, sources: SourceRegistry): Promise<DocumentMetadata[]> {
  const documents = await readFolder(root, sources, 'documents', (relative) => documentKeyFromPath(sources, relative),
    (content) => parseDocument(sources, content));
  return documents.sort((left, right) => right.collectedAt.localeCompare(left.collectedAt) || left.id.localeCompare(right.id));
}

async function listFolder(root: string, sources: SourceRegistry, top: string, keyOf: (relative: string) => DocumentKey | null): Promise<ListedFile[]> {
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

async function listDocumentFiles(root: string, sources: SourceRegistry): Promise<ListedDocumentFile[]> {
  const listed = await listFolder(root, sources, 'documents', (relative) => documentKeyFromPath(sources, relative));
  return listed.map(({ relative, key }) => ({ relative, id: documentId(key) }));
}

async function readFolder<T extends SavedDocument>(
  root: string, sources: SourceRegistry, top: string, keyOf: (relative: string) => DocumentKey | null, parse: (content: string) => T,
): Promise<Array<Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt'>>> {
  const listed = await listFolder(root, sources, top, keyOf);
  const documents: Array<Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt'>> = [];
  for (let start = 0; start < listed.length; start += READ_CONCURRENCY) {
    const batch = await Promise.all(listed.slice(start, start + READ_CONCURRENCY).map(async ({ relative, key }) => {
      let document: T | null;
      try {
        document = await readOptional(path.join(root, ...relative.split('/')), parse);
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

async function mapInBatches<T, R>(items: readonly T[], size: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) results.push(...await Promise.all(items.slice(start, start + size).map(map)));
  return results;
}

async function fileStamp(file: string): Promise<FileStamp | null> {
  try {
    const { mtimeMs, size } = await stat(file);
    return { mtimeMs, size };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function sameStamp(left: FileStamp | undefined, right: FileStamp): boolean {
  return left !== undefined && left.mtimeMs === right.mtimeMs && left.size === right.size;
}

async function editedFile(root: string, relative: string, edit: DocumentEdit): Promise<string | null> {
  const content = await readOptional(path.join(root, ...relative.split('/')), (text) => text);
  return content === null ? null : editDocumentText(content, edit);
}

async function readOptional<T>(
  filePath: string, parse: (content: string) => T, readText: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
): Promise<T | null> {
  try {
    return parse(await readText(filePath));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}
