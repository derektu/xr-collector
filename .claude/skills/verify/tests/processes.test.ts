// Guards the user's processes and the developer.
// terminateRun ends only the run's own program: the recorded PID with its process group (the
// programs it starts), and only while that PID's command line carries the run marker. Processes
// that merely mention the marker keep running, and a recorded PID that now belongs to another
// program is refused.
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { terminateRun } from '../scripts/lib/instance.mjs';
import { runMarker } from '../scripts/lib/paths.mjs';
import { groupAlive } from '../scripts/lib/platform.mjs';
import { raceWithTimeout } from '../scripts/lib/wait.mjs';
import { alive, cleanUp, IDLE_PROCESS_SOURCE, start, temp, WAIT_LIMIT_MS } from './support.js';

afterEach(cleanUp);

const ECHO = "process.stdin.on('data', (chunk) => process.stdout.write(chunk))";

async function waitEvent(emitter: NodeJS.EventEmitter, event: string, label: string) {
  const outcome = await raceWithTimeout([once(emitter, event).then(() => 'ok' as const)], WAIT_LIMIT_MS, 'timeout' as const);
  if (outcome === 'timeout') throw new Error(`Timed out after ${WAIT_LIMIT_MS} ms waiting for ${label}`);
}

async function echoes(child: ChildProcess, label: string) {
  const reply = waitEvent(child.stdout!, 'data', label);
  child.stdin!.write('ping\n');
  await reply;
}

describe.skipIf(process.platform === 'win32')('terminateRun with real processes', () => {
  it('ends the run\'s server with its group and leaves a decoy mentioning the marker alone', async () => {
    const runDir = path.join(temp('runs'), '111-run');
    const serverScript = [
      `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE_PROCESS_SOURCE)}], { stdio: 'ignore' });`,
      "child.once('spawn', () => process.stdout.write('ready\\n'));",
      IDLE_PROCESS_SOURCE,
    ].join(' ');
    const server = start(process.execPath, ['-e', serverScript, 'server.mts', runMarker(runDir)], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const serverReady = waitEvent(server.stdout!, 'data', 'server ready');
    const serverExit = waitEvent(server, 'exit', 'server exit');
    const decoy = start(process.execPath, ['-e', ECHO, 'flow.mjs', runMarker(runDir)], {
      detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    await Promise.all([serverReady, echoes(decoy, 'decoy ready')]);

    await terminateRun({ kind: 'web', runDir, pid: server.pid! }, { kill: true });
    await serverExit;

    expect(alive(server.pid!)).toBe(false);
    expect(groupAlive(server.pid!)).toBe(false);
    await echoes(decoy, 'decoy still alive');
  });
});

describe('terminateRun with a recorded PID that is not the run\'s', () => {
  it('refuses to signal a running program whose command line lacks the run marker', async () => {
    const other = start(process.execPath, ['-e', ECHO], {
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
    });
    await echoes(other, 'other ready');

    await expect(terminateRun({ kind: 'web', runDir: path.join(temp('runs'), '111-run'), pid: other.pid! }, { kill: true }))
      .rejects.toThrow(/is no longer this run's program/u);
    await echoes(other, 'other still alive');
  });
});
