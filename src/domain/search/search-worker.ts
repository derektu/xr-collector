import { parentPort, workerData } from 'node:worker_threads';
import { errorMessage } from '../../shared/lib/errors.js';
import { isRecord } from '../../shared/lib/records.js';
import { SearchIndex } from './search-index.js';
import { loadSearchLexicon } from './search-lexicon.js';

export interface SearchWorkerData {
  databasePath: string;
  lexiconPath: string;
}

export type SearchCalls = Pick<SearchIndex, 'count' | 'versions' | 'clear' | 'insert' | 'remove' | 'search' | 'close'>;
export type SearchMethod = keyof SearchCalls;
export type SearchWorkerRequest = { [M in SearchMethod]: { id: number; method: M; args: Parameters<SearchCalls[M]> } }[SearchMethod];
export type SearchWorkerReply = { id: number; value: unknown } | { id: number; error: string };
export type SearchWorkerStart = { ready: true } | { ready: false; error: string };

function parseWorkerData(value: unknown): SearchWorkerData {
  if (!isRecord(value) || typeof value.databasePath !== 'string' || typeof value.lexiconPath !== 'string') {
    throw new Error('The search worker requires databasePath and lexiconPath in workerData.');
  }
  return { databasePath: value.databasePath, lexiconPath: value.lexiconPath };
}

if (!parentPort) throw new Error('The search worker must run in a worker thread with a parentPort.');
const port = parentPort;
const { databasePath, lexiconPath } = parseWorkerData(workerData);
const index = await openIndex();

if (index) {
  port.on('message', (request: SearchWorkerRequest) => {
    try {
      port.postMessage({ id: request.id, value: handle(index, request) } satisfies SearchWorkerReply);
    } catch (error) {
      port.postMessage({ id: request.id, error: errorMessage(error) } satisfies SearchWorkerReply);
    }
    if (request.method === 'close') port.close();
  });
}

async function openIndex(): Promise<SearchIndex | null> {
  try {
    const opened = SearchIndex.open(databasePath, await loadSearchLexicon(lexiconPath));
    port.postMessage({ ready: true } satisfies SearchWorkerStart);
    return opened;
  } catch (error) {
    port.postMessage({ ready: false, error: errorMessage(error) } satisfies SearchWorkerStart);
    port.close();
    return null;
  }
}

function handle(index: SearchIndex, request: SearchWorkerRequest): unknown {
  switch (request.method) {
    case 'count': return index.count();
    case 'versions': return index.versions();
    case 'clear': return index.clear();
    case 'insert': return index.insert(...request.args);
    case 'remove': return index.remove(...request.args);
    case 'search': return index.search(...request.args);
    case 'close': return index.close();
  }
}
