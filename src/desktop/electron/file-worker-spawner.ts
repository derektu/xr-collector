import { utilityProcess } from 'electron';
import type { WorkerProcess, WorkerSpawner } from '../../shared/lib/worker-process-types.js';

// External: Electron's utilityProcess.fork runs a Node child process outside the renderer sandbox.
// https://www.electronjs.org/docs/latest/api/utility-process
export const electronWorkerSpawner: WorkerSpawner = (scriptPath, options): WorkerProcess => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (value !== undefined) env[key] = value;
  }
  const child = utilityProcess.fork(scriptPath, [], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env,
    serviceName: 'XR Collector File Extractor',
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  return {
    stderr: child.stderr,
    send(message) {
      child.postMessage(message);
    },
    kill() {
      try { child.kill(); } catch { }
    },
    onMessage(listener) {
      child.on('message', listener);
    },
    onError(listener) {
      child.on('error', (type, location, report) => {
        listener(new Error(`${type} at ${location}: ${report.slice(0, 300)}`));
      });
    },
    onExit(listener) {
      child.on('exit', (code) => listener(code, null));
    },
    onceExit(listener) {
      child.once('exit', () => listener());
    },
    hasExited() {
      return exited;
    },
  };
};
