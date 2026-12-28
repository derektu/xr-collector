// Broken, a failed Vault import leaves staging directories behind, hides the original error, or leaks open package files.
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importNewVault, removeImportStaging, stageImport } from '../../../../src/domain/vault/exchange/vault-import.js';
import type { FileChanges } from '../../../../src/domain/vault/exchange/vault-merge.js';
import type { PackageReader } from '../../../../src/domain/vault/exchange/vault-package.js';
import { VAULT_MARKER } from '../../../../src/domain/vault/vault-directory.js';
import { recordingLog } from '../../../support/log.js';
import { packageOf } from '../../../support/package-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const faults = vi.hoisted(() => ({
  failMkdir: null as ((target: string) => Error | null) | null,
  failWriteFile: null as ((target: string) => Error | null) | null,
  failRename: null as ((from: string, to: string) => Error | null) | null,
  failRm: null as ((target: string) => Error | null) | null,
  failExtract: null as ((file: string, target: string) => Error | null) | null,
  openedReaders: 0,
  closedReaders: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    mkdir: async (...args: Parameters<typeof original.mkdir>) => {
      const failure = faults.failMkdir?.(String(args[0]));
      if (failure) throw failure;
      return original.mkdir(...args);
    },
    writeFile: async (...args: Parameters<typeof original.writeFile>) => {
      const failure = faults.failWriteFile?.(String(args[0]));
      if (failure) throw failure;
      return original.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof original.rename>) => {
      const failure = faults.failRename?.(String(args[0]), String(args[1]));
      if (failure) throw failure;
      return original.rename(...args);
    },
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
          const failure = faults.failExtract?.(file, target);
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
  faults.failMkdir = null;
  faults.failWriteFile = null;
  faults.failRename = null;
  faults.failRm = null;
  faults.failExtract = null;
  faults.openedReaders = 0;
  faults.closedReaders = 0;
}

beforeEach(() => {
  resetFaults();
});

afterEach(async () => {
  resetFaults();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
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
  it('propagates staging directory creation failure without leaving staging folders behind', async () => {
    const root = await tempDir('xr-vault-stage-mkdir-');
    const log = recordingLog();
    faults.failMkdir = (target) => target.includes('.xr-collector-import-') ? new Error('EACCES mkdir failed') : null;
    const changes: FileChanges = new Map([['settings/schedule.json', { bytes: Buffer.from(VALID_SCHEDULE) }]]);

    await expect(stageImport(root, PRODUCT_SOURCES, fakeReader(async () => undefined), changes, log))
      .rejects.toThrow('EACCES mkdir failed');
    expect(await readdir(root)).toEqual([]);
    expect(log.records).toEqual([]);
  });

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

  it('logs cleanup failure without swallowing the original extraction error when removing staging fails', async () => {
    const root = await tempDir('xr-vault-stage-rm-fail-');
    const log = recordingLog();
    const reader = fakeReader(async () => {
      throw new Error('extract boom');
    });
    faults.failRm = (target) => target.includes('.xr-collector-import-') ? new Error('EPERM cleanup denied') : null;
    const changes: FileChanges = new Map([['first.md', { incoming: 'first.md' }]]);

    await expect(stageImport(root, PRODUCT_SOURCES, reader, changes, log)).rejects.toThrow('extract boom');
    expect(log.records).toContainEqual(expect.objectContaining({
      level: 'error',
      source: 'vault',
      message: 'Removing an import staging folder failed',
    }));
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

  it('logs an error for a staging folder that fails to delete and still removes the others', async () => {
    const root = await tempDir('xr-vault-cleanup-partial-');
    const log = recordingLog();
    await mkdir(path.join(root, '.xr-collector-import-a'));
    await mkdir(path.join(root, '.xr-collector-import-b'));
    await mkdir(path.join(root, '.xr-collector-import-c'));
    faults.failRm = (target) => target.endsWith('.xr-collector-import-b') ? new Error('EBUSY locked') : null;

    await removeImportStaging(root, log);

    expect(await readdir(root)).toEqual(['.xr-collector-import-b']);
    expect(log.records).toEqual([expect.objectContaining({
      level: 'error',
      source: 'vault',
      message: 'Removing an import staging folder failed',
    })]);
  });
});

describe('importNewVault', () => {
  async function writeValidPackage(dir: string): Promise<string> {
    const file = path.join(dir, 'export.zip');
    await writeFile(file, await packageOf([{ path: 'settings/schedule.json', data: VALID_SCHEDULE }]));
    return file;
  }

  it('rejects a corrupt package without creating the target or any staging folder', async () => {
    const parent = await tempDir('xr-vault-import-open-');
    const pkg = path.join(parent, 'broken.zip');
    await writeFile(pkg, 'not-a-zip');
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toMatchObject({ code: 'invalid_request' });

    expect(await readdir(parent)).toEqual(['broken.zip']);
    expect(faults.openedReaders).toBe(0);
    expect(faults.closedReaders).toBe(0);
  });

  it('closes the reader and leaves no staging folder when package validation fails', async () => {
    const parent = await tempDir('xr-vault-import-validate-');
    const pkg = path.join(parent, 'invalid-content.zip');
    await writeFile(pkg, await packageOf([{ path: 'settings/schedule.json', data: '{"version":999}' }]));
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toMatchObject({ code: 'invalid_request' });

    expect(await readdir(parent)).toEqual(['invalid-content.zip']);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('cleans up the staging folder and closes the reader when unpacking fails', async () => {
    const parent = await tempDir('xr-vault-import-unpack-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();
    faults.failExtract = () => new Error('ENOSPC unpack failed');

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toThrow('ENOSPC unpack failed');

    expect(await readdir(parent)).toEqual(['export.zip']);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('cleans up the staging folder and closes the reader when writing the Vault marker fails', async () => {
    const parent = await tempDir('xr-vault-import-marker-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();
    faults.failWriteFile = (file) => file.includes(VAULT_MARKER) ? new Error('EIO marker write failed') : null;

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toThrow('EIO marker write failed');

    expect(await readdir(parent)).toEqual(['export.zip']);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('cleans up the staging folder and closes the reader when renaming staging to target fails', async () => {
    const parent = await tempDir('xr-vault-import-rename-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();
    faults.failRename = (from) => from.includes('.importing-') ? new Error('EXDEV rename failed') : null;

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toThrow('EXDEV rename failed');

    expect(await readdir(parent)).toEqual(['export.zip']);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('retries transient EBUSY errors when renaming staging to target', async () => {
    const parent = await tempDir('xr-vault-import-retry-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();
    let attempts = 0;
    faults.failRename = (from) => {
      if (!from.includes('.importing-')) return null;
      attempts += 1;
      return attempts <= 2 ? Object.assign(new Error('EBUSY transient lock'), { code: 'EBUSY' }) : null;
    };

    expect(await importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).toBe(target);

    expect(attempts).toBe(3);
    expect((await readdir(parent)).sort()).toEqual(['export.zip', 'new-vault']);
    expect(await readFile(path.join(target, 'settings', 'schedule.json'), 'utf8')).toBe(VALID_SCHEDULE);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('fails immediately without retrying when target already exists as a directory and rename throws EPERM', async () => {
    const parent = await tempDir('xr-vault-import-dir-collision-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();
    let attempts = 0;
    faults.failRename = (from, to) => {
      if (!from.includes('.importing-')) return null;
      attempts += 1;
      mkdirSync(target, { recursive: true });
      return Object.assign(new Error(`EPERM existing dir ${to}`), { code: 'EPERM' });
    };

    await expect(importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).rejects.toMatchObject({ code: 'EPERM' });

    expect(attempts).toBe(1);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });

  it('imports a valid package into target, closes the reader, and leaves no staging folder behind', async () => {
    const parent = await tempDir('xr-vault-import-ok-');
    const pkg = await writeValidPackage(parent);
    const target = path.join(parent, 'new-vault');
    const log = recordingLog();

    expect(await importNewVault({
      packageFile: pkg,
      folder: target,
      createdBy: 'test',
      sources: PRODUCT_SOURCES,
      log,
    })).toBe(target);

    expect((await readdir(parent)).sort()).toEqual(['export.zip', 'new-vault']);
    expect(await readFile(path.join(target, 'settings', 'schedule.json'), 'utf8')).toBe(VALID_SCHEDULE);
    expect(faults.openedReaders).toBe(1);
    expect(faults.closedReaders).toBe(1);
  });
});
