// Guards the user's processes and the developer.
// stop ends only the run's own program: the PID run.json records, with the processes of its group
// (the programs it starts), and only while that PID's command line carries the run marker. Processes
// that merely mention the marker or the run folder keep running, and a recorded PID that now
// belongs to another program is refused.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { alive, cleanUp, IDLE_PROCESS_SOURCE, isolateHome, start, temp, WAIT_LIMIT_MS, waitForState } from './support.js';

const home = isolateHome();
const { runMarker } = await import('../scripts/lib/paths.mjs');
const { shutdownRequestPath, stopRun, terminateWindowsRun, webToolPaths } = await import('../scripts/lib/instance.mjs');
const { groupAlive, renameRetry } = await import('../scripts/lib/platform.mjs');
const { raceWithTimeout } = await import('../scripts/lib/wait.mjs');

afterEach(cleanUp);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const ECHO = "process.stdin.on('data', (chunk) => process.stdout.write(chunk))";

/** A run folder with run.json recording `pid` as its server. */
function makeRun(pid: number) {
  const runDir = path.join(temp('runs'), '111-run');
  mkdirSync(path.join(runDir, 'profile'), { recursive: true });
  writeFileSync(path.join(runDir, 'server.log'), 'server output\n');
  const evidence = temp('evidence');
  writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ kind: 'web', issue: '111', runDir, evidence, ports: { slot: 0 }, pid }));
  return { runDir, evidence };
}

/** Resolves once `ps` shows the process with its own command line, not the one inherited before exec. */
const started = async (pid: number, text: string) => {
  const { commandOf } = await import('../scripts/lib/platform.mjs');
  await waitForState(() => commandOf(pid).includes(text), `PID ${pid} to show ${text}`, 50);
};

async function readUntil(stream: Readable, expected: string): Promise<void> {
  let cleanup = () => {};
  const matched = new Promise<void>((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (!buffer.includes(expected)) return;
      cleanup();
      resolve();
    };
    const onEnd = () => { cleanup(); reject(new Error(`stream closed before ${JSON.stringify(expected)}`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
  const outcome = await raceWithTimeout([matched.then(() => 'matched' as const)], WAIT_LIMIT_MS, 'timeout' as const);
  if (outcome === 'timeout') {
    cleanup();
    throw new Error(`Timed out after ${WAIT_LIMIT_MS} ms waiting for ${JSON.stringify(expected)}`);
  }
}

describe.skipIf(process.platform === 'win32')('stop with real processes', () => {
  it('ends the run\'s server with its group and leaves processes that mention the run alone', async () => {
    const runDir = path.join(temp('runs'), '111-run');
    mkdirSync(runDir, { recursive: true });
    const logPath = path.join(runDir, 'server.log');
    writeFileSync(logPath, '');
    // The server leads its group and starts a child, as server.mts starts yt-dlp.
    const serverScript = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE_PROCESS_SOURCE)}], { stdio: 'ignore' }); ${IDLE_PROCESS_SOURCE}`;
    const server = start(process.execPath, ['-e', serverScript, 'server.mts', runMarker(runDir)], { detached: true });
    const nodeDecoy = start(process.execPath, ['-e', ECHO, 'flow.mjs', runMarker(runDir)], {
      detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const shellDecoy = start('sh', ['-c', 'while IFS= read -r line; do printf "%s\\n" "$line"; done', 'decoy', logPath], {
      detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const evidence = temp('evidence');
    writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ kind: 'web', issue: '111', runDir, evidence, ports: { slot: 0 }, pid: server.pid }));
    await started(server.pid!, runMarker(runDir));
    const shellReady = readUntil(shellDecoy.stdout!, 'ready');
    shellDecoy.stdin!.write('ready\n');
    await shellReady;

    const result = await stopRun(runDir);

    expect(result).toEqual({ runDir, removed: true, evidence });
    expect(alive(server.pid!)).toBe(false);
    expect(groupAlive(server.pid!)).toBe(false);

    const nodeReply = readUntil(nodeDecoy.stdout!, 'still-alive');
    nodeDecoy.stdin!.write('still-alive\n');
    await nodeReply;
    const shellReply = readUntil(shellDecoy.stdout!, 'still-alive');
    shellDecoy.stdin!.write('still-alive\n');
    await shellReply;
  });
});

describe('stop with a recorded PID that is not the run\'s', () => {
  it('refuses to signal a running program whose command line lacks the run marker', async () => {
    const other = start(process.execPath, ['-e', ECHO], {
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
    });
    const { runDir } = makeRun(other.pid!);
    await started(other.pid!, ECHO);

    await expect(stopRun(runDir)).rejects.toThrow(/is no longer this run's program/u);
    const reply = readUntil(other.stdout!, 'still-alive');
    other.stdin!.write('still-alive\n');
    await reply;
  });
});

describe('cross-platform Web mode tool paths and Windows termination', () => {
  it('resolves existing Vite and tsx loader entry points rather than .bin shims', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../../..');
    const tools = webToolPaths(repoRoot);
    expect(tools.vite).not.toContain('.bin');
    expect(tools.tsxLoader).not.toContain('.bin');
    expect(existsSync(tools.vite)).toBe(true);
    expect(existsSync(tools.tsxLoader)).toBe(true);
  });

  it('requests graceful shutdown via the run-local sentinel on Windows Web runs and skips taskkill when the process exits', async () => {
    const runDir = temp('win-graceful');
    let running = true;
    const endedPids: number[] = [];

    await terminateWindowsRun({ kind: 'web', runDir, pid: 4321 }, {
      kill: false,
      isAlive: () => running,
      endTree: (pid: number) => { endedPids.push(pid); },
      wait: async (check: () => boolean) => {
        if (!check()) throw new Error('still running');
      },
      requestShutdown: (dir: string) => {
        writeFileSync(shutdownRequestPath(dir), 'stop\n');
        running = false;
      },
    });

    expect(existsSync(shutdownRequestPath(runDir))).toBe(true);
    expect(endedPids).toEqual([]);
  });

  it('falls back to taskkill when a Windows Web run does not exit after a graceful shutdown request', async () => {
    const runDir = temp('win-fallback');
    let running = true;
    const events: string[] = [];

    await terminateWindowsRun({ kind: 'web', runDir, pid: 4322 }, {
      kill: false,
      isAlive: () => running,
      requestShutdown: () => { events.push('graceful'); },
      endTree: (pid: number) => {
        events.push(`kill:${pid}`);
        running = false;
      },
      wait: async (check: () => boolean, label: string) => {
        if (label === 'run exit') throw new Error('timed out waiting for graceful exit');
        if (!check()) throw new Error('still alive after kill');
      },
    });

    expect(events).toEqual(['graceful', 'kill:4322']);
  });

  it('skips graceful shutdown and kills immediately when kill is true or the run is Electron', async () => {
    for (const [record, kill] of [
      [{ kind: 'web', runDir: temp('win-crash'), pid: 4323 }, true],
      [{ kind: 'electron', runDir: temp('win-electron'), appPid: 4324 }, false],
    ] as const) {
      let running = true;
      const events: string[] = [];
      await terminateWindowsRun(record, {
        kill,
        isAlive: () => running,
        requestShutdown: () => { events.push('graceful'); },
        endTree: (pid: number) => {
          events.push(`kill:${pid}`);
          running = false;
        },
        wait: async (check: () => boolean) => {
          if (!check()) throw new Error('still alive');
        },
      });
      const expectedPid = 'appPid' in record ? record.appPid : record.pid;
      expect(events).toEqual([`kill:${expectedPid}`]);
    }
  });

  it('retries transient Windows EPERM/EBUSY errors in renameRetry and does not retry non-Windows or non-retryable errors', async () => {
    let attempts = 0;
    await renameRetry('a.tmp', 'a.json', {
      windows: true,
      timeout: 500,
      interval: 1,
      rename: async () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error('busy'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
      },
    });
    expect(attempts).toBe(3);

    await expect(renameRetry('missing.tmp', 'a.json', {
      windows: true,
      timeout: 500,
      interval: 1,
      rename: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    })).rejects.toThrow(/missing/u);

    let posixAttempts = 0;
    await expect(renameRetry('a.tmp', 'a.json', {
      windows: false,
      timeout: 500,
      interval: 1,
      rename: async () => {
        posixAttempts += 1;
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    })).rejects.toThrow(/denied/u);
    expect(posixAttempts).toBe(1);
  });
});
