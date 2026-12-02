import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { LogWriter } from '../../../shared/log/log-types.js';
import { DocumentCatalog } from './document-catalog.js';

export const CATALOG_VERSION = 1;

function vaultPrefix(catalogData: string, vaultRoot: string): string {
  return `${path.resolve(catalogData)}-${createHash('sha256').update(vaultRoot).digest('hex').slice(0, 16)}`;
}

export function catalogFile(catalogData: string, vaultRoot: string): string {
  return `${vaultPrefix(catalogData, vaultRoot)}-v${CATALOG_VERSION}.sqlite`;
}

export async function openCatalogFile(options: { catalogData: string; vaultRoot: string; log: LogWriter }): Promise<DocumentCatalog> {
  const file = catalogFile(options.catalogData, options.vaultRoot);
  const prefix = vaultPrefix(options.catalogData, options.vaultRoot);
  const directory = path.dirname(prefix);
  const ownFiles = new Set(databaseFiles(file).map((entry) => path.basename(entry)));
  await mkdir(directory, { recursive: true });
  const others = (await readdir(directory))
    .filter((name) => !ownFiles.has(name) && name.startsWith(`${path.basename(prefix)}-`))
    .map((name) => path.join(directory, name));
  try {
    for (const target of others) await rm(target, { recursive: true, force: true });
  } catch (error) {
    options.log.write({ level: 'warn', source: 'vault', message: 'Unable to delete the document catalog of other versions', error });
  }
  try {
    return DocumentCatalog.open(file);
  } catch (error) {
    options.log.write({ level: 'warn', source: 'vault', message: 'The document catalog could not be opened; it is rebuilt from the Vault', error });
    for (const entry of databaseFiles(file)) await rm(entry, { force: true });
    return DocumentCatalog.open(file);
  }
}

function databaseFiles(file: string): string[] {
  return [file, `${file}-wal`, `${file}-shm`];
}
