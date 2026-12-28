// Broken on Windows, importing staged files into the Vault fails on transient file-lock EPERM/EBUSY
// errors instead of retrying through replaceFile, or fails to report missing staged files as false.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const faults = vi.hoisted(() => ({
  remainingEbusy: 0,
  failRenameWithEnoent: false,
  renameCalls: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      faults.renameCalls += 1;
      if (faults.failRenameWithEnoent) {
        faults.failRenameWithEnoent = false;
        throw Object.assign(new Error('ENOENT source vanished'), { code: 'ENOENT' });
      }
      if (faults.remainingEbusy > 0) {
        faults.remainingEbusy -= 1;
        throw Object.assign(new Error('EBUSY transient lock'), { code: 'EBUSY' });
      }
      return original.rename(...args);
    },
  };
});

const roots: string[] = [];

beforeEach(() => {
  faults.remainingEbusy = 0;
  faults.failRenameWithEnoent = false;
  faults.renameCalls = 0;
});

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('VaultFileWriter.place retry semantics', () => {
  it('retries transient EBUSY errors when placing a staged file over an existing Vault file', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-vault-files-retry-'));
    roots.push(root);
    const writer = new VaultFileWriter(root, PRODUCT_SOURCES);
    await writer.writeJson('settings/schedule.json', { version: 2, enabled: false });
    const staged = path.join(root, 'staged-schedule.json');
    await writeFile(staged, '{"version":2,"enabled":true}\n', 'utf8');
    faults.renameCalls = 0;
    faults.remainingEbusy = 2;

    const placed = await writer.place('settings/schedule.json', staged);

    expect(placed).toBe(true);
    expect(faults.renameCalls).toBe(3);
    expect(await readFile(path.join(root, 'settings', 'schedule.json'), 'utf8')).toBe('{"version":2,"enabled":true}\n');
  });

  it('returns false when the staged source file disappears before access', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-vault-files-missing-'));
    roots.push(root);
    const writer = new VaultFileWriter(root, PRODUCT_SOURCES);

    const placed = await writer.place('settings/schedule.json', path.join(root, 'missing.json'));

    expect(placed).toBe(false);
    expect(faults.renameCalls).toBe(0);
  });

  it('returns false when replaceFile throws ENOENT after access succeeds', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-vault-files-vanished-'));
    roots.push(root);
    const writer = new VaultFileWriter(root, PRODUCT_SOURCES);
    const staged = path.join(root, 'staged-schedule.json');
    await writeFile(staged, '{"version":2,"enabled":true}\n', 'utf8');
    faults.failRenameWithEnoent = true;

    const placed = await writer.place('settings/schedule.json', staged);

    expect(placed).toBe(false);
    expect(faults.renameCalls).toBe(1);
  });
});
