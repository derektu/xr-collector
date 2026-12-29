// Broken, a failed Vault import leaves staging directories behind or writes partial files into the target folder.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importNewVault, removeImportStaging, stageImport } from '../../../../src/domain/vault/exchange/vault-import.js';
import type { FileChanges } from '../../../../src/domain/vault/exchange/vault-merge.js';
import type { PackageReader } from '../../../../src/domain/vault/exchange/vault-package.js';
import { recordingLog } from '../../../support/log.js';
import { packageOf } from '../../../support/package-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function fakeReader(extract: (file: string, target: string) => Promise<void>): PackageReader {
  return {
    digest: '0'.repeat(64),
    manifest: { format: 'xr-collector-package', formatVersion: 1, files: [] },
    has: () => true,
    paths: () => [],
    read: async () => Buffer.alloc(0),
    extract,
    close: () => undefined,
  };
}

const VALID_SCHEDULE = JSON.stringify({ version: 2, enabled: false });

describe('stageImport', () => {
  it('removes the staging folder and rethrows the original error when extracting fails mid-way', async () => {
    const root = await tempDir('xr-vault-stage-extract-');
    const log = recordingLog();
    const extracted: string[] = [];
    const reader = fakeReader(async (file, target) => {
      extracted.push(file);
      if (file === 'second.md') throw new Error('corrupt stream');
      await writeFile(target, 'first file');
    });
    const changes: FileChanges = new Map([
      ['first.md', { incoming: 'first.md' }],
      ['second.md', { incoming: 'second.md' }],
    ]);

    await expect(stageImport(root, PRODUCT_SOURCES, reader, changes, log)).rejects.toThrow('corrupt stream');
    expect(extracted).toEqual(['first.md', 'second.md']);
    expect(await readdir(root)).toEqual([]);
    expect(log.records).toEqual([]);
  });
});

describe('removeImportStaging', () => {
  it('removes all leftover staging folders while leaving unrelated entries untouched', async () => {
    const root = await tempDir('xr-vault-cleanup-');
    const log = recordingLog();
    await mkdir(path.join(root, '.xr-collector-import-one'));
    await writeFile(path.join(root, '.xr-collector-import-one', '0'), 'temp');
    await mkdir(path.join(root, '.xr-collector-import-two'));
    await mkdir(path.join(root, 'settings'));
    await writeFile(path.join(root, 'keep.txt'), 'keep');

    await removeImportStaging(root, log);

    expect((await readdir(root)).sort()).toEqual(['keep.txt', 'settings']);
    expect(log.records).toEqual([]);
  });
});

describe('importNewVault', () => {
  it('rejects a corrupt package without creating the target or any staging folder', async () => {
    const parent = await tempDir('xr-vault-import-open-');
    const pkg = path.join(parent, 'broken.zip');
    await writeFile(pkg, 'not-a-zip');
    const target = path.join(parent, 'new-vault');

    await expect(importNewVault({
      packageFile: pkg, folder: target, createdBy: 'test', sources: PRODUCT_SOURCES, log: recordingLog(),
    })).rejects.toMatchObject({ code: 'invalid_request' });

    expect(await readdir(parent)).toEqual(['broken.zip']);
  });

  it('imports a valid package into target and leaves no staging folder behind', async () => {
    const parent = await tempDir('xr-vault-import-ok-');
    const pkg = path.join(parent, 'export.zip');
    await writeFile(pkg, await packageOf([{ path: 'settings/schedule.json', data: VALID_SCHEDULE }]));
    const target = path.join(parent, 'new-vault');

    expect(await importNewVault({
      packageFile: pkg, folder: target, createdBy: 'test', sources: PRODUCT_SOURCES, log: recordingLog(),
    })).toBe(target);

    expect((await readdir(parent)).sort()).toEqual(['export.zip', 'new-vault']);
    expect(await readFile(path.join(target, 'settings', 'schedule.json'), 'utf8')).toBe(VALID_SCHEDULE);
  });
});
