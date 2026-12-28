// Guards the developer, not the user.
// Broken on Windows, packaging, runtime installation, dev records, and verify flows fail on
// transient EPERM/EBUSY errors, leave targets missing after a failed placement, or waste the retry
// window on directory targets.
import { createHash } from 'node:crypto';
import { linkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileSha256, renameRetry, writeJsonAtomic } from '../../../scripts/lib/file-ops.mjs';
import { itOnPosix } from '../../support/platform.js';

type RenameOverride = (
  oldPath: string,
  newPath: string,
  realRename: (from: string, to: string) => Promise<void>,
) => Promise<void>;

const fsHooks = vi.hoisted(() => ({
  renameOverride: null as RenameOverride | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (fsHooks.renameOverride) {
        return fsHooks.renameOverride(
          String(args[0]),
          String(args[1]),
          (from, to) => original.rename(from, to),
        );
      }
      return original.rename(...args);
    },
  };
});

const dirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  fsHooks.renameOverride = null;
});

afterEach(async () => {
  fsHooks.renameOverride = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('renameRetry on Windows', () => {
  it('replaces an open regular file by moving the target aside and removing it when direct rename fails with EPERM', async () => {
    const dir = await makeTemp('xr-file-ops-aside-');
    const from = path.join(dir, 'state.json.tmp');
    const to = path.join(dir, 'state.json');
    await writeFile(to, '{"old":true}');
    await writeFile(from, '{"new":true}');

    let movedAside = false;
    fsHooks.renameOverride = async (oldPath, newPath, realRename) => {
      if (oldPath === from && newPath === to && !movedAside) {
        throw Object.assign(new Error('EPERM held with delete sharing'), { code: 'EPERM' });
      }
      if (oldPath === to && newPath.endsWith('.replacing.tmp')) movedAside = true;
      await realRename(oldPath, newPath);
    };

    await renameRetry(from, to, { windows: true });

    expect(movedAside).toBe(true);
    expect(await readFile(to, 'utf8')).toBe('{"new":true}');
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it('restores the moved-aside target when placing the new file fails, then retries direct rename without moving aside again', async () => {
    const dir = await makeTemp('xr-file-ops-rollback-');
    const from = path.join(dir, 'state.json.tmp');
    const to = path.join(dir, 'state.json');
    await writeFile(to, '{"old":true}');
    await writeFile(from, '{"new":true}');

    let asideMoves = 0;
    let restores = 0;
    let directAttempts = 0;
    let contentAfterRestore = '';

    fsHooks.renameOverride = async (oldPath, newPath, realRename) => {
      if (oldPath === from && newPath === to) {
        directAttempts += 1;
        if (directAttempts <= 3) throw Object.assign(new Error('EPERM source locked'), { code: 'EPERM' });
      }
      if (oldPath === to && newPath.endsWith('.replacing.tmp')) asideMoves += 1;
      await realRename(oldPath, newPath);
      if (oldPath.endsWith('.replacing.tmp') && newPath === to) {
        restores += 1;
        contentAfterRestore = await readFile(to, 'utf8');
      }
    };

    await renameRetry(from, to, { windows: true });

    expect(asideMoves).toBe(1);
    expect(restores).toBe(1);
    expect(contentAfterRestore).toBe('{"old":true}');
    expect(directAttempts).toBe(4);
    expect(await readFile(to, 'utf8')).toBe('{"new":true}');
    expect(await readdir(dir)).toEqual(['state.json']);
  });

  it('fails immediately without retrying when a retryable rename error hits an existing directory', async () => {
    const dir = await makeTemp('xr-file-ops-dir-');
    let attempts = 0;
    fsHooks.renameOverride = async () => {
      attempts += 1;
      throw Object.assign(new Error('EPERM directory target'), { code: 'EPERM' });
    };

    await expect(renameRetry('from.tmp', dir, { windows: true })).rejects.toMatchObject({ code: 'EPERM' });
    expect(attempts).toBe(1);
  });

  it('never moves the target aside when moveAside is false so concurrent readers never see the file vanish', async () => {
    const dir = await makeTemp('xr-file-ops-nomove-');
    const from = path.join(dir, 'owner.json.tmp');
    const to = path.join(dir, 'owner.json');
    const probe = path.join(dir, 'probe.tmp');
    await writeFile(to, '{"owner":"A"}');
    await writeFile(from, '{"owner":"A-next"}');
    await writeFile(probe, '{"owner":"B"}');

    let probeStolePath = false;
    let movedAsideCalls = 0;
    let directAttempts = 0;

    fsHooks.renameOverride = async (oldPath, newPath, realRename) => {
      if (oldPath === to) movedAsideCalls += 1;
      if (oldPath === from && newPath === to) {
        directAttempts += 1;
        if (directAttempts < 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      await realRename(oldPath, newPath);
      try {
        linkSync(probe, to);
        probeStolePath = true;
      } catch (error) {
        expect((error as { code?: string }).code).toBe('EEXIST');
      }
    };

    await renameRetry(from, to, { windows: true, moveAside: false });

    expect(movedAsideCalls).toBe(0);
    expect(probeStolePath).toBe(false);
    expect(await readFile(to, 'utf8')).toBe('{"owner":"A-next"}');
  });

  it('retries EBUSY until released and fails immediately on non-retryable errors', async () => {
    let busyAttempts = 0;
    fsHooks.renameOverride = async () => {
      busyAttempts += 1;
      if (busyAttempts < 3) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    };

    await renameRetry('from.tmp', 'missing-target.json', { windows: true });
    expect(busyAttempts).toBe(3);

    let fatalAttempts = 0;
    fsHooks.renameOverride = async () => {
      fatalAttempts += 1;
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };

    await expect(renameRetry('from.tmp', 'missing-target.json', { windows: true }))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fatalAttempts).toBe(1);
  });

  it('calls rename once without retrying on non-Windows platforms', async () => {
    let attempts = 0;
    fsHooks.renameOverride = async () => {
      attempts += 1;
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };

    await expect(renameRetry('from.tmp', 'target.json', { windows: false }))
      .rejects.toMatchObject({ code: 'EPERM' });
    expect(attempts).toBe(1);
  });
});

describe('writeJsonAtomic', () => {
  it('creates missing parent folders, writes pretty JSON atomically, and leaves no temporary files behind', async () => {
    const dir = await makeTemp('xr-file-ops-write-');
    const target = path.join(dir, 'nested', 'record.json');

    await writeJsonAtomic(target, { ok: true, count: 2 });

    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ ok: true, count: 2 });
    expect(await readdir(path.dirname(target))).toEqual(['record.json']);
  });

  it('cleans up its temporary file when replacing an existing directory fails', async () => {
    const dir = await makeTemp('xr-file-ops-write-fail-');
    const targetDir = path.join(dir, 'record.json');
    await mkdir(targetDir);

    await expect(writeJsonAtomic(targetDir, { ok: false })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['record.json']);
  });

  itOnPosix('applies the requested file mode when writing private JSON atomically', async () => {
    const dir = await makeTemp('xr-file-ops-mode-');
    const target = path.join(dir, 'receipt.json');

    await writeJsonAtomic(target, { secret: true }, { mode: 0o600 });

    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });
});

describe('fileSha256', () => {
  it('computes the hex SHA-256 digest of a file', async () => {
    const dir = await makeTemp('xr-file-ops-hash-');
    const target = path.join(dir, 'payload.txt');
    await writeFile(target, 'xr-collector');

    expect(await fileSha256(target)).toBe(createHash('sha256').update('xr-collector').digest('hex'));
  });
});
