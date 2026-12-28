// Guards the developer, not the user: broken, overlapping packaging, signing, runtime install,
// or local nightly runs corrupt the same checkout, or a crashed run's lock blocks future runs.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withPidLock } from '../../../scripts/lib/pid-lock.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function lockPath(name = 'op.lock'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-pid-lock-'));
  roots.push(root);
  return path.join(root, 'nested', name);
}

it('creates missing parent directories, enforces mutual exclusion for live PIDs, and releases on completion or failure', async () => {
  const file = await lockPath();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });

  const first = withPidLock(file, async () => {
    expect((await readFile(file, 'utf8')).trim()).toBe('1001');
    entered();
    await gate;
    return 'done';
  }, { label: 'packaging run', pid: 1001, isPidAlive: (pid) => pid === 1001 });

  await inside;
  await expect(withPidLock(file, () => 'second', {
    label: 'packaging run', pid: 1002, isPidAlive: (pid) => pid === 1001,
  })).rejects.toMatchObject({
    code: 'PID_LOCK_BUSY',
    lockFile: file,
    holderPid: 1001,
    message: expect.stringContaining(`packaging run (PID 1001) already holds ${file}`),
  });

  release();
  await expect(first).resolves.toBe('done');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

  await expect(withPidLock(file, async () => { throw new Error('boom'); }, { pid: 1003 })).rejects.toThrow('boom');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recovers a stale lock left by a dead PID or corrupt lock content and checks the real process table by default', async () => {
  const file = await lockPath();
  await withPidLock(file, async () => undefined, { pid: 2001 });

  await writeFile(file, '999999\n');
  await expect(withPidLock(file, async () => (await readFile(file, 'utf8')).trim(), {
    label: 'nightly run', pid: 2002, isPidAlive: () => false,
  })).resolves.toBe('2002');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

  await writeFile(file, 'not-a-pid');
  await expect(withPidLock(file, () => 'recovered', { pid: 2003 })).resolves.toBe('recovered');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

  await writeFile(file, `${process.pid}\n`);
  await expect(withPidLock(file, () => 'blocked', { label: 'real pid check', pid: process.pid + 1 }))
    .rejects.toMatchObject({ code: 'PID_LOCK_BUSY', holderPid: process.pid });
});

it('releases the lock file only when it still records this run\'s PID', async () => {
  const file = await lockPath();
  await withPidLock(file, async () => {
    await writeFile(file, '9999\n');
  }, { pid: 3001 });
  expect((await readFile(file, 'utf8')).trim()).toBe('9999');
});
