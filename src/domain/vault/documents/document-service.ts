import { randomBytes } from 'node:crypto';
import type { NoteChange } from '../../../shared/api/changes.js';
import type {
  DocumentContentEdit,
  DocumentDeletion,
  DocumentFilter,
  DocumentKey,
  DocumentMetadata,
  DocumentPage,
  DocumentPurge,
  DocumentStatus,
  NewNote,
  SavedDocument,
  TrashedDocument,
  TrashedDocumentMetadata,
} from '../../../shared/documents/document-types.js';
import type { TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import type { TranscriptSearch } from '../../../shared/api/search-types.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { documentExcerpt } from '../../../shared/documents/document-text.js';
import type { CapturedDocument } from '../../../shared/sources/source-contract.js';
import { documentId } from '../../../shared/documents/document-id.js';
import type { VaultEventRecorder } from '../../../shared/activity/activity-types.js';
import type { DocumentVault, NewDocument, PublisherDocuments } from '../../../shared/documents/document-vault.js';
import type { DocumentCollector, IndexOutcome, SaveIntent } from '../../../shared/documents/document-collector.js';
import type { LogWriter } from '../../../shared/log/log-types.js';
import type { Timers } from '../../../shared/lib/time.js';
import { keepUneditedBlocks } from './markdown-blocks.js';
import { NOTE_SOURCE_TYPE } from '../../../shared/documents/note.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DocumentServiceOptions {
  log: LogWriter;
  recordEvent?: VaultEventRecorder;
  noteChange?: NoteChange;
}

export interface DocumentTrashService {
  /** Every trashed document, the most recently deleted first. */
  list(): Promise<TrashedDocumentMetadata[]>;
  read(id: string): Promise<TrashedDocument>;
  restore(id: string): Promise<SavedDocument>;
  purge(id: string): Promise<DocumentPurge>;
  /** Purges every trashed document; returns how many. */
  empty(): Promise<{ purged: number }>;
  /** Purges the documents that stayed in the trash longer than the Vault's retention; returns how many. */
  purgeExpired(): Promise<number>;
  /** Purges expired documents now and then once a day, until the returned function is called. */
  purgeEveryDay(timers: Timers): () => void;
  retentionDays(): Promise<TrashRetentionDays>;
  setRetentionDays(days: TrashRetentionDays): Promise<void>;
}

export type ProvidedDocumentSaver = Pick<DocumentService, 'saveProvided'>;

export class DocumentService implements DocumentCollector {
  private readonly locks = new Map<string, Promise<void>>();
  readonly trash: DocumentTrashService;

  constructor(
    private readonly vault: DocumentVault,
    private readonly search: (Pick<TranscriptSearch, 'index'> & Partial<Pick<TranscriptSearch, 'remove'>>) | undefined,
    private readonly options: DocumentServiceOptions,
  ) {
    this.trash = {
      list: () => this.vault.trash.list(),
      read: (id) => this.readTrashed(id),
      restore: (id) => this.restoreTrashed(id),
      purge: (id) => this.purgeTrashed(id),
      empty: () => this.emptyTrash(),
      purgeExpired: () => this.purgeExpired(),
      purgeEveryDay: (timers) => this.purgeEveryDay(timers),
      retentionDays: () => this.vault.trash.retentionDays(),
      setRetentionDays: (days) => this.vault.trash.setRetentionDays(days),
    };
  }

  findExisting(key: DocumentKey): Promise<SavedDocument | null> {
    return this.vault.getByKey(key);
  }

  async isKnown(key: DocumentKey): Promise<boolean> {
    if (await this.vault.getByKey(key)) return true;
    return (await this.vault.trash.deletedAt(documentId(key))) !== null;
  }

  async isDeletedFor(key: DocumentKey, intent: Pick<SaveIntent, 'explicitAt'>): Promise<boolean> {
    const deletedAt = await this.vault.trash.deletedAt(documentId(key));
    return deletedAt !== null && !explicitAfter(intent, deletedAt);
  }

  save(captured: CapturedDocument, intent: SaveIntent = { explicitAt: null, status: 'published' }): Promise<{ document: SavedDocument }> {
    const id = documentId({ sourceType: captured.sourceType, sourceId: captured.key });
    return this.exclusive(id, async () => ({ document: await this.writeCaptured(id, captured, intent) }));
  }

  index(document: SavedDocument): Promise<IndexOutcome> {
    return this.exclusive(document.id, async () => {
      const current = await this.vault.read(document.id);
      if (!current) return { indexed: false, deleted: true };
      return this.indexDocument(current);
    });
  }

  /** Saves a synchronously captured document when absent, re-collecting a deleted one, indexes it and records the event. */
  saveProvided(
    captured: NewDocument,
    status: DocumentStatus = 'published',
    options: { detail?: string } = {},
  ): Promise<
    | { outcome: 'created'; document: SavedDocument; indexed: true }
    | { outcome: 'created'; document: SavedDocument; indexed: false; indexMessage: string }
    | { outcome: 'existing'; document: SavedDocument; indexed: true }
  > {
    const id = documentId({ sourceType: captured.sourceType, sourceId: captured.key });
    return this.exclusive(id, async () => {
      const existing = await this.vault.getByKey({ sourceType: captured.sourceType, sourceId: captured.key });
      if (existing) return { outcome: 'existing' as const, document: existing, indexed: true as const };
      const document = await this.writeCaptured(id, captured, { explicitAt: 'now', status });
      this.options.recordEvent?.({
        eventType: 'document.saved',
        sourceType: document.sourceType,
        sourceId: document.sourceId,
        sourceTitle: document.title,
        documentId: document.id,
        phase: 'save',
        ...(options.detail ? { detail: options.detail } : {}),
        message: '文件已保存。',
      });
      const index = await this.indexDocument(document);
      if (index.indexed) {
        return {
          outcome: 'created' as const,
          document,
          indexed: true as const,
        };
      }
      this.options.recordEvent?.({
        eventType: 'document.index_failed',
        sourceType: document.sourceType,
        sourceId: document.sourceId,
        sourceTitle: document.title,
        documentId: document.id,
        phase: 'index',
        message: '文件已保存，搜尋更新失敗。',
      });
      return {
        outcome: 'created' as const,
        document,
        indexed: false as const,
        indexMessage: index.message,
      };
    });
  }

  private async writeCaptured(
    id: string,
    captured: NewDocument,
    intent: { status: DocumentStatus; explicitAt: string | 'now' | null },
  ): Promise<SavedDocument> {
    const deletedAt = await this.vault.trash.deletedAt(id);
    if (deletedAt === null) {
      const document = await this.vault.add(captured, { status: intent.status });
      this.noted(id);
      return document;
    }
    if (intent.explicitAt !== 'now' && !explicitAfter({ explicitAt: intent.explicitAt }, deletedAt)) {
      const target = this.vault.sources.subscription(captured.sourceType)?.targetNoun ?? '訂閱';
      throw new CollectorError('document_deleted', `這份文件已刪除，自動與${target}收集會略過。`);
    }
    const now = this.vault.now();
    const after = new Date(Date.parse(deletedAt) + 1);
    const document = await this.vault.add(captured, { status: intent.status, collectedAt: now > after ? now : after });
    await this.vault.trash.forget(id);
    this.noted(id);
    return document;
  }

  private async indexDocument(document: SavedDocument): Promise<Exclude<IndexOutcome, { deleted: true }>> {
    if (!this.search) return { indexed: false, message: '搜尋服務尚未啟用。' };
    try {
      await this.search.index(document);
      this.noted(document.id);
      return { indexed: true };
    } catch (error) {
      this.options.log.write({ level: 'error', source: 'vault', message: 'Search index update failed', error });
      return { indexed: false, message: '搜尋索引更新失敗，可稍後重建索引。' };
    }
  }

  delete(id: string): Promise<DocumentDeletion> {
    return this.exclusive(id, async () => {
      const document = await this.vault.read(id);
      if (!document) throw await this.missing(id);
      const deletedAt = this.vault.now().toISOString();
      await this.vault.trash.put(id, deletedAt);
      const event = subjectOf(document);
      const deleted = { id, sourceType: document.sourceType, sourceId: document.sourceId, title: document.title, deletedAt };
      const remove = this.search?.remove?.bind(this.search);
      if (remove) {
        void remove(id).catch((error: unknown) => {
          this.options.log.write({ level: 'error', source: 'vault', message: 'Search index removal failed', error });
          this.options.recordEvent?.({
            eventType: 'document.index_remove_failed', ...event,
            message: `「${document.title}」已刪除，搜尋索引稍後更新；搜尋結果已排除這份文件。`,
          });
        });
      }
      this.noted(id);
      this.options.recordEvent?.({ eventType: 'document.deleted', message: `已刪除「${document.title}」。`, ...event });
      return remove
        ? { deleted, indexed: true }
        : { deleted, indexed: false, indexMessage: '搜尋服務尚未啟用；下次啟動搜尋時會排除這份文件。' };
    });
  }

  private async readTrashed(id: string): Promise<TrashedDocument> {
    const document = await this.vault.trash.read(id);
    if (!document) throw new CollectorError('document_not_found', '垃圾桶裡沒有這份文件。');
    return document;
  }

  private restoreTrashed(id: string): Promise<SavedDocument> {
    return this.exclusive(id, async () => {
      const document = await this.vault.trash.restore(id, this.vault.now().toISOString());
      if (!document) throw new CollectorError('document_not_found', '垃圾桶裡沒有這份文件。');
      await this.indexChanged(document, `「${document.title}」已還原，搜尋索引更新失敗，可稍後重建索引。`);
      this.noted(id);
      this.options.recordEvent?.({ eventType: 'document.restored', message: `已還原「${document.title}」。`, ...subjectOf(document) });
      return document;
    });
  }

  private purgeTrashed(id: string): Promise<DocumentPurge> {
    return this.exclusive(id, async () => {
      const purged = await this.purgeOne(id);
      if (!purged) throw new CollectorError('document_not_found', '垃圾桶裡沒有這份文件。');
      this.options.recordEvent?.({ eventType: 'document.purged', message: `已永久刪除「${purged.title}」。`, ...subjectOf(purged) });
      return { purged: { id, sourceType: purged.sourceType, sourceId: purged.sourceId, title: purged.title, purgedAt: purged.purgedAt } };
    });
  }

  private async emptyTrash(): Promise<{ purged: number }> {
    let purged = 0;
    for (const document of await this.vault.trash.list()) {
      if (await this.exclusive(document.id, () => this.purgeOne(document.id))) purged += 1;
    }
    if (purged > 0) this.options.recordEvent?.({ eventType: 'trash.emptied', message: `已清空垃圾桶（${purged} 份文件）。` });
    return { purged };
  }

  private async purgeExpired(): Promise<number> {
    const days = await this.vault.trash.retentionDays();
    const cutoff = this.vault.now().getTime() - days * DAY_MS;
    let purged = 0;
    for (const document of await this.vault.trash.list()) {
      if (!(Date.parse(document.deletedAt) < cutoff)) continue;
      const expired = await this.exclusive(document.id, async () => {
        const current = await this.vault.trash.read(document.id);
        return current && Date.parse(current.deletedAt) < cutoff ? this.purgeOne(document.id) : null;
      });
      if (expired) purged += 1;
    }
    if (purged > 0) this.options.recordEvent?.({ eventType: 'trash.expired', message: `已清除垃圾桶中超過 ${days} 天的 ${purged} 份文件。` });
    return purged;
  }

  private purgeEveryDay(timers: Timers): () => void {
    const run = () => {
      void this.purgeExpired().catch((error: unknown) => {
        this.options.log.write({ level: 'error', source: 'vault', message: 'Purging expired trash failed', error });
      });
    };
    run();
    return timers.every(DAY_MS, run);
  }

  private async purgeOne(id: string): Promise<(TrashedDocument & { purgedAt: string }) | null> {
    const document = await this.vault.trash.read(id);
    if (!document) return null;
    const purgedAt = this.vault.now().toISOString();
    await this.vault.trash.purge(id, purgedAt);
    this.noted(id);
    return { ...document, purgedAt };
  }

  private async indexChanged(document: SavedDocument, failure: string): Promise<void> {
    if (!this.search) return;
    try {
      await this.search.index(document);
    } catch (error) {
      this.options.log.write({ level: 'error', source: 'vault', message: 'Search index update failed', error });
      this.options.recordEvent?.({ eventType: 'document.index_failed', ...subjectOf(document), message: failure });
    }
  }

  private async missing(id: string): Promise<CollectorError> {
    if ((await this.vault.trash.deletedAt(id)) !== null) return new CollectorError('document_deleted', '這份文件已刪除。');
    return new CollectorError('document_not_found', '找不到這份文件。');
  }

  /**
   * Changes a document's status; refuses with `document_changed`, writing nothing,
   * when the file's revision no longer matches `revision`.
   */
  setStatus(id: string, status: DocumentStatus, revision: string): Promise<SavedDocument> {
    return this.exclusive(id, async () => {
      const current = await this.read(id);
      if (current.revision !== revision) throw new CollectorError('document_changed', '文件已在別處修改，無法儲存。');
      if (current.status === status) return current;
      const document = await this.vault.writeEdit(id, { status }, { expectedRevision: revision });
      await this.indexChanged(document, `「${document.title}」的狀態已變更，搜尋索引更新失敗，可稍後重建索引。`);
      this.noted(id);
      this.statusChanged(document);
      return document;
    });
  }

  /**
   * Writes a new title, body and status in one write; refuses with `document_changed`, writing nothing,
   * when the file's revision no longer matches `edit.revision`.
   */
  updateContent(id: string, edit: DocumentContentEdit): Promise<SavedDocument> {
    return this.exclusive(id, async () => {
      const current = await this.read(id);
      if (current.revision !== edit.revision) throw new CollectorError('document_changed', '文件已在別處修改，無法儲存。');
      const contentChanged = !leavesUnchanged(current, edit);
      const status = edit.status !== undefined && edit.status !== current.status ? edit.status : undefined;
      if (!contentChanged && status === undefined) return current;
      const document = await this.vault.writeEdit(id, {
        ...(contentChanged && edit.title !== undefined ? { title: edit.title } : {}),
        ...(contentChanged && edit.bodyMarkdown !== undefined ? { bodyMarkdown: edit.bodyMarkdown } : {}),
        ...(status !== undefined ? { status } : {}),
      }, { expectedRevision: edit.revision });
      await this.indexChanged(document, `「${document.title}」已儲存，搜尋索引更新失敗，可稍後重建索引。`);
      this.noted(id);
      if (contentChanged) this.options.recordEvent?.({ eventType: 'document.edited', message: `已儲存「${document.title}」。`, ...subjectOf(document) });
      if (status !== undefined) this.statusChanged(document);
      return document;
    });
  }

  /** Saves a new note under a fresh random ID, indexes it and records `document.created`. */
  async createNote(note: NewNote): Promise<SavedDocument> {
    let key: DocumentKey;
    do key = { sourceType: NOTE_SOURCE_TYPE, sourceId: randomBytes(8).toString('hex') };
    while (await this.isKnown(key));
    const document = await this.exclusive(documentId(key), () => this.vault.add({
      sourceType: key.sourceType, key: key.sourceId, sourceUrl: null, title: note.title, publisher: null, publishedAt: null,
      bodyMarkdown: note.bodyMarkdown, contentExtent: 'full', details: null,
    }, { status: note.status }));
    await this.indexChanged(document, `「${document.title}」已建立，搜尋索引更新失敗，可稍後重建索引。`);
    this.noted(document.id);
    this.options.recordEvent?.({ eventType: 'document.created', detail: document.status, message: `已建立「${document.title}」。`, ...subjectOf(document) });
    return document;
  }

  private statusChanged(document: SavedDocument): void {
    this.options.recordEvent?.({
      eventType: 'document.status_changed', detail: document.status, ...subjectOf(document),
      message: document.status === 'published' ? `已發布「${document.title}」。` : `已將「${document.title}」改回草稿。`,
    });
  }

  private noted(id: string): void {
    this.options.noteChange?.({ kind: 'document', id });
  }

  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(id, tail);
    void tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return run;
  }

  async listDocuments(filter: DocumentFilter, range: { offset: number; limit: number }): Promise<DocumentPage> {
    const page = await this.vault.page(filter, range);
    const documents = await Promise.all(page.documents.map(async (metadata) => {
      const document = await this.vault.read(metadata.id);
      return { ...metadata, excerpt: document ? documentExcerpt(document.bodyMarkdown) : '' };
    }));
    const next = range.offset + range.limit;
    return {
      documents,
      total: page.total,
      statusCounts: page.statusCounts,
      offset: range.offset,
      limit: range.limit,
      nextOffset: next < page.total ? next : null,
    };
  }

  /** How many documents the Vault holds outside the trash. */
  async count(): Promise<number> {
    return (await this.vault.page({}, { offset: 0, limit: 0 })).total;
  }

  publishers(): Promise<PublisherDocuments[]> {
    return this.vault.publishers();
  }

  publisherDocuments(sourceType: string, publisherId: string): Promise<DocumentMetadata[]> {
    return this.vault.publisherDocuments(sourceType, publisherId);
  }

  /** Brings lists and counts in line with document files changed outside the app. */
  rescan(): Promise<void> {
    return this.vault.rescan();
  }

  async read(id: string): Promise<SavedDocument> {
    const document = await this.vault.read(id);
    if (!document) throw await this.missing(id);
    return document;
  }
}

function leavesUnchanged(current: SavedDocument, edit: DocumentContentEdit): boolean {
  const sameTitle = edit.title === undefined || edit.title === current.title;
  const sameBody = edit.bodyMarkdown === undefined || keepUneditedBlocks(current.bodyMarkdown, edit.bodyMarkdown).trim() === current.bodyMarkdown;
  return sameTitle && sameBody;
}

function subjectOf(document: Pick<DocumentMetadata, 'id' | 'sourceId' | 'title'>): { documentId: string; sourceId: string; sourceTitle: string; namesSource: true } {
  return { documentId: document.id, sourceId: document.sourceId, sourceTitle: document.title, namesSource: true };
}

function explicitAfter(intent: Pick<SaveIntent, 'explicitAt'>, deletedAt: string): boolean {
  return intent.explicitAt !== null && Date.parse(intent.explicitAt) > Date.parse(deletedAt);
}
