// Broken, a locked state file on Windows fails atomic replacement instead of retrying, an open reader with
// delete sharing blocks replacement instead of being moved aside, a failed move-aside leaves the target
// missing, a directory target waits out the retry window, or placing a new export or backup on a volume
// without hard links fails or overwrites an existing file instead of falling back to exclusive copy.
// External: On Windows, libuv's fs__rename calls MoveFileExW with MOVEFILE_REPLACE_EXISTING rather than
// a POSIX-semantics rename (FileRenameInfoEx with FILE_RENAME_FLAG_POSIX_SEMANTICS;
// https://github.com/libuv/libuv/blob/v1.51.0/src/win/fs.c), and uv_translate_sys_error maps
// ERROR_ACCESS_DENIED to EPERM and ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION to EBUSY
// (https://github.com/libuv/libuv/blob/v1.51.0/src/win/error.c). MoveFileExW fails with EPERM whenever
// another process holds the target open even with FILE_SHARE_DELETE, and also when the target is a directory.
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeNewFile, replaceFile } from '../../../src/shared/lib/json-file.js';

const target = vi.hoisted(() => ({
  heldUntil: 0,
  holdCode: 'EPERM' as 'EPERM' | 'EBUSY',
  failure: null as string | null,
  renames: 0,
  useRealLstat: false,
  renameOverride: null as ((oldPath: string, newPath: string) => Promise<void>) | null,
  linkFailure: null as string | null,
  copyFailure: null as string | null,
  copies: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    lstat: (targetPath: Parameters<typeof original.lstat>[0]) => (
      target.useRealLstat
        ? original.lstat(targetPath)
        : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    ),
    rename: async (oldPath: Parameters<typeof original.rename>[0], newPath: Parameters<typeof original.rename>[1]) => {
      target.renames += 1;
      if (target.renameOverride) return target.renameOverride(String(oldPath), String(newPath));
      if (target.failure) throw Object.assign(new Error(target.failure), { code: target.failure });
      if (Date.now() < target.heldUntil) throw Object.assign(new Error(`${target.holdCode} ${target.renames}`), { code: target.holdCode });
    },
    link: async (existingPath: Parameters<typeof original.link>[0], newPath: Parameters<typeof original.link>[1]) => {
      if (target.linkFailure) throw Object.assign(new Error(target.linkFailure), { code: target.linkFailure });
      return original.link(existingPath, newPath);
    },
    copyFile: async (
      src: Parameters<typeof original.copyFile>[0],
      dest: Parameters<typeof original.copyFile>[1],
      mode?: Parameters<typeof original.copyFile>[2],
    ) => {
      target.copies += 1;
      if (target.copyFailure) throw Object.assign(new Error(target.copyFailure), { code: target.copyFailure });
      return original.copyFile(src, dest, mode);
    },
  };
});

const directories: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(target, {
    heldUntil: 0, holdCode: 'EPERM', failure: null, renames: 0, useRealLstat: false,
    renameOverride: null, linkFailure: null, copyFailure: null, copies: 0,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it.each(['EPERM', 'EBUSY'] as const)('replaces the file once a %s hold shorter than the retry limit ends', async (code) => {
  target.holdCode = code;
  target.heldUntil = Date.now() + 2_000;
  const outcome = replaceFile('state.json.tmp', 'state.json').then(() => 'replaced', (error: unknown) => error);

  await vi.advanceTimersByTimeAsync(2_000);

  expect(await outcome).toBe('replaced');
  expect(target.renames).toBeGreaterThan(1);
});

it.each(['EPERM', 'EBUSY'] as const)('throws the last %s when the hold outlasts the retry limit', async (code) => {
  target.holdCode = code;
  target.heldUntil = Number.POSITIVE_INFINITY;
  const failure = replaceFile('state.json.tmp', 'state.json').catch((error: unknown) => error);

  await vi.advanceTimersByTimeAsync(3_000);

  expect(await failure).toMatchObject({ code, message: `${code} ${target.renames}` });
  expect(target.renames).toBeGreaterThan(1);
});

it('replaces an open regular file by moving the target aside and removing it when direct rename fails with EPERM', async () => {
  vi.useRealTimers();
  target.useRealLstat = true;
  const { rename: realRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-replace-aside-'));
  directories.push(directory);
  const temporary = path.join(directory, 'state.json.tmp');
  const destination = path.join(directory, 'state.json');
  await writeFile(destination, 'old');
  await writeFile(temporary, 'new');

  let movedAside = false;
  target.renameOverride = async (oldPath, newPath) => {
    if (oldPath === temporary && newPath === destination && !movedAside) {
      throw Object.assign(new Error('EPERM held with delete sharing'), { code: 'EPERM' });
    }
    if (oldPath === destination && newPath.endsWith('.replacing.tmp')) movedAside = true;
    await realRename(oldPath, newPath);
  };

  await replaceFile(temporary, destination);

  expect(movedAside).toBe(true);
  expect(await readFile(destination, 'utf8')).toBe('new');
  expect(await readdir(directory)).toEqual(['state.json']);
});

it('restores the moved-aside target when placing the temporary file fails, then retries direct rename without moving aside again', async () => {
  vi.useRealTimers();
  target.useRealLstat = true;
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-replace-rollback-'));
  directories.push(directory);
  const temporary = path.join(directory, 'state.json.tmp');
  const destination = path.join(directory, 'state.json');
  await writeFile(destination, 'old');
  await writeFile(temporary, 'new');

  let asideMoves = 0;
  let restores = 0;
  let directAttempts = 0;
  let contentAfterRollback = '';
  target.renameOverride = async (oldPath, newPath) => {
    if (oldPath === temporary && newPath === destination) {
      directAttempts += 1;
      if (directAttempts <= 3) throw Object.assign(new Error('EPERM source locked'), { code: 'EPERM' });
    }
    if (oldPath === destination && newPath.endsWith('.replacing.tmp')) asideMoves += 1;
    await original.rename(oldPath, newPath);
    if (oldPath.endsWith('.replacing.tmp') && newPath === destination) {
      restores += 1;
      contentAfterRollback = await readFile(destination, 'utf8');
    }
  };

  await replaceFile(temporary, destination);

  expect(asideMoves).toBe(1);
  expect(restores).toBe(1);
  expect(contentAfterRollback).toBe('old');
  expect(directAttempts).toBe(4);
  expect(await readFile(destination, 'utf8')).toBe('new');
  expect(await readdir(directory)).toEqual(['state.json']);
});

it('throws at once without retrying when a retryable rename error hits an existing directory', async () => {
  vi.useRealTimers();
  target.useRealLstat = true;
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-replace-dir-'));
  directories.push(directory);
  target.heldUntil = Number.POSITIVE_INFINITY;

  await expect(replaceFile('state.json.tmp', directory)).rejects.toMatchObject({ code: 'EPERM' });
  expect(target.renames).toBe(1);
});

it.each(['ENOSPC', 'EACCES'] as const)('throws %s rename errors at once without retrying', async (code) => {
  target.failure = code;

  await expect(replaceFile('state.json.tmp', 'state.json')).rejects.toMatchObject({ code });
  expect(target.renames).toBe(1);
});

describe('placeNewFile fallback when hard links are unavailable', () => {
  it.each(['EISDIR', 'EPERM', 'ENOTSUP', 'EXDEV'] as const)('falls back to exclusive copy on %s and refuses to overwrite an existing target', async (code) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-place-fallback-'));
    directories.push(directory);
    const temporary = path.join(directory, 'export.zip.tmp');
    const created = path.join(directory, 'export.zip');
    const existing = path.join(directory, 'existing.zip');
    await writeFile(temporary, 'new-content');
    await writeFile(existing, 'keep-me');
    target.linkFailure = code;

    await placeNewFile(temporary, created);
    expect(await readFile(created, 'utf8')).toBe('new-content');
    expect(await readFile(temporary, 'utf8')).toBe('new-content');

    await expect(placeNewFile(temporary, existing)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(existing, 'utf8')).toBe('keep-me');
  });

  it('rethrows EEXIST from link directly without calling copyFile', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-place-fallback-'));
    directories.push(directory);
    const temporary = path.join(directory, 'export.zip.tmp');
    const existing = path.join(directory, 'existing.zip');
    await writeFile(temporary, 'new-content');
    await writeFile(existing, 'keep-me');
    target.linkFailure = 'EEXIST';

    await expect(placeNewFile(temporary, existing)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(target.copies).toBe(0);
    expect(await readFile(existing, 'utf8')).toBe('keep-me');
  });

  it('propagates copyFile errors such as ENOSPC when falling back from link', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-place-fallback-'));
    directories.push(directory);
    const temporary = path.join(directory, 'export.zip.tmp');
    const created = path.join(directory, 'export.zip');
    await writeFile(temporary, 'new-content');
    target.linkFailure = 'ENOSPC';
    target.copyFailure = 'ENOSPC';

    await expect(placeNewFile(temporary, created)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(target.copies).toBe(1);
  });
});
