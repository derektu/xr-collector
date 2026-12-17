import { Worker } from 'node:worker_threads';
import { isRecord } from '../../shared/lib/records.js';
import { convertDocument } from './convert.js';
import type { FileExtractionOptions, FileExtractionResult } from './types.js';

interface ElectronParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

interface ConvertRequest {
  type: 'convert';
  id: number;
  filePath: string;
  options: FileExtractionOptions;
}

interface ShutdownRequest {
  type: 'shutdown';
}

type WorkerRequest = ConvertRequest | ShutdownRequest;

interface WorkerReply {
  type: 'result';
  id: number;
  result: FileExtractionResult;
  rssMB: number;
}

const WATCHDOG_SCRIPT = `
  const { workerData } = require('node:worker_threads');
  const sab = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    Atomics.wait(sab, 0, 0, 1000);
    try {
      process.kill(workerData.parentPid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        try { process.kill(workerData.selfPid, 'SIGKILL'); } catch {}
        process.exit(1);
      }
    }
  }
`;

function startParentWatchdog(): Worker | null {
  const parentPid = Number(process.env.XR_DOC_PARENT_PID);
  if (!Number.isInteger(parentPid) || parentPid <= 1) return null;
  try {
    const watchdog = new Worker(WATCHDOG_SCRIPT, {
      eval: true,
      workerData: { parentPid, selfPid: process.pid },
    });
    watchdog.unref();
    return watchdog;
  } catch {
    return null;
  }
}

function isElectronParentPort(value: unknown): value is ElectronParentPort {
  return isRecord(value) && typeof value.on === 'function' && typeof value.postMessage === 'function';
}

function electronParentPort(): ElectronParentPort | null {
  const candidate: unknown = 'parentPort' in process ? process.parentPort : undefined;
  return isElectronParentPort(candidate) ? candidate : null;
}

function sendReply(port: ElectronParentPort | null, payload: WorkerReply): void {
  if (port) {
    try {
      port.postMessage(payload);
    } catch {
      process.exit(0);
    }
    return;
  }
  if (!process.connected || typeof process.send !== 'function') {
    process.exit(0);
  }
  try {
    process.send(payload, (error) => {
      if (error) process.exit(0);
    });
  } catch {
    process.exit(0);
  }
}

function isWorkerRequest(value: unknown): value is WorkerRequest {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  if (value.type === 'shutdown') return true;
  return value.type === 'convert' && 'id' in value && typeof value.id === 'number' && 'filePath' in value && typeof value.filePath === 'string';
}

async function handleMessage(port: ElectronParentPort | null, message: unknown): Promise<void> {
  if (!isWorkerRequest(message)) return;
  if (message.type === 'shutdown') {
    process.exit(0);
  }
  const { id, filePath, options } = message;
  try {
    const result = await convertDocument(filePath, options);
    const rssMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
    sendReply(port, { type: 'result', id, result, rssMB });
  } catch (error) {
    const rssMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const detail = error instanceof Error ? error.message : String(error);
    sendReply(port, {
      type: 'result',
      id,
      rssMB,
      result: {
        ok: false,
        code: 'extraction_failed',
        message: detail,
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      },
    });
  }
}

startParentWatchdog();

const port = electronParentPort();
if (port) {
  // External: Electron utilityProcess delivers parent messages on `process.parentPort` wrapped in `{ data }`.
  // https://www.electronjs.org/docs/latest/api/utility-process
  port.on('message', (event) => {
    void handleMessage(port, event.data);
  });
} else {
  process.on('disconnect', () => {
    process.exit(0);
  });
  process.on('message', (message) => {
    void handleMessage(null, message);
  });
}
