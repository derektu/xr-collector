import { access } from 'node:fs/promises';
import path from 'node:path';
import type { DocumentKey, SavedDocument, TrashedDocument, TrashedDocumentMetadata } from '../../../shared/documents/document-types.js';
import type { DocumentTrash } from '../../../shared/documents/document-vault.js';
import type { TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import { errorCode } from '../../../shared/lib/errors.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';
import {
  DocumentFileError, editedFile, parseDocument, parseTrashedDocument, parseTrashedDocumentMetadata, readFolder, readOptional,
} from './document-file.js';
import { TRASH_FOLDER, documentKeyFromId, documentKeyFromTrashPath, documentPath, trashPath } from './document-paths.js';
import { PurgedLedger } from './purged-documents.js';
import { TrashSettings } from './trash-settings.js';

interface CatalogWrites {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  record(relative: string, text: string): Promise<void>;
  drop(id: string): void;
}

export class MarkdownTrash implements DocumentTrash {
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
    if (!key) return false;
    return this.catalog.exclusive(async () => {
      if (!(await this.read(id))) return false;
      await this.purged.record(key, purgedAt);
      await this.files.remove(trashPath(key));
      return true;
    });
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
    await this.catalog.exclusive(async () => {
      await this.files.remove(trashPath(key));
      await this.purged.clear(id);
    });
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
    (content) => parseTrashedDocumentMetadata(sources, content));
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
