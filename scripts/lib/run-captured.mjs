import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Spawns `command` with `args`, captures `stdout` and `stderr`, and rejects with an error carrying
 * `exitCode` when the process exits non-zero or `signal` aborts. Command arguments are omitted
 * from error messages so secrets passed on the command line are never echoed.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string; environment?: NodeJS.ProcessEnv; signal?: AbortSignal }} [options]
 * @returns {Promise<{ stdout: string; stderr: string }>}
 */
export function runCaptured(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error(`${path.basename(command)} was aborted.`));
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', (error) => settle(reject, options.signal?.aborted ? (options.signal.reason ?? error) : error));
    child.once('close', (code, signal) => {
      if (options.signal?.aborted) { settle(reject, options.signal.reason ?? new Error(`${path.basename(command)} was aborted.`)); return; }
      if (code === 0) settle(resolve, { stdout, stderr });
      else settle(reject, Object.assign(
        new Error(`${path.basename(command)} exited with status ${code}${signal ? ` (${signal})` : ''}: ${(stderr || stdout).trim() || 'no diagnostic output'}`),
        { exitCode: code },
      ));
    });
  });
}
