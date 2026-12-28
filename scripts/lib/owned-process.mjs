import { spawn } from 'node:child_process';
import { waitFor, WaitTimeout } from './wait.mjs';

const TERMINATION_WAIT = { timeout: 5_000, interval: 25 };

/**
 * Runs `command` in its own process group (POSIX) or tree (Windows). Aborting `signal` terminates
 * the entire process tree before rejecting with the abort reason. Resolves with `{ exitCode, stdout, stderr }`.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   cwd?: string;
 *   environment?: NodeJS.ProcessEnv;
 *   stdio?: import('node:child_process').StdioOptions;
 *   signal?: AbortSignal;
 *   platform?: NodeJS.Platform;
 *   onStart?: (pid: number) => void;
 *   spawn?: (command: string, args: string[], options?: Record<string, unknown>) => {
 *     pid?: number | undefined;
 *     stdout?: import('node:events').EventEmitter | null;
 *     stderr?: import('node:events').EventEmitter | null;
 *     once: import('node:events').EventEmitter['once'];
 *   };
 *   killGroup?: (pid: number, signal: NodeJS.Signals) => void;
 *   groupExists?: (pid: number) => boolean;
 *   runTaskkill?: (pid: number, options: unknown) => Promise<void>;
 *   spawnTaskkill?: typeof spawn;
 * }} [options]
 * @returns {Promise<{ exitCode: number; stdout: string; stderr: string }>}
 */
export async function runOwnedProcess(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const signal = options.signal;
  if (signal?.aborted) throw signal.reason ?? new Error('Owned process was aborted before launch.');
  return new Promise((resolve, reject) => {
    const child = (options.spawn ?? spawn)(command, args, {
      cwd: options.cwd,
      env: options.environment,
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
    });
    if (Number.isInteger(child.pid)) options.onStart?.(child.pid);
    let stdout = '';
    let stderr = '';
    let spawnError = null;
    let abortReason = null;
    let termination = null;
    let settled = false;
    const settle = (callback, value) => { if (!settled) { settled = true; callback(value); } };
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (error) => { spawnError = error; });
    const onAbort = () => {
      abortReason ??= signal.reason ?? new Error('Owned process was aborted.');
      if (Number.isInteger(child.pid)) {
        termination ??= terminateOwnedProcessTree(child.pid, { ...options, platform });
        termination.catch((error) => {
          signal?.removeEventListener('abort', onAbort);
          settle(reject, error);
        });
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.once('close', async (code) => {
      signal?.removeEventListener('abort', onAbort);
      try { if (termination) await termination; }
      catch { return; }
      if (abortReason) { settle(reject, abortReason); return; }
      if (spawnError) { settle(reject, spawnError); return; }
      settle(resolve, { exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Terminates a POSIX process group (`SIGTERM`, then `SIGKILL` after 5s) or a Windows process tree
 * (`taskkill.exe /PID <pid> /T /F`).
 *
 * @param {number} pid
 * @param {{
 *   platform?: NodeJS.Platform;
 *   killGroup?: (pid: number, signal: NodeJS.Signals) => void;
 *   groupExists?: (pid: number) => boolean;
 *   runTaskkill?: (pid: number, options: unknown) => Promise<void>;
 *   spawnTaskkill?: typeof spawn;
 * }} [options]
 * @returns {Promise<void>}
 */
export async function terminateOwnedProcessTree(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    await (options.runTaskkill ?? runTaskkill)(pid, options);
    return;
  }
  const send = options.killGroup ?? ((target, signal) => process.kill(-target, signal));
  const exists = options.groupExists ?? ((target) => {
    try { process.kill(-target, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
  });
  if (!await sendGroupSignal(pid, 'SIGTERM', send)) return;
  if (await waitUntilGone(pid, exists)) return;
  if (!await sendGroupSignal(pid, 'SIGKILL', send)) return;
  if (!await waitUntilGone(pid, exists)) throw new Error(`POSIX process group ${pid} remained alive after SIGKILL.`);
}

async function runTaskkill(pid, options) {
  const taskkill = options.spawnTaskkill ?? spawn;
  await new Promise((resolve, reject) => {
    const child = taskkill('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout?.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`taskkill.exe exited with status ${code}: ${output.trim() || 'no diagnostic output'}`)));
  });
}

async function waitUntilGone(pid, exists) {
  try {
    return await waitFor(() => !exists(pid), `process group ${pid} to exit`, TERMINATION_WAIT);
  } catch (error) {
    if (error instanceof WaitTimeout) return false;
    throw error;
  }
}

async function sendGroupSignal(pid, signal, send) {
  const sent = () => {
    try { send(pid, signal); return 'sent'; }
    catch (error) { if (error.code === 'ESRCH') return 'gone'; throw error; }
  };
  return await waitFor(sent, `${signal} to reach process group ${pid}`, { ...TERMINATION_WAIT, retryOn: (error) => error.code === 'EPERM' }) === 'sent';
}
