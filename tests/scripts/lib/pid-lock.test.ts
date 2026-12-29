// Guards the developer, not the user: broken, overlapping packaging, signing, runtime install,
// or local nightly runs corrupt the same checkout, or a crashed run's lock blocks future runs.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withPidLock } from '../../../scripts/lib/pid-lock.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function lockPath(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-pid-lock-'));
  roots.push(root);
  return path.join(root, 'nested', 'op.lock');
}

it('enforces mutual exclusion against the live process and releases the lock on completion or failure', async () => {
  const file = await lockPath();
  await expect(withPidLock(file, async () => {
    expect((await readFile(file, 'utf8')).trim()).toBe(String(process.pid));
    await expect(withPidLock(file, () => 'nested', { label: 'packaging run', pid: process.pid + 1 }))
      .rejects.toMatchObject({ code: 'PID_LOCK_BUSY', holderPid: process.pid });
    return 'done';
  }, { label: 'packaging run' })).resolves.toBe('done');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

  await expect(withPidLock(file, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recovers a stale lock left by a dead PID or corrupt lock content', async () => {
  const file = await lockPath();
  await mkdir(path.dirname(file), { recursive: true });

  await writeFile(file, '999999\n');
  await expect(withPidLock(file, async () => (await readFile(file, 'utf8')).trim(), {
    pid: 2002, isPidAlive: () => false,
  })).resolves.toBe('2002');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

  await writeFile(file, 'not-a-pid');
  await expect(withPidLock(file, () => 'recovered', { pid: 2003 })).resolves.toBe('recovered');
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});
