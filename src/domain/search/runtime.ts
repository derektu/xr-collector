import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import {
  ManagedTranscriptSearch,
  UnavailableTranscriptSearch,
  type SearchSource,
  type SearchStateStore,
} from './managed-transcript-search.js';
import { prepareSearchData } from './search-projection.js';
import { SqliteSearchBackend } from './sqlite-search-backend.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { replaceFile } from '../../shared/lib/json-file.js';
import { limitText, redact } from '../../shared/lib/redact.js';
import type { LogWriter } from '../../shared/log/log-types.js';

interface StartSearchRuntimeOptions {
  vault: SearchSource;
  lexiconPath: string;
  searchData: string;
  vaultRoot: string;
  log: LogWriter;
  statusChanged?: () => void;
}

export interface SearchRuntime {
  search: TranscriptSearch;
  /** Settles when the search has caught up with the Vault after opening; rejects when it could not start. */
  ready(): Promise<void>;
  close(): Promise<void>;
}

export async function startSearchRuntime(
  options: StartSearchRuntimeOptions,
): Promise<SearchRuntime> {
  try {
    const files = await prepareSearchData(options);
    const backend = await SqliteSearchBackend.open({ databasePath: files.database, lexiconPath: options.lexiconPath });
    const search = new ManagedTranscriptSearch(
      backend,
      options.vault,
      options.log,
      {
        stateStore: fileSearchStateStore(files.state),
        ...(options.statusChanged ? { statusChanged: options.statusChanged } : {}),
      },
    );
    const starting = search.start();
    const started = starting.catch(() => undefined);
    return {
      search,
      ready: () => starting,
      async close() {
        await started;
        await backend.close();
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    options.log.write({ level: 'error', source: 'search', message: `Search engine failed to start: ${limitText(redact(detail), 500, 'head')}` });
    return {
      search: new UnavailableTranscriptSearch('無法啟動搜尋引擎。'),
      ready: () => Promise.reject(new CollectorError('search_unavailable', '無法啟動搜尋引擎。')),
      close: async () => undefined,
    };
  }
}

export function fileSearchStateStore(filePath: string): SearchStateStore {
  return {
    async load() {
      try {
        const value = JSON.parse(await readFile(filePath, 'utf8')) as { lastRebuiltAt?: unknown };
        return { lastRebuiltAt: typeof value.lastRebuiltAt === 'string' ? value.lastRebuiltAt : null };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lastRebuiltAt: null };
        throw error;
      }
    },
    async save(state) {
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(state), 'utf8');
      await replaceFile(temporary, filePath);
    },
  };
}
