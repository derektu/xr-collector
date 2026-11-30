import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import type { DocumentTrash, DocumentVault } from '../../shared/documents/document-vault.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type {
  ContentExtent, DocumentKey, DocumentMetadata, DocumentStatus, SavedDocument, TrashedDocument, TrashedDocumentMetadata,
} from '../../shared/documents/document-types.js';
import type { TrashRetentionDays } from '../../shared/documents/trash-retention.js';
import { storedDocumentStatus } from '../../shared/documents/document-status.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { VaultFiles } from '../../shared/vault/vault-files.js';
import type { CapturedDocument } from '../../shared/sources/source-contract.js';
import { documentId } from '../../shared/documents/document-id.js';
import { PurgedLedger } from './purged-documents.js';
import {
  TRASH_FOLDER, documentKeyFromId, documentKeyFromPath, documentKeyFromTrashPath, documentPath, trashPath,
} from './document-paths.js';
import { editDocumentText, type DocumentEdit } from './document-edit.js';
import { TrashSettings } from './trash-settings.js';
import { errorCode } from './errno.js';

interface StoredMetadata {
  type: string;
  title: string;
  resource: string;
  tags: string[];
  status?: DocumentStatus;
  collector: {
    id: string;
    source: string;
    source_id: string;
    publisher: string;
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

function parseTrashedDocument(sources: SourceRegistry, content: string): TrashedDocument {
  const { metadata, body } = parseFrontmatter(sources, content);
  const deletedAt = metadata.collector.deleted_at;
  if (typeof deletedAt !== 'string') throw new Error('A trashed document has no deletion time');
  return { ...toSavedDocument(sources, metadata, body.trim()), deletedAt };
}

const READ_CONCURRENCY = 16;

function toSavedDocument(sources: SourceRegistry, metadata: StoredMetadata, bodyMarkdown: string): SavedDocument {
  const sourceType = metadata.collector.source;
  const details = sources.require(sourceType).frontmatter.read(metadata.collector);
  return {
    id: metadata.collector.id,
    type: metadata.type,
    sourceType,
    sourceId: metadata.collector.source_id,
    sourceUrl: metadata.resource,
    title: metadata.title,
    publisher: {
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
}

export class MarkdownVault implements DocumentVault {
  readonly trash: DocumentTrash;
  readonly now: () => Date;
  readonly sources: SourceRegistry;
  private readonly rootDir: string;

  constructor(private readonly files: VaultFiles, options: MarkdownVaultOptions = {}) {
    this.rootDir = files.root;
    this.sources = files.sources;
    this.now = options.now ?? (() => new Date());
    this.trash = new MarkdownTrash(files);
  }

  async getByKey(key: DocumentKey): Promise<SavedDocument | null> {
    return this.read(documentId(key));
  }

  async add(capture: CapturedDocument, options: { status?: DocumentStatus; collectedAt?: Date } = {}): Promise<SavedDocument> {
    const definition = this.sources.definition(capture.sourceType);
    if (!definition) throw new Error(`Source type ${capture.sourceType} is not registered`);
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
      resource: capture.sourceUrl,
      tags: [],
      status: options.status ?? 'published',
      collector: {
        id,
        source: capture.sourceType,
        source_id: capture.key,
        publisher: capture.publisher.name,
        collected_at: collectedAt,
        content_extent: capture.contentExtent,
        ...definition.frontmatter.write(capture.details),
        source_tags: [],
      },
    };
    if (capture.publisher.id) metadata.collector.publisher_id = capture.publisher.id;
    if (capture.publishedAt) metadata.collector.published_at = capture.publishedAt;

    const body = capture.bodyMarkdown.trim();
    const serialized = `---\n${stringify(metadata, { lineWidth: 0 }).trimEnd()}\n---\n\n${body}\n`;
    await this.files.create(file, serialized);

    const saved = await this.read(id);
    if (!saved) throw new Error('Document was not saved');
    return saved;
  }

  async list(): Promise<DocumentMetadata[]> {
    const documents = await readFolder(this.rootDir, this.sources, 'documents', (relative) => documentKeyFromPath(this.sources, relative),
      (content) => parseDocument(this.sources, content));
    return documents.sort((left, right) => right.collectedAt.localeCompare(left.collectedAt) || left.id.localeCompare(right.id));
  }

  async read(id: string): Promise<SavedDocument | null> {
    const key = documentKeyFromId(this.sources, id);
    if (!key) return null;
    return readOptional(path.join(this.rootDir, ...documentPath(key).split('/')), (content) => parseDocument(this.sources, content));
  }

  writeStatus(id: string, status: DocumentStatus): Promise<SavedDocument> {
    return this.edit(id, { status });
  }

  writeContent(id: string, content: { title?: string; bodyMarkdown?: string }): Promise<SavedDocument> {
    return this.edit(id, content);
  }

  private async edit(id: string, edit: Omit<DocumentEdit, 'updatedAt' | 'deletedAt'>): Promise<SavedDocument> {
    const key = documentKeyFromId(this.sources, id);
    if (!key) throw new Error(`Not a document ID: ${id}`);
    const text = await editedFile(this.rootDir, documentPath(key), { ...edit, updatedAt: this.now().toISOString() });
    if (text === null) throw new DocumentFileError(documentPath(key));
    const document = parseDocument(this.sources, text);
    await this.files.writeText(documentPath(key), text);
    return document;
  }
}

class MarkdownTrash implements DocumentTrash {
  private readonly purged: PurgedLedger;
  private readonly settings: TrashSettings;
  private readonly sources: SourceRegistry;

  constructor(private readonly files: VaultFiles) {
    this.sources = files.sources;
    this.purged = new PurgedLedger(files);
    this.settings = new TrashSettings(files);
  }

  async put(id: string, deletedAt: string): Promise<boolean> {
    const key = this.key(id);
    if (!key) return false;
    const text = await editedFile(this.files.root, documentPath(key), { deletedAt });
    if (text === null) return false;
    await this.files.writeText(trashPath(key), text);
    await this.files.remove(documentPath(key));
    return true;
  }

  async restore(id: string, updatedAt: string): Promise<SavedDocument | null> {
    const key = this.key(id);
    if (!key) return null;
    if (await this.outsideTrash(key)) return null;
    const text = await editedFile(this.files.root, trashPath(key), { deletedAt: null, updatedAt });
    if (text === null) return null;
    const document = parseDocument(this.sources, text);
    await this.files.writeText(documentPath(key), text);
    await this.files.remove(trashPath(key));
    return document;
  }

  async purge(id: string, purgedAt: string): Promise<boolean> {
    const key = this.key(id);
    if (!key || !(await this.read(id))) return false;
    await this.purged.record(key, purgedAt);
    await this.files.remove(trashPath(key));
    return true;
  }

  async list(): Promise<TrashedDocumentMetadata[]> {
    const documents = await readFolder(this.files.root, this.sources, TRASH_FOLDER, (relative) => documentKeyFromTrashPath(this.sources, relative),
      (content) => parseTrashedDocument(this.sources, content));
    const inTrash = await Promise.all(documents.map(async (document) => !(await this.outsideTrash(document))));
    return documents.filter((_document, index) => inTrash[index]).sort((left, right) => right.deletedAt.localeCompare(left.deletedAt) || left.id.localeCompare(right.id));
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

  private async outsideTrash(key: DocumentKey): Promise<boolean> {
    try {
      await access(path.join(this.files.root, ...documentPath(key).split('/')));
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
  }
}

async function readFolder<T extends SavedDocument>(
  root: string, sources: SourceRegistry, top: string, keyOf: (relative: string) => DocumentKey | null, parse: (content: string) => T,
): Promise<Array<Omit<T, 'bodyMarkdown' | 'contentExtent' | 'updatedAt'>>> {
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

async function editedFile(root: string, relative: string, edit: DocumentEdit): Promise<string | null> {
  const content = await readOptional(path.join(root, ...relative.split('/')), (text) => text);
  return content === null ? null : editDocumentText(content, edit);
}

async function readOptional<T>(filePath: string, parse: (content: string) => T): Promise<T | null> {
  try {
    return parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}
