// Guards the user's processes and the developer.
// stop ends only the run's own program: the PID run.json records, with the processes of its group
// (the programs it starts), and only while that PID's command line carries the run marker. Processes
// that merely mention the marker or the run folder keep running, and a recorded PID that now
// belongs to another program is refused.
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { alive, cleanUp, IDLE_PROCESS_SOURCE, isolateHome, start, temp, waitForState } from './support.js';

const home = isolateHome();
const { runMarker } = await import('../scripts/lib/paths.mjs');
const { stopRun } = await import('../scripts/lib/instance.mjs');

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

function readUntil(stream: Readable, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (!buffer.includes(expected)) return;
      cleanup();
      resolve();
    };
    const onEnd = () => { cleanup(); reject(new Error(`stream closed before ${JSON.stringify(expected)}`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

describe.skipIf(process.platform === 'win32')('stop with real processes', () => {
  it('ends the run\'s server with its group and leaves processes that mention the run alone', async () => {
    const runDir = path.join(temp('runs'), '111-run');
    // The log exists before `tail -f` opens it; a missing file would end `tail` on its own.
    mkdirSync(runDir, { recursive: true });
    const logPath = path.join(runDir, 'server.log');
    writeFileSync(logPath, '');
    const logFd = openSync(logPath, 'a');
    try {
      // The server leads its group and starts a child, as server.mts starts yt-dlp.
      const serverScript = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE_PROCESS_SOURCE)}], { stdio: 'ignore' }); ${IDLE_PROCESS_SOURCE}`;
      const server = start(process.execPath, ['-e', serverScript, 'server.mts', runMarker(runDir)], { detached: true });
      const nodeDecoy = start(process.execPath, ['-e', ECHO, 'flow.mjs', runMarker(runDir)], {
        detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      const tailDecoy = start('tail', ['-f', logPath], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const evidence = temp('evidence');
      writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ kind: 'web', issue: '111', runDir, evidence, ports: { slot: 0 }, pid: server.pid }));
      await started(server.pid!, runMarker(runDir));
      const tailReady = readUntil(tailDecoy.stdout!, 'ready');
      writeSync(logFd, 'ready\n');
      await tailReady;

      const result = await stopRun(runDir);

      expect(result).toEqual({ runDir, removed: true, evidence });
      expect(alive(server.pid!)).toBe(false);
      expect(() => process.kill(-server.pid!, 0)).toThrow();

      const nodeReply = readUntil(nodeDecoy.stdout!, 'still-alive');
      nodeDecoy.stdin!.write('still-alive\n');
      await nodeReply;
      const tailReply = readUntil(tailDecoy.stdout!, 'still-alive');
      writeSync(logFd, 'still-alive\n');
      await tailReply;
    } finally {
      closeSync(logFd);
    }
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
