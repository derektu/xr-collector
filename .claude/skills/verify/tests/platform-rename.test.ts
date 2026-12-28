// Guards the developer, not the user.
// Broken on Windows, parallel verify flows fail to update slot locks or run metadata when another
// process holds the target open with delete sharing, leave targets missing after a failed placement,
// or waste the full retry window on a directory target.
import { mkdtemp, readdir, readFile, rename as realRename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renameRetry } from '../scripts/lib/platform.mjs';

const dirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('renameRetry on Windows', () => {
  it('replaces an open regular file by moving the target aside and removing it when direct rename fails with EPERM', async () => {
    const dir = await makeTemp('xr-verify-rename-aside-');
    const from = path.join(dir, '0.json.tmp');
    const to = path.join(dir, '0.json');
    await writeFile(to, '{"old":true}');
    await writeFile(from, '{"new":true}');

    let movedAside = false;
    await renameRetry(from, to, {
      windows: true,
      timeout: 500,
      interval: 10,
      rename: async (oldPath: string, newPath: string) => {
        if (oldPath === from && newPath === to && !movedAside) {
          throw Object.assign(new Error('EPERM held with delete sharing'), { code: 'EPERM' });
        }
        if (oldPath === to && newPath.endsWith('.replacing.tmp')) movedAside = true;
        await realRename(oldPath, newPath);
      },
    });

    expect(movedAside).toBe(true);
    expect(await readFile(to, 'utf8')).toBe('{"new":true}');
    expect(await readdir(dir)).toEqual(['0.json']);
  });

  it('restores the moved-aside target when placing the temp file fails, then retries direct rename without moving aside again', async () => {
    const dir = await makeTemp('xr-verify-rename-rollback-');
    const from = path.join(dir, '0.json.tmp');
    const to = path.join(dir, '0.json');
    await writeFile(to, '{"old":true}');
    await writeFile(from, '{"new":true}');

    let asideMoves = 0;
    let restores = 0;
    let directAttempts = 0;
    let contentAfterRestore = '';

    await renameRetry(from, to, {
      windows: true,
      timeout: 500,
      interval: 10,
      rename: async (oldPath: string, newPath: string) => {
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
      },
    });

    expect(asideMoves).toBe(1);
    expect(restores).toBe(1);
    expect(contentAfterRestore).toBe('{"old":true}');
    expect(directAttempts).toBe(4);
    expect(await readFile(to, 'utf8')).toBe('{"new":true}');
    expect(await readdir(dir)).toEqual(['0.json']);
  });

  it('fails immediately without retrying when a retryable rename error hits an existing directory', async () => {
    const dir = await makeTemp('xr-verify-rename-dir-');
    let attempts = 0;
    await expect(renameRetry('from.tmp', dir, {
      windows: true,
      timeout: 500,
      interval: 10,
      rename: async () => {
        attempts += 1;
        throw Object.assign(new Error('EPERM dir'), { code: 'EPERM' });
      },
    })).rejects.toMatchObject({ code: 'EPERM' });
    expect(attempts).toBe(1);
  });

  it('retries EBUSY until released and fails immediately on non-retryable errors', async () => {
    let busyAttempts = 0;
    await renameRetry('from.tmp', 'missing-target.json', {
      windows: true,
      timeout: 500,
      interval: 10,
      rename: async () => {
        busyAttempts += 1;
        if (busyAttempts < 3) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      },
    });
    expect(busyAttempts).toBe(3);

    let fatalAttempts = 0;
    await expect(renameRetry('from.tmp', 'missing-target.json', {
      windows: true,
      timeout: 500,
      interval: 10,
      rename: async () => {
        fatalAttempts += 1;
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fatalAttempts).toBe(1);
  });

  it('never moves the target aside when moveAside is false so a concurrent exclusive link cannot steal the path', async () => {
    const dir = await makeTemp('xr-verify-rename-nomove-');
    const from = path.join(dir, '0.json.tmp');
    const to = path.join(dir, '0.json');
    const thief = path.join(dir, 'thief.tmp');
    await writeFile(to, '{"pid":1,"owner":"run-A"}');
    await writeFile(from, '{"pid":2,"owner":"run-A"}');
    await writeFile(thief, '{"pid":9,"owner":"run-B"}');

    const { linkSync } = await import('node:fs');
    let thiefGotSlot = false;
    let movedAsideCalls = 0;
    let directAttempts = 0;

    await renameRetry(from, to, {
      windows: true,
      moveAside: false,
      timeout: 500,
      interval: 10,
      rename: async (oldPath: string, newPath: string) => {
        if (oldPath === to) movedAsideCalls += 1;
        if (oldPath === from && newPath === to) {
          directAttempts += 1;
          if (directAttempts < 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        await realRename(oldPath, newPath);
        try {
          linkSync(thief, to);
          thiefGotSlot = true;
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe('EEXIST');
        }
      },
    });

    expect(movedAsideCalls).toBe(0);
    expect(thiefGotSlot).toBe(false);
    expect(await readFile(to, 'utf8')).toBe('{"pid":2,"owner":"run-A"}');
  });
});
