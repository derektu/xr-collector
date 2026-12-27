// Guards the user: real worker fixture that holds an insert on Atomics.wait so tests prove indexing stays off the main thread without racing.
import { parentPort, workerData } from 'node:worker_threads';
import { SearchIndex } from '../../../../src/domain/search/search-index.js';
import { loadSearchLexicon } from '../../../../src/domain/search/search-lexicon.js';
import type { SearchWorkerData, SearchWorkerReply, SearchWorkerRequest, SearchWorkerStart } from '../../../../src/domain/search/search-worker.js';

interface GatedWorkerData extends SearchWorkerData {
  gate: SharedArrayBuffer;
}

if (!parentPort) throw new Error('The gated search worker must run in a worker thread with a parentPort.');
const port = parentPort;
const { databasePath, lexiconPath, gate } = workerData as GatedWorkerData;
const control = new Int32Array(gate);

try {
  const index = SearchIndex.open(databasePath, await loadSearchLexicon(lexiconPath));
  port.postMessage({ ready: true } satisfies SearchWorkerStart);
  port.on('message', (request: SearchWorkerRequest) => {
    if (request.method === 'insert') {
      Atomics.store(control, 0, 1);
      Atomics.notify(control, 0);
      Atomics.wait(control, 1, 0);
      const action = Atomics.load(control, 1);
      if (action === 2) process.exit(1);
      if (action === 3) throw new Error('Simulated search worker crash');
    }
    try {
      const value = (() => {
        switch (request.method) {
          case 'count': return index.count();
          case 'versions': return index.versions();
          case 'clear': return index.clear();
          case 'insert': return index.insert(...request.args);
          case 'remove': return index.remove(...request.args);
          case 'search': return index.search(...request.args);
          case 'close': return index.close();
        }
      })();
      port.postMessage({ id: request.id, value } satisfies SearchWorkerReply);
    } catch (error) {
      port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies SearchWorkerReply);
    }
    if (request.method === 'close') port.close();
  });
} catch (error) {
  port.postMessage({ ready: false, error: error instanceof Error ? error.message : String(error) } satisfies SearchWorkerStart);
  port.close();
}
