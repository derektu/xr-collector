// Broken, an extraction worker outlives a crashed parent process and leaks orphan processes.
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isWorkerReply } from '../../../src/domain/file-extraction/protocol.js';
import { errorCode } from '../../../src/shared/lib/errors.js';
import { spawnIdleChild } from '../../support/idle-process.js';
import { eventually } from '../../support/wait.js';

const WORKER_SCRIPT = fileURLToPath(new URL('../../../src/domain/file-extraction/worker.ts', import.meta.url));

const spawned: ChildProcess[] = [];
const dirs: string[] = [];

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

afterEach(async () => {
  await Promise.all(spawned.splice(0).map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { }
      await waitForExit(child);
    }
  }));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('file extraction worker parent watchdog', () => {
  it('terminates itself when the watched XR_DOC_PARENT_PID process exits even while IPC stays open', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xr-worker-watchdog-'));
    dirs.push(dir);
    const sampleFile = path.join(dir, 'note.txt');
    await writeFile(sampleFile, 'watchdog alive', 'utf8');

    const parent = spawnIdleChild();
    spawned.push(parent);
    const parentExit = waitForExit(parent);
    expect(parent.pid).toBeTypeOf('number');

    const worker = fork(WORKER_SCRIPT, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, XR_DOC_PARENT_PID: String(parent.pid) },
      execArgv: ['--import', 'tsx'],
    });
    spawned.push(worker);
    let workerExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    worker.once('exit', (code, signal) => {
      workerExit = { code, signal };
    });

    const firstReply = new Promise<unknown>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code, signal) => reject(new Error(`Worker exited before replying (code=${code}, signal=${signal})`)));
    });
    worker.send({ type: 'convert', id: 1, filePath: sampleFile, options: {} });
    const reply = await firstReply;
    expect(isWorkerReply(reply)).toBe(true);
    if (isWorkerReply(reply)) {
      expect(reply.result).toMatchObject({ ok: true, markdown: 'watchdog alive' });
    }
    expect(workerExit).toBeNull();

    parent.kill('SIGKILL');
    await parentExit;

    await eventually(() => expect(workerExit).not.toBeNull());
    expect(workerExit!.code).not.toBe(0);
    if (process.platform !== 'win32') {
      expect(workerExit!.signal).toBe('SIGKILL');
    }

    const workerPid = worker.pid;
    expect(workerPid).toBeTypeOf('number');
    let aliveError: unknown = null;
    try {
      process.kill(workerPid!, 0);
    } catch (error) {
      aliveError = error;
    }
    expect(errorCode(aliveError)).toBe('ESRCH');
  });

  it('exits cleanly with code 0 on a shutdown message', async () => {
    const worker = fork(WORKER_SCRIPT, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, XR_DOC_PARENT_PID: String(process.pid) },
      execArgv: ['--import', 'tsx'],
    });
    spawned.push(worker);
    const exited = waitForExit(worker);
    worker.send({ type: 'shutdown' });
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
