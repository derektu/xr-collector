import type { SavedDocument } from '../../shared/documents/document-types.js';
import type { DocumentVersion } from '../../shared/documents/document-vault.js';
import type { SearchQuery, SearchResponse, SearchState, SearchStatus, TranscriptSearch } from '../../shared/api/search-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { LogWriter } from '../../shared/log/log-types.js';

export interface SearchBackend {
  count(): Promise<number>;
  versions(): Promise<DocumentVersion[]>;
  clear(): Promise<void>;
  upsert(documents: SavedDocument[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
  search(query: SearchQuery, excludeIds: string[]): Promise<SearchResponse>;
}

export interface SearchSource {
  versions(): Promise<DocumentVersion[]>;
  read(id: string): Promise<SavedDocument | null>;
}

const READ_BATCH = 100;

export const MAX_PENDING_REMOVALS = 100;

export interface SearchStateStore {
  load(): Promise<{ lastRebuiltAt: string | null }>;
  save(state: { lastRebuiltAt: string | null }): Promise<void>;
}

export interface ManagedTranscriptSearchOptions {
  stateStore?: SearchStateStore;
  now?: () => Date;
  statusChanged?: () => void;
}

export class ManagedTranscriptSearch implements TranscriptSearch {
  private statusValue: SearchStatus = {
    state: 'starting',
    indexedDocuments: 0,
    lastRebuiltAt: null,
  };

  private get currentStatus(): SearchStatus { return this.statusValue; }
  private set currentStatus(next: SearchStatus) {
    this.statusValue = next;
    this.statusChanged?.();
  }

  private operationTail: Promise<void> = Promise.resolve();
  private readonly pendingRemovals = new Set<string>();

  private readonly stateStore: SearchStateStore | undefined;
  private readonly now: () => Date;
  private readonly statusChanged: (() => void) | undefined;

  constructor(
    private readonly backend: SearchBackend,
    private readonly source: SearchSource,
    private readonly log: LogWriter,
    options: ManagedTranscriptSearchOptions = {},
  ) {
    this.stateStore = options.stateStore;
    this.now = options.now ?? (() => new Date());
    this.statusChanged = options.statusChanged;
  }

  status(): SearchStatus {
    return { ...this.currentStatus };
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      this.setState('starting');
      const stored = await this.stateStore?.load().catch(() => null);
      this.currentStatus = { ...this.currentStatus, lastRebuiltAt: stored?.lastRebuiltAt ?? null };
      const removed = [...this.pendingRemovals];
      const wanted = await this.source.versions();
      const held = await this.backend.versions();
      if (held.length === 0 && wanted.length > 0) await this.rebuildFrom(wanted);
      else await this.catchUp(wanted, held);
      for (const id of removed) this.pendingRemovals.delete(id);
      this.currentStatus = {
        state: 'ready',
        indexedDocuments: await this.backend.count(),
        lastRebuiltAt: this.currentStatus.lastRebuiltAt,
      };
    }, '無法啟動搜尋索引。');
  }

  rebuild(): Promise<void> {
    return this.enqueue(async () => {
      const removed = [...this.pendingRemovals];
      await this.rebuildFrom(await this.source.versions());
      for (const id of removed) this.pendingRemovals.delete(id);
      this.currentStatus = {
        state: 'ready',
        indexedDocuments: await this.backend.count(),
        lastRebuiltAt: this.currentStatus.lastRebuiltAt,
      };
    }, '無法重建搜尋索引。');
  }

  index(document: SavedDocument): Promise<void> {
    return this.enqueue(async () => {
      this.setState('updating');
      await this.backend.upsert([document]);
      this.pendingRemovals.delete(document.id);
      await this.flushRemovals().catch(() => undefined);
      this.currentStatus = {
        state: 'ready',
        indexedDocuments: await this.backend.count(),
        lastRebuiltAt: this.currentStatus.lastRebuiltAt,
      };
    }, '無法更新搜尋索引。');
  }

  remove(id: string): Promise<void> {
    this.pendingRemovals.add(id);
    if (this.pendingRemovals.size > MAX_PENDING_REMOVALS) {
      return this.enqueue(async () => {
        const removed = [...this.pendingRemovals];
        await this.rebuildFrom(await this.source.versions());
        for (const id of removed) this.pendingRemovals.delete(id);
        this.currentStatus = {
          state: 'ready',
          indexedDocuments: await this.backend.count(),
          lastRebuiltAt: this.currentStatus.lastRebuiltAt,
        };
      }, '無法重建搜尋索引。');
    }
    const run = this.operationTail.then(async () => {
      await this.flushRemovals();
      if (this.currentStatus.state === 'ready') {
        this.currentStatus = { ...this.currentStatus, indexedDocuments: await this.backend.count().catch(() => this.currentStatus.indexedDocuments) };
      }
    });
    this.operationTail = run.catch(() => undefined);
    return run;
  }

  async search(query: SearchQuery): Promise<SearchResponse> {
    if (this.currentStatus.state !== 'ready' || this.pendingRemovals.size > MAX_PENDING_REMOVALS) {
      throw new CollectorError(
        'search_unavailable',
        this.currentStatus.message ?? '搜尋索引尚未就緒。',
      );
    }
    try {
      return await this.backend.search(query, [...this.pendingRemovals]);
    } catch (error) {
      this.currentStatus = {
        ...this.currentStatus,
        state: 'error',
        message: '無法查詢搜尋索引。',
      };
      throw new CollectorError(
        'search_unavailable',
        '無法查詢搜尋索引。',
        { cause: error },
      );
    }
  }

  private async flushRemovals(): Promise<void> {
    if (this.pendingRemovals.size === 0) return;
    const ids = [...this.pendingRemovals];
    await this.backend.remove(ids);
    for (const id of ids) this.pendingRemovals.delete(id);
  }

  private async catchUp(wanted: readonly DocumentVersion[], held: readonly DocumentVersion[]): Promise<void> {
    const heldHashes = new Map(held.map(({ id, hash }) => [id, hash]));
    const wantedIds = new Set(wanted.map(({ id }) => id));
    await this.backend.remove(held.filter(({ id }) => !wantedIds.has(id)).map(({ id }) => id));
    await this.send(wanted.filter(({ id, hash }) => heldHashes.get(id) !== hash).map(({ id }) => id));
  }

  private async send(ids: readonly string[]): Promise<void> {
    for (let start = 0; start < ids.length; start += READ_BATCH) {
      const documents = await Promise.all(ids.slice(start, start + READ_BATCH).map((id) => this.source.read(id)));
      await this.backend.upsert(documents.filter((document): document is SavedDocument => document !== null));
    }
  }

  private async rebuildFrom(versions: readonly DocumentVersion[]): Promise<void> {
    this.setState('rebuilding');
    await this.backend.clear();
    await this.send(versions.map(({ id }) => id));
    const lastRebuiltAt = this.now().toISOString();
    this.currentStatus = { ...this.currentStatus, lastRebuiltAt };
    await this.stateStore?.save({ lastRebuiltAt }).catch((error: unknown) => {
      this.log.write({ level: 'warn', source: 'search', message: 'Unable to record the search rebuild time', error });
    });
  }

  private enqueue(work: () => Promise<void>, errorMessage: string): Promise<void> {
    const run = this.operationTail.then(work, work).catch((error: unknown) => {
      this.currentStatus = {
        ...this.currentStatus,
        state: 'error',
        message: errorMessage,
      };
      throw error;
    });
    this.operationTail = run.catch(() => undefined);
    return run;
  }

  private setState(state: SearchState): void {
    const { message: _message, ...status } = this.currentStatus;
    this.currentStatus = { ...status, state };
  }
}

export class UnavailableTranscriptSearch implements TranscriptSearch {
  private readonly currentStatus: SearchStatus;

  constructor(message: string) {
    this.currentStatus = {
      state: 'unavailable',
      indexedDocuments: 0,
      lastRebuiltAt: null,
      message,
    };
  }

  status(): SearchStatus {
    return { ...this.currentStatus };
  }

  async index(): Promise<void> {
    throw new CollectorError('search_unavailable', this.currentStatus.message ?? '搜尋服務無法使用。');
  }

  async remove(): Promise<void> {
    throw new CollectorError('search_unavailable', this.currentStatus.message ?? '搜尋服務無法使用。');
  }

  async search(): Promise<SearchResponse> {
    throw new CollectorError('search_unavailable', this.currentStatus.message ?? '搜尋服務無法使用。');
  }

  async rebuild(): Promise<void> {
    throw new CollectorError('search_unavailable', this.currentStatus.message ?? '搜尋服務無法使用。');
  }
}
