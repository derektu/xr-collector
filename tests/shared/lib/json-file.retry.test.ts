// Broken, a locked state file on Windows fails atomic replacement instead of retrying, or placing a new export or
// backup on a volume without hard links fails or overwrites an existing file instead of falling back to exclusive copy.
// External: On Windows, renaming over a file that another process holds open without delete sharing fails with
// EPERM; antivirus and indexing scans open a file just written this way for a short time.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeNewFile, replaceFile } from '../../../src/shared/lib/json-file.js';

const target = vi.hoisted(() => ({
  heldUntil: 0,
  failure: null as string | null,
  renames: 0,
  linkFailure: null as string | null,
  copyFailure: null as string | null,
  copies: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: async () => {
      target.renames += 1;
      if (target.failure) throw Object.assign(new Error(target.failure), { code: target.failure });
      if (Date.now() < target.heldUntil) throw Object.assign(new Error(`EPERM ${target.renames}`), { code: 'EPERM' });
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
  Object.assign(target, { heldUntil: 0, failure: null, renames: 0, linkFailure: null, copyFailure: null, copies: 0 });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it('replaces the file once a hold shorter than the retry limit ends', async () => {
  target.heldUntil = Date.now() + 1_000;
  const replacing = replaceFile('state.json.tmp', 'state.json');

  await vi.advanceTimersByTimeAsync(1_000);

  await expect(replacing).resolves.toBeUndefined();
});

it('throws the last EPERM when the hold outlasts the retry limit', async () => {
  target.heldUntil = Number.POSITIVE_INFINITY;
  const failure = replaceFile('state.json.tmp', 'state.json').catch((error: unknown) => error);

  await vi.advanceTimersByTimeAsync(1_270);

  expect(await failure).toMatchObject({ code: 'EPERM', message: `EPERM ${target.renames}` });
  expect(target.renames).toBeGreaterThan(1);
});

it('throws any other rename error at once', async () => {
  target.failure = 'ENOSPC';

  await expect(replaceFile('state.json.tmp', 'state.json')).rejects.toMatchObject({ code: 'ENOSPC' });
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
