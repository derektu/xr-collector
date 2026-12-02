import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { SavedDocument } from '../../shared/documents/document-types.js';
import type { SearchQuery, SearchResponse } from '../../shared/api/search-types.js';
import type { SearchBackend } from './managed-transcript-search.js';
import type { SearchCalls, SearchMethod, SearchWorkerData, SearchWorkerReply, SearchWorkerRequest, SearchWorkerStart } from './search-worker.js';

const BATCH_CHARACTERS = 4_000_000;
const BATCH_DOCUMENTS = 500;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class SqliteSearchBackend implements SearchBackend {
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private failure: Error | null = null;

  private constructor(private readonly worker: Worker) {
    worker.on('message', (reply: SearchWorkerReply) => {
      const pending = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if ('error' in reply) pending?.reject(new Error(reply.error));
      else pending?.resolve(reply.value);
    });
    worker.on('error', (error) => this.fail(error));
    worker.on('exit', (code) => this.fail(new Error(`The search worker exited with code ${code}.`)));
  }

  static async open(options: SearchWorkerData): Promise<SqliteSearchBackend> {
    const runningFromSource = new URL(import.meta.url).pathname.endsWith('.ts');
    const worker = new Worker(new URL(runningFromSource ? './search-worker.ts' : './search-worker.js', import.meta.url), {
      workerData: options,
      ...(runningFromSource ? { execArgv: ['--import', 'tsx'] } : {}),
    });
    const [started] = await once(worker, 'message') as [SearchWorkerStart];
    if (!started.ready) {
      await worker.terminate();
      throw new Error(started.error);
    }
    return new SqliteSearchBackend(worker);
  }

  count(): Promise<number> {
    return this.call('count');
  }

  async isCurrent(documents: SavedDocument[]): Promise<boolean> {
    let current = 0;
    for (const batch of batches(documents)) current += await this.call('countCurrent', batch);
    return current === documents.length && await this.count() === documents.length;
  }

  async replaceAll(documents: SavedDocument[]): Promise<void> {
    await this.call('clear');
    for (const batch of batches(documents)) await this.call('insert', batch);
  }

  upsert(document: SavedDocument): Promise<void> {
    return this.call('insert', [document]);
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length > 0) await this.call('remove', ids);
  }

  search(query: SearchQuery, excludeIds: string[] = []): Promise<SearchResponse> {
    return this.call('search', query, excludeIds);
  }

  async close(): Promise<void> {
    await this.call('close').catch(() => undefined);
    await this.worker.terminate();
  }

  private call<M extends SearchMethod>(method: M, ...args: Parameters<SearchCalls[M]>): Promise<ReturnType<SearchCalls[M]>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ id, method, args } as SearchWorkerRequest);
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const pending of this.pending.values()) pending.reject(this.failure);
    this.pending.clear();
  }
}

function* batches(documents: SavedDocument[]): Generator<SavedDocument[]> {
  let batch: SavedDocument[] = [];
  let characters = 0;
  for (const document of documents) {
    batch.push(document);
    characters += document.bodyMarkdown.length;
    if (characters >= BATCH_CHARACTERS || batch.length >= BATCH_DOCUMENTS) {
      yield batch;
      batch = [];
      characters = 0;
    }
  }
  if (batch.length > 0) yield batch;
}
