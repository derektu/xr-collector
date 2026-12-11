// Broken, two packaging runs can mix into one installer, or a lock is removed while its run's
// processes still write.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { withOwnedDirectoryLock } from '../../../scripts/lib/owned-directory-lock.mjs';
import { runOwnedProcess, UnsafeProcessTreeError } from '../../../scripts/lib/owned-process.mjs';
import { itOnPosix } from '../../support/platform.js';
import { eventually } from '../../support/wait.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const uid = process.getuid?.() ?? 501;
async function lockRoot(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
function lockOptions(token: string, inspectOwner: (pid: number) => Promise<unknown>) {
  return {
    ownerIdentity: async () => ({ pid: process.pid, uid, startedAt: 'current' }),
    inspectOwner,
    inspectUnsafeTree: async () => false,
    busyMessage: 'busy',
    randomToken: () => token,
  };
}
async function staleLock(root: string, name: string, owner: Record<string, unknown> = {}) {
  const lock = path.join(root, name);
  await mkdir(lock, { mode: 0o700 });
  await writeFile(path.join(lock, 'owner-a1.json'), JSON.stringify({ pid: 41, uid, startedAt: 'dead', token: 'a1', ...owner }), { mode: 0o600 });
  return lock;
}
async function snapshot(lock: string) {
  const entries = (await readdir(lock)).sort();
  return Promise.all(entries.map(async (entry) => [entry, await readFile(path.join(lock, entry), 'utf8')]));
}

const contenderScript = `
  import { createInterface } from 'node:readline';
  const [moduleUrl, lock] = process.argv.slice(1);
  const { withOwnedDirectoryLock } = await import(moduleUrl);
  const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const uid = process.getuid?.() ?? 501;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  console.log('ready');
  await input.next();
  try {
    await withOwnedDirectoryLock(lock, async () => {
      console.log('acquired');
      await input.next();
    }, {
      ownerIdentity: async () => ({ pid: process.pid, uid, startedAt: 'contender' }),
      inspectOwner: async (pid) => alive(pid) ? { pid, uid, startedAt: 'contender' } : null,
      inspectUnsafeTree: async () => false,
      busyMessage: 'busy',
    });
  } catch (error) { console.log(error.message); }
  process.exit(0);
`;
function runContender(lock: string) {
  const moduleUrl = pathToFileURL(path.resolve('scripts/lib/owned-directory-lock.mjs')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', contenderScript, moduleUrl, lock], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {});
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return {
    lines: () => output.trim().split('\n'),
    go: () => child.stdin.write('go\n'),
    release: () => child.stdin.end(),
    exited,
    kill: () => child.kill(),
  };
}

it('lets one of two processes started together take the lock, reports the other busy, and takes it again after release', async () => {
  const root = await lockRoot('xr-owned-lock-contenders-');
  const lock = path.join(root, 'lock');
  const contenders = [runContender(lock), runContender(lock)];
  try {
    await eventually(() => expect(contenders.map((contender) => contender.lines())).toEqual([['ready'], ['ready']]));
    for (const contender of contenders) contender.go();
    await eventually(() => expect(contenders.map((contender) => contender.lines()[1]).sort()).toEqual(['acquired', 'busy']));
    for (const contender of contenders) contender.release();
    await Promise.all(contenders.map((contender) => contender.exited));
  } finally {
    for (const contender of contenders) contender.kill();
  }
  await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(withOwnedDirectoryLock(lock, async () => 'acquired', lockOptions('b2', async () => null))).resolves.toBe('acquired');
  await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reports a lock whose holder and recorded child processes have ended, naming the holder and how to delete it, and leaves it in place', async () => {
  const root = await lockRoot('xr-owned-lock-left-');
  const endedChild = { platform: 'darwin', pid: 4343, kind: 'posix-process-group' };
  const owners = { plain: {}, active: { processState: { status: 'active', processTree: endedChild } }, unsafe: { unsafeProcessTree: endedChild } };
  for (const [name, owner] of Object.entries(owners)) {
    const lock = await staleLock(root, name, owner);
    const before = await snapshot(lock);
    const failure = await withOwnedDirectoryLock(lock, async () => 'acquired', lockOptions('b2', async () => null)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'OWNED_LOCK_LEFT_BEHIND', lockPath: lock });
    expect(failure.message).toContain(`Owned lock ${lock} was left by process 41 (started dead)`);
    expect(failure.message).toContain('not removed automatically');
    expect(failure.message).toContain(`then delete it with: ${process.platform === 'win32' ? `Remove-Item -LiteralPath '${lock}' -Recurse` : `rm -r '${lock}'`}`);
    expect(await snapshot(lock)).toEqual(before);
  }
});

it('reports a lock directory that never received an owner record once its creation grace has passed, and leaves it in place', async () => {
  const root = await lockRoot('xr-owned-lock-ownerless-');
  const lock = path.join(root, 'lock');
  await mkdir(lock, { mode: 0o700 });
  const ownerGraceMs = 60_000;
  await expect(withOwnedDirectoryLock(lock, async () => 'acquired', { ...lockOptions('b2', async () => null), ownerGraceMs }))
    .rejects.toThrow(/^busy$/u);
  // External: a directory's time can read up to a clock tick ahead of Date.now(), most visibly on Windows.
  const created = new Date(Date.now() - 2 * ownerGraceMs);
  await utimes(lock, created, created);
  await expect(withOwnedDirectoryLock(lock, async () => 'acquired', { ...lockOptions('b2', async () => null), ownerGraceMs }))
    .rejects.toMatchObject({ code: 'OWNED_LOCK_LEFT_BEHIND', message: expect.stringContaining('has had no owner record') });
  expect(await readdir(lock)).toEqual([]);
});

it('leaves the lock in place when its own was deleted and another run took the path while it was held', async () => {
  const root = await lockRoot('xr-owned-lock-replaced-');
  const lock = path.join(root, 'lock');
  const failure = await withOwnedDirectoryLock(lock, async () => {
    await rm(lock, { recursive: true });
    await staleLock(root, 'lock');
  }, lockOptions('b2', async () => null)).catch((error: unknown) => error);
  expect(failure.message).toBe(`Owned lock ${lock} no longer holds this run's owner record; it was removed while held and is left as found.`);
  expect(await readdir(lock)).toEqual(['owner-a1.json']);
});

const quotes = "it's-\u2018\u2019\u201A\u201B";

it('quotes the PowerShell delete command, including the typographic quotes PowerShell also reads as single quotes', async () => {
  const lock = await staleLock(await lockRoot(`xr-owned-lock-${quotes}-`), 'lock');
  await expect(withOwnedDirectoryLock(lock, async () => 'acquired', { ...lockOptions('b2', async () => null), platform: 'win32' }))
    .rejects.toThrow(`Remove-Item -LiteralPath '${lock.replace(quotes, "it''s-\u2018\u2018\u2019\u2019\u201A\u201A\u201B\u201B")}' -Recurse`);
});

itOnPosix('quotes the POSIX delete command', async () => {
  const lock = await staleLock(await lockRoot(`xr-owned-lock-${quotes}-`), 'lock');
  await expect(withOwnedDirectoryLock(lock, async () => 'acquired', { ...lockOptions('b2', async () => null), platform: 'darwin' }))
    .rejects.toThrow(`rm -r '${lock.replace(quotes, "it'\\''s-\u2018\u2019\u201A\u201B")}'`);
});

function fakeClock() {
  let time = 0;
  return { now: () => time, sleep: async (ms: number) => { time += ms; } };
}

function pendingDeleteOptions(platform: string, failures: number) {
  const inspections = { count: 0 };
  return {
    inspections,
    options: {
      ...lockOptions('b2', async () => {
        inspections.count += 1;
        if (inspections.count <= failures) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return null;
      }),
      platform,
      ...fakeClock(),
    },
  };
}

it('waits out Windows pending-delete EPERM failures for a bounded time, then lets the error stand', async () => {
  const root = await lockRoot('xr-owned-lock-pending-delete-');
  const recovers = pendingDeleteOptions('win32', 3);
  await expect(withOwnedDirectoryLock(await staleLock(root, 'recovers'), async () => 'acquired', recovers.options))
    .rejects.toMatchObject({ code: 'OWNED_LOCK_LEFT_BEHIND' });
  expect(recovers.inspections.count).toBe(4);

  const persistent = pendingDeleteOptions('win32', Infinity);
  await expect(withOwnedDirectoryLock(await staleLock(root, 'persistent'), async () => 'acquired', persistent.options))
    .rejects.toMatchObject({ code: 'EPERM' });
  expect(persistent.inspections.count).toBeGreaterThan(1);
});

itOnPosix('fails on EPERM at once outside Windows', async () => {
  const root = await lockRoot('xr-owned-lock-pending-delete-');
  const posix = pendingDeleteOptions('darwin', 1);
  await expect(withOwnedDirectoryLock(await staleLock(root, 'posix'), async () => 'acquired', posix.options))
    .rejects.toMatchObject({ code: 'EPERM' });
  expect(posix.inspections.count).toBe(1);
});

it.each([
  { case: 'reports busy at once without a busy wait', busyWaitMs: undefined, releasedAfter: Infinity, result: 'busy', waited: false },
  { case: 'reports busy once the busy wait runs out', busyWaitMs: 300, releasedAfter: Infinity, result: 'busy', waited: true },
  { case: 'takes the lock its holder releases during the busy wait', busyWaitMs: 60_000, releasedAfter: 2, result: 'acquired', waited: true },
])('$case', async ({ busyWaitMs, releasedAfter, result, waited }) => {
  const root = await lockRoot('xr-owned-lock-busy-');
  const lock = await staleLock(root, 'lock');
  let inspected = 0;
  const holderRuns = async (pid: number) => {
    inspected += 1;
    if (inspected >= releasedAfter) await rm(lock, { recursive: true });
    return { pid, uid, startedAt: 'dead' };
  };
  const outcome = await withOwnedDirectoryLock(lock, async () => 'acquired', { ...lockOptions('b2', holderRuns), busyWaitMs, ...fakeClock() })
    .catch((error: Error) => error.message);
  expect(outcome).toBe(result);
  expect(inspected > 1).toBe(waited);
});

it('records an unverified process tree and reports busy while it may still write', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-owned-lock-unsafe-'));
  roots.push(root);
  const lock = path.join(root, 'lock');
  const tree = { platform: 'darwin', pid: 4242, kind: 'posix-process-group' };
  await expect(withOwnedDirectoryLock(lock, async () => {
    throw new UnsafeProcessTreeError('tree still active', tree);
  }, {
    ownerIdentity: async () => ({ pid: 41, uid, startedAt: 'owner' }),
    inspectOwner: async () => null,
    inspectUnsafeTree: async () => true,
    busyMessage: 'busy',
    randomToken: () => 'a1',
  })).rejects.toBeInstanceOf(UnsafeProcessTreeError);
  const [ownerName] = await readdir(lock);
  expect(JSON.parse(await readFile(path.join(lock, ownerName!), 'utf8'))).toMatchObject({ unsafeProcessTree: tree });
  await expect(withOwnedDirectoryLock(lock, async () => undefined, {
    ownerIdentity: async () => ({ pid: 42, uid, startedAt: 'next' }),
    inspectOwner: async () => null,
    inspectUnsafeTree: async () => true,
    busyMessage: 'unsafe tree is still active',
    randomToken: () => 'b2',
  })).rejects.toThrow(/unsafe tree is still active/u);
});

it('reports busy for a dead holder whose normally recorded child group is still active', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-owned-lock-active-child-'));
  roots.push(root);
  const lock = path.join(root, 'lock');
  const processTree = { platform: 'darwin', pid: 4343, kind: 'posix-process-group' };
  await mkdir(lock, { mode: 0o700 });
  await writeFile(path.join(lock, 'owner-a1.json'), JSON.stringify({
    pid: 41, uid, startedAt: 'dead', token: 'a1', processState: { status: 'active', processTree },
  }), { mode: 0o600 });
  await expect(withOwnedDirectoryLock(lock, async () => undefined, {
    ownerIdentity: async () => ({ pid: 42, uid, startedAt: 'next' }),
    inspectOwner: async () => null,
    inspectUnsafeTree: async (recorded: unknown) => { expect(recorded).toEqual(processTree); return true; },
    busyMessage: 'recorded writer remains active',
    randomToken: () => 'b2',
  })).rejects.toThrow(/recorded writer remains active/u);
  await expect(stat(path.join(lock, 'owner-a1.json'))).resolves.toBeDefined();
});

itOnPosix('fails closed on plain files and symlink locks without touching their targets', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-owned-lock-path-'));
  roots.push(root);
  const plainFile = path.join(root, 'file.lock');
  await writeFile(plainFile, 'plain file');
  const options = {
    ownerIdentity: async () => ({ pid: process.pid, uid: process.getuid!(), startedAt: 'current' }),
    inspectOwner: async () => null,
    inspectUnsafeTree: async () => false,
    busyMessage: 'busy',
    randomToken: () => 'a1',
  };
  await expect(withOwnedDirectoryLock(plainFile, async () => undefined, options)).rejects.toThrow(/non-symlink directory/u);
  expect(await readFile(plainFile, 'utf8')).toBe('plain file');

  const external = path.join(root, 'external');
  const linked = path.join(root, 'linked.lock');
  await mkdir(external);
  await writeFile(path.join(external, 'owner-b2.json'), 'outside');
  await symlink(external, linked);
  await expect(withOwnedDirectoryLock(linked, async () => undefined, options)).rejects.toThrow(/non-symlink directory/u);
  expect(await readFile(path.join(external, 'owner-b2.json'), 'utf8')).toBe('outside');
});

itOnPosix('rejects and preserves its lock when normal child close cannot inspect the process group', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-owned-process-probe-'));
  roots.push(root);
  const lock = path.join(root, 'lock');
  const uid = process.getuid?.() ?? 501;
  await expect(withOwnedDirectoryLock(lock, (processTracker: unknown) => runOwnedProcess(process.execPath, ['-e', 'process.exit(0)'], {
    processTracker,
    groupExists: () => { throw new Error('process-group probe denied'); },
  }), {
    ownerIdentity: async () => ({ pid: process.pid, uid, startedAt: 'current' }),
    inspectOwner: async () => ({ pid: process.pid, uid, startedAt: 'current' }),
    inspectUnsafeTree: async () => null,
    busyMessage: 'busy',
    randomToken: () => 'a1',
  })).rejects.toMatchObject({ name: 'UnsafeProcessTreeError', preserveOwnedResources: true });
  const [ownerName] = await readdir(lock);
  expect(JSON.parse(await readFile(path.join(lock, ownerName!), 'utf8'))).toMatchObject({
    processState: { status: 'active' },
    unsafeProcessTree: { kind: 'posix-process-group' },
  });
});
