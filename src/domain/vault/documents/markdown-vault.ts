import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { documentId } from '../../../shared/documents/document-id.js';
import type { DocumentFilter, DocumentKey, DocumentMetadata, DocumentStatus, SavedDocument } from '../../../shared/documents/document-types.js';
import type {
  DocumentListPage, DocumentTrash, DocumentVault, DocumentVersion, DocumentWrite, NewDocument, PublisherDocuments,
} from '../../../shared/documents/document-vault.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { errorCode } from '../../../shared/lib/errors.js';
import { SerialQueue } from '../../../shared/lib/serial.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';
import { DocumentCatalog, type CatalogChange, type CatalogEntry, type FileStamp } from './document-catalog.js';
import { editDocumentText } from './document-edit.js';
import {
  DocumentFileError, READ_CONCURRENCY, documentRevision, listFolder, parseCatalogEntry, parseDocument, readEveryDocument, readOptional, serializeDocument,
} from './document-file.js';
import { documentIdFromPath, documentKeyFromId, documentKeyFromPath, documentPath } from './document-paths.js';
import { MarkdownTrash } from './document-trash.js';

export { DocumentFileError, parseDocument, readEveryDocument } from './document-file.js';
export { listTrash } from './document-trash.js';

const STAT_CONCURRENCY = 64;
const CATALOG_BATCH = 500;

export interface MarkdownVaultOptions {
  now?: () => Date;
  catalog: DocumentCatalog;
  readText?: (file: string) => Promise<string>;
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
  private readonly writes = new SerialQueue();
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
      const serialized = serializeDocument(definition, capture, id, {
        ...(options.status !== undefined ? { status: options.status } : {}),
        collectedAt,
      });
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

  async writeEdit(id: string, edit: DocumentWrite, options: { expectedRevision: string }): Promise<SavedDocument> {
    const key = documentKeyFromId(this.sources, id);
    if (!key) throw new Error(`Not a document ID: ${id}`);
    await this.scannedOnce();
    return this.exclusive(async () => {
      const relative = documentPath(key);
      const current = await readOptional(this.absolute(relative), (text) => text, this.readText);
      if (current === null) throw new DocumentFileError(relative);
      if (documentRevision(current) !== options.expectedRevision) {
        throw new CollectorError('document_changed', '文件已在別處修改，無法儲存。');
      }
      const text = editDocumentText(current, { ...edit, updatedAt: this.now().toISOString() });
      if (text === null) throw new DocumentFileError(relative);
      const document = parseDocument(this.sources, text);
      await this.files.writeText(relative, text);
      await this.record(relative, text);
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
    return this.writes.run(work);
  }

  private absolute(relative: string): string {
    return path.join(this.rootDir, ...relative.split('/'));
  }
}

async function listDocumentFiles(root: string, sources: SourceRegistry): Promise<ListedDocumentFile[]> {
  const listed = await listFolder(root, sources, 'documents', (relative) => documentKeyFromPath(sources, relative));
  return listed.map(({ relative, key }) => ({ relative, id: documentId(key) }));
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
