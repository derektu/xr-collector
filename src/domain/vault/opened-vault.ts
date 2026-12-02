import type { TranscriptSearch } from '../../shared/api/search-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import { Collector, type CollectorOptions } from './documents/collector.js';
import { MarkdownVault } from './documents/markdown-vault.js';
import { readVaultId } from './vault-directory.js';
import { VaultFileWriter } from './vault-files.js';
import { removeImportStaging } from './exchange/vault-import.js';
import { openCatalogFile } from './documents/catalog-file.js';
import type { LogWriter } from '../../shared/log/log-types.js';

export interface OpenedVault {
  readonly root: string;
  readonly vaultId: string;
  readonly files: VaultFileWriter;
  readonly documents: MarkdownVault;
  collector(search: TranscriptSearch, options: Omit<CollectorOptions, 'log'>): Collector;
  /** Closes the document catalog; the Vault's documents are not used afterwards. */
  close(): void;
}

export interface OpenVaultOptions {
  sources: SourceRegistry;
  log: LogWriter;
  /** Where the device keeps document catalogs: each Vault's catalog is a file named from this path and the Vault's path. */
  catalogData: string;
}

/**
 * Opens the Vault at `root` and starts bringing its document catalog in line with the document files
 * without waiting for it; catalog queries wait until that scan finishes, and a failed scan fails them
 * with `vault_invalid` and is tried again at the next query.
 */
export async function openVault(root: string, options: OpenVaultOptions): Promise<OpenedVault> {
  const { sources, log } = options;
  const vaultId = await readVaultId(root);
  if (!vaultId) throw new CollectorError('vault_invalid', '知識庫標記檔沒有識別碼，不是目前支援的知識庫格式，無法開啟。');
  await removeImportStaging(root, log);
  const files = new VaultFileWriter(root, sources);
  const catalog = await openCatalogFile({ catalogData: options.catalogData, vaultRoot: root, log });
  const documents = new MarkdownVault(files, { catalog });
  documents.rescan().catch((error: unknown) => log.write({ level: 'error', source: 'vault', message: 'Document catalog scan failed', error }));
  return {
    root, vaultId, files, documents,
    collector: (search, collectorOptions) => new Collector(documents, search, { ...collectorOptions, log }),
    close: () => documents.close(),
  };
}
