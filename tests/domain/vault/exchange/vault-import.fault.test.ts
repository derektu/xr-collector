// Broken, a failed Vault import swallows the original error when staging cleanup fails, or leaks an open package reader.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importNewVault, removeImportStaging, stageImport } from '../../../../src/domain/vault/exchange/vault-import.js';
import type { FileChanges } from '../../../../src/domain/vault/exchange/vault-merge.js';
import type { PackageReader } from '../../../../src/domain/vault/exchange/vault-package.js';
import { recordingLog } from '../../../support/log.js';
import { packageOf } from '../../../support/package-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const faults = vi.hoisted(() => ({
  failRm: null as ((target: string) => Error | null) | null,
  failExtract: null as (() => Error | null) | null,
  openedReaders: 0,
  closedReaders: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rm: async (...args: Parameters<typeof original.rm>) => {
      const failure = faults.failRm?.(String(args[0]));
      if (failure) throw failure;
      return original.rm(...args);
    },
  };
});

vi.mock('../../../../src/domain/vault/exchange/vault-package.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../src/domain/vault/exchange/vault-package.js')>();
  return {
    ...original,
    openPackage: async (...args: Parameters<typeof original.openPackage>) => {
      const reader = await original.openPackage(...args);
      faults.openedReaders += 1;
      let closed = false;
      return {
        ...reader,
        async extract(file: string, target: string) {
          const failure = faults.failExtract?.();
          if (failure) throw failure;
          return reader.extract(file, target);
        },
        close() {
          if (!closed) {
            closed = true;
            faults.closedReaders += 1;
          }
          reader.close();
        },
      };
    },
  };
});

const roots: string[] = [];

function resetFaults(): void {
  faults.failRm = null;
  faults.failExtract = null;
  faults.openedReaders = 0;
  faults.closedReaders = 0;
}

beforeEach(resetFaults);

afterEach(async () => {
  resetFaults();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

describe('vault-import fault handling', () => {
  it('logs staging cleanup failure without swallowing the original extraction error', async () => {
    const root = await tempDir('xr-vault-stage-rm-fail-');
    const log = recordingLog();
    const reader: PackageReader = {
      digest: '0'.repeat(64),
      manifest: { format: 'xr-collector-package', formatVersion: 1, files: [] },
      has: () => true,
      paths: () => [],
      read: async () => Buffer.alloc(0),
      extract: async () => { throw new Error('extract boom'); },
      close: () => undefined,
    };
    faults.failRm = (target) => target.includes('.xr-collector-import-') ? new Error('EPERM cleanup denied') : null;
    const changes: FileChanges = new Map([['first.md', { incoming: 'first.md' }]]);

    await expect(stageImport(root, PRODUCT_SOURCES, reader, changes, log)).rejects.toThrow('extract boom');
    expect(log.records).toContainEqual(expect.objectContaining({
      level: 'error', source: 'vault', message: 'Removing an import staging folder failed',
    }));
  });

  it('logs a staging removal error and continues removing the remaining staging folders', async () => {
    const root = await tempDir('xr-vault-cleanup-partial-');
    const log = recordingLog();
    await mkdir(path.join(root, '.xr-collector-import-a'));
    await mkdir(path.join(root, '.xr-collector-import-b'));
    await mkdir(path.join(root, '.xr-collector-import-c'));
    faults.failRm = (target) => target.endsWith('.xr-collector-import-b') ? new Error('EBUSY locked') : null;

    await removeImportStaging(root, log);

    expect(await readdir(root)).toEqual(['.xr-collector-import-b']);
    expect(log.records).toEqual([expect.objectContaining({
      level: 'error', source: 'vault', message: 'Removing an import staging folder failed',
    })]);
  });

  it.each([
    ['validation fails', '{"version":999}', false, { code: 'invalid_request' }],
    ['unpacking fails', JSON.stringify({ version: 2, enabled: false }), true, /ENOSPC unpack failed/u],
  ] as const)('cleans staging and closes the package reader when importNewVault %s', async (_label, scheduleJson, failExtract, expectedError) => {
    const parent = await tempDir('xr-vault-import-fault-');
    const pkg = path.join(parent, 'export.zip');
    await writeFile(pkg, await packageOf([{ path: 'settings/schedule.json', data: scheduleJson }]));
    if (failExtract) faults.failExtract = () => new Error('ENOSPC unpack failed');

    const promise = importNewVault({
      packageFile: pkg, folder: path.join(parent, 'new-vault'), createdBy: 'test', sources: PRODUCT_SOURCES, log: recordingLog(),
    });
    if (expectedError instanceof RegExp) await expect(promise).rejects.toThrow(expectedError);
    else await expect(promise).rejects.toMatchObject(expectedError);

    expect(await readdir(parent)).toEqual(['export.zip']);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });
});
