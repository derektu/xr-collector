import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { deadline, waitFor, WaitTimeout } from './wait.mjs';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const TERMINATION_WAIT = { timeout: 5_000, interval: 25 };

/**
 * A command ended before it finished on its own: it ran past its limit, or this process got SIGINT,
 * SIGTERM or SIGHUP. Its process group (or process tree on Windows) has been ended by then.
 * `pid` is the command's own process, `exitCode` the code to exit with: 1 past the limit, 128 plus
 * the signal's number when interrupted.
 */
export class StoppedRun extends Error {
  constructor(message, { pid, exitCode }) {
    super(message);
    this.name = 'StoppedRun';
    this.pid = pid;
    this.exitCode = exitCode;
  }
}

/**
 * Runs `command` with `args` as `name` in its own process group (a process tree on Windows), with
 * the output going to this process's own, and resolves with its exit code. After `limit`
 * milliseconds, or on SIGINT, SIGTERM or SIGHUP to this process, it ends the command's group and
 * rejects with a `StoppedRun`. When the command exits on POSIX, any processes left in its group
 * are ended silently without changing the exit code. A detached child is not ended.
 *
 * @param {string} name
 * @param {string} command
 * @param {string[]} args
 * @param {{ limit?: number; environment?: NodeJS.ProcessEnv; deadline?: (ms: number) => AbortSignal }} [options]
 */
export async function runWithinLimit(name, command, args, { limit, environment, deadline: makeDeadline = deadline } = {}) {
  const controller = new AbortController();
  let pid;
  const stop = (message, exitCode) => {
    if (controller.signal.aborted) return;
    controller.abort(new StoppedRun(message, { pid, exitCode }));
  };
  const onTimeout = () => stop(`${name} ran past its limit of ${formatLimit(limit)}`, 1);
  const onSignal = (signal) => stop(`${name} was interrupted (${signal})`, 128 + constants.signals[signal]);
  const timeout = makeDeadline(limit);
  timeout.addEventListener('abort', onTimeout, { once: true });
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    const exitCode = await runOwnedChild(command, args, {
      environment,
      signal: controller.signal,
      onStart: (childPid) => { pid = childPid; },
    });
    if (process.platform !== 'win32' && Number.isInteger(pid)) {
      await terminateProcessTree(pid).catch((error) => {
        console.error(`Warning: failed to clean up process group for ${name}: ${error instanceof Error ? error.message : error}`);
      });
    }
    return exitCode;
  } finally {
    timeout.removeEventListener('abort', onTimeout);
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

const formatLimit = (ms) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms} ms`);

function runOwnedChild(command, args, { environment, signal, onStart }) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: environment,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    if (Number.isInteger(child.pid)) onStart(child.pid);
    let spawnError = null;
    let abortReason = null;
    let termination = null;
    child.once('error', (error) => { spawnError = error; });
    const onAbort = () => {
      abortReason ??= signal.reason;
      if (Number.isInteger(child.pid)) {
        termination ??= terminateProcessTree(child.pid);
        termination.catch((error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        });
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.once('close', async (code) => {
      signal.removeEventListener('abort', onAbort);
      try { if (termination) await termination; }
      catch { return; }
      if (abortReason) { reject(abortReason); return; }
      if (spawnError) { reject(spawnError); return; }
      resolve(code ?? 1);
    });
  });
}

async function terminateProcessTree(pid) {
  if (process.platform === 'win32') {
    await runTaskkill(pid);
    return;
  }
  if (!await sendGroupSignal(pid, 'SIGTERM')) return;
  if (await waitUntilGroupGone(pid)) return;
  if (!await sendGroupSignal(pid, 'SIGKILL')) return;
  if (!await waitUntilGroupGone(pid)) throw new Error(`POSIX process group ${pid} remained alive after SIGKILL.`);
}

function runTaskkill(pid) {
  return new Promise((resolve, reject) => {
    const child = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout?.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`taskkill.exe exited with status ${code}: ${output.trim() || 'no diagnostic output'}`)));
  });
}

function groupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
}

async function waitUntilGroupGone(pid) {
  try {
    return await waitFor(() => !groupExists(pid), `process group ${pid} to exit`, TERMINATION_WAIT);
  } catch (error) {
    if (error instanceof WaitTimeout) return false;
    throw error;
  }
}

async function sendGroupSignal(pid, signal) {
  const send = () => {
    try { process.kill(-pid, signal); return 'sent'; }
    catch (error) { if (error?.code === 'ESRCH') return 'gone'; throw error; }
  };
  return await waitFor(send, `${signal} to reach process group ${pid}`, {
    ...TERMINATION_WAIT,
    retryOn: (error) => error?.code === 'EPERM',
  }) === 'sent';
}
