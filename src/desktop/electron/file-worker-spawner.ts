import { utilityProcess } from 'electron';
import type { WorkerProcess, WorkerSpawner, WorkerStderrStream } from '../../shared/lib/worker-process-types.js';

interface ElectronUtilityChild {
  readonly stderr: WorkerStderrStream | null;
  postMessage(message: unknown): void;
  kill(): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
}

type ElectronUtilityFork = (
  scriptPath: string,
  args: string[],
  options: {
    stdio: ['ignore', 'ignore', 'pipe'];
    env: Record<string, string>;
    serviceName: string;
  },
) => ElectronUtilityChild;

export function createElectronWorkerSpawner(fork: ElectronUtilityFork): WorkerSpawner {
  return (scriptPath, options): WorkerProcess => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined) env[key] = value;
    }
    const child = fork(scriptPath, [], {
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
}

// External: Electron's utilityProcess.fork runs a Node child process outside the renderer sandbox.
// https://www.electronjs.org/docs/latest/api/utility-process
export const electronWorkerSpawner: WorkerSpawner = createElectronWorkerSpawner(
  (scriptPath, args, options) => utilityProcess.fork(scriptPath, args, options),
);
