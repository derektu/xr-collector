import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { LogWriter } from '../../shared/log/log-types.js';

export const SEARCH_INDEX_VERSION = 2;

export interface SearchDataFiles {
  database: string;
  state: string;
}

function vaultPrefix(searchData: string, vaultRoot: string): string {
  return `${path.resolve(searchData)}-${createHash('sha256').update(vaultRoot).digest('hex').slice(0, 16)}`;
}

export function searchDataFiles(searchData: string, vaultRoot: string): SearchDataFiles {
  const base = `${vaultPrefix(searchData, vaultRoot)}-v${SEARCH_INDEX_VERSION}`;
  return { database: `${base}.sqlite`, state: `${base}-state.json` };
}

export async function prepareSearchData(options: { searchData: string; vaultRoot: string; log: LogWriter }): Promise<SearchDataFiles> {
  const files = searchDataFiles(options.searchData, options.vaultRoot);
  const prefix = vaultPrefix(options.searchData, options.vaultRoot);
  const current = new Set([files.database, `${files.database}-wal`, `${files.database}-shm`, files.state].map((entry) => path.basename(entry)));
  const prefixName = path.basename(prefix);
  const directory = path.dirname(prefix);
  await mkdir(directory, { recursive: true });
  const others = (await readdir(directory))
    .filter((name) => !current.has(name) && name.startsWith(`${prefixName}-`))
    .map((name) => path.join(directory, name));
  try {
    for (const target of others) await rm(target, { recursive: true, force: true });
  } catch (error) {
    options.log.write({ level: 'warn', source: 'search', message: 'Unable to delete the search data of other index versions', error });
  }
  return files;
}
