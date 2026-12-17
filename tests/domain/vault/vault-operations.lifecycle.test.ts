// Broken, a restart right after opening another Vault opens the previous one.
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Change } from '../../../src/shared/api/changes.js';
import type { TranscriptSearch } from '../../../src/shared/api/search-types.js';
import { openVault, type OpenedVault } from '../../../src/domain/vault/opened-vault.js';
import { createVaultDirectory } from '../../../src/domain/vault/vault-directory.js';
import { VaultOperations } from '../../../src/domain/vault/vault-operations.js';
import { VaultSelection } from '../../../src/domain/vault/vault-selection.js';
import { cleanUp, fakeSearch, seed, temp } from '../../support/exchange-fixtures.js';
import { packageOf } from '../../support/package-fixtures.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { recordingLog } from '../../support/log.js';

const closeCurrentVaults: Array<() => void> = [];
afterEach(async () => {
  for (const close of closeCurrentVaults.splice(0)) close();
  await cleanUp();
});

interface Lifecycle {
  root: string;
  operations: VaultOperations;
  steps: string[];
  changes: Change[];
}

async function lifecycle(): Promise<Lifecycle> {
  const root = await temp('xr-lifecycle-');
  const vault = path.join(root, 'Vault');
  await createVaultDirectory(vault, 'XR Collector test', PRODUCT_SOURCES);
  await seed(vault);
  const selection = new VaultSelection(path.join(root, 'profile'));
  const selected = () => existsSync(selection.file) ? (JSON.parse(readFileSync(selection.file, 'utf8')) as { path: string }).path : null;
  const steps: string[] = [];
  const changes: Change[] = [];
  let current: { vault: OpenedVault; search: TranscriptSearch } = { vault: await openVault(vault, { sources: PRODUCT_SOURCES, log: recordingLog(), catalogData: path.join(root, 'catalog') }), search: fakeSearch(vault) };
  closeCurrentVaults.push(() => current.vault.close());
  const operations = new VaultOperations({
    log: recordingLog(),
    sources: PRODUCT_SOURCES, selection, exportFolder: path.join(root, 'exports'),
    backupFolder: path.join(root, 'backups'), createdBy: 'XR Collector test', noteChange: (change) => { changes.push(change); },
  }, {
    current: () => current,
    hold: async () => () => undefined,
    idle: async () => undefined,
    suspend: () => undefined,
    event: () => undefined,
    flushJobs: async () => undefined,
    reloadSchedule: async () => undefined,
    prepare: async (candidateRoot) => {
      const candidate = { vault: await openVault(candidateRoot, { sources: PRODUCT_SOURCES, log: recordingLog(), catalogData: path.join(root, 'catalog') }), search: fakeSearch(candidateRoot) };
      steps.push(`prepare, selection ${selected()}`);
      return {
        activate: () => {
          steps.push(`activate, selection ${selected()}`);
          const previous = current;
          current = candidate;
          return {
            root: previous.vault.root,
            settle: async () => {
              previous.vault.close();
              return { interruptedJobs: 0, resumedJobs: 0 };
            },
          };
        },
        discard: async () => candidate.vault.close(),
      };
    },
  });
  return {
    root, operations, steps, changes,
  };
}

describe('opening another Vault', () => {
  it('names the other Vault in the device selection before making it the one in use, so a restart opens the Vault in use', async () => {
    const context = await lifecycle();
    const other = path.join(context.root, 'Other');
    await createVaultDirectory(other, 'XR Collector test', PRODUCT_SOURCES);
    await context.operations.openOther(other);
    await context.operations.finished();
    expect(context.operations.status()).toMatchObject({ state: 'completed', operation: 'open', vaultPath: other });
    expect(context.steps).toEqual([`prepare, selection null`, `activate, selection ${other}`]);
  });

  it('shows the exporting machine name from the package manifest in import preview, not the local host name', async () => {
    const context = await lifecycle();
    const pkg = path.join(context.root, 'from-b.zip');
    await writeFile(pkg, await packageOf([], {
      exportedAt: '2026-11-20T08:00:00Z',
      source: { vaultId: 'vault-b', machine: 'B', folderName: 'VaultB' },
    }));
    const preview = await context.operations.previewImport(pkg);
    expect(preview.package.machine).toBe('B');
    const status = context.operations.status();
    expect(status).toMatchObject({ state: 'completed', operation: 'preview' });
    expect('result' in status).toBe(false);
    expect(context.changes).not.toContainEqual({ kind: 'vault', scope: 'contents' });
  });
});
