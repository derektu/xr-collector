import { fork } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MAX_FILE_BYTES, MAX_OUTPUT_CHARS, MAX_PDF_PAGES } from '../../shared/files/file-limits.js';
import { backgroundTimers, type Timers } from '../../shared/lib/time.js';
import type { WorkerProcess, WorkerSpawner } from '../../shared/lib/worker-process-types.js';
import type {
  FileExtractionOptions,
  FileExtractionResult,
  FileExtractor,
  FileExtractorOptions,
  FileExtractorStats,
} from './types.js';

const DEFAULT_EXTRACTION_TIMEOUT_MS = 60_000;
const DEFAULT_EXTRACTION_CONCURRENCY = 2;

const KILL_FALLBACK_MS = 1_000;
const SHUTDOWN_GRACE_MS = 300;
const TERMINATE_WAIT_CAP_MS = 1_500;

const RUNNING_FROM_SOURCE = new URL(import.meta.url).pathname.endsWith('.ts');
const DEFAULT_WORKER_SCRIPT = fileURLToPath(
  new URL(RUNNING_FROM_SOURCE ? './worker.ts' : './worker.js', import.meta.url),
);

const nodeForkSpawner: WorkerSpawner = (scriptPath, options) => {
  const needsTsx = scriptPath.endsWith('.ts');
  const child = fork(scriptPath, [], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: options.env,
    ...(needsTsx ? { execArgv: ['--import', 'tsx'] } : {}),
  });
  return {
    stderr: child.stderr,
    send(message) {
      if (!child.connected) throw new Error('Worker IPC channel is disconnected');
      child.send(message as Parameters<typeof child.send>[0]);
    },
    kill() {
      try { child.kill('SIGKILL'); } catch { }
    },
    onMessage(listener) {
      child.on('message', listener);
    },
    onError(listener) {
      child.on('error', listener);
    },
    onExit(listener) {
      child.on('exit', (code, signal) => listener(code, signal));
    },
    onceExit(listener) {
      child.once('exit', () => listener());
    },
    hasExited() {
      return child.exitCode !== null || child.signalCode !== null;
    },
  };
};

interface WorkerResultMessage {
  type: 'result';
  id: number;
  result: FileExtractionResult;
  rssMB?: number | null;
}

function isWorkerResultMessage(value: unknown): value is WorkerResultMessage {
  return typeof value === 'object'
    && value !== null
    && 'type' in value
    && value.type === 'result'
    && 'id' in value
    && typeof value.id === 'number'
    && 'result' in value
    && typeof value.result === 'object'
    && value.result !== null;
}

interface ActiveJob {
  id: number;
  resolve: (result: FileExtractionResult) => void;
  onSettled: () => void;
  startedAt: number;
  deadlineAt: number;
  timeoutMs: number;
  timedOut: boolean;
  aborted: boolean;
  settled: boolean;
  cancelTimer: (() => void) | null;
  cancelAbort: (() => void) | null;
}

interface QueuedTask {
  id: number;
  filePath: string;
  options: FileExtractionOptions;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  resolve: (result: FileExtractionResult) => void;
  cancelQueueAbort?: () => void;
}

function elapsedSince(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 10) / 10;
}

class PerFileSlot {
  busy = false;
  spawns = 0;
  crashes = 0;
  timeouts = 0;
  private child: WorkerProcess | null = null;
  private activeJob: ActiveJob | null = null;
  private readonly terminating = new Set<WorkerProcess>();

  constructor(
    private readonly workerScript: string,
    private readonly spawnWorker: WorkerSpawner,
    private readonly timers: Timers,
  ) {}

  run(
    id: number,
    filePath: string,
    options: FileExtractionOptions,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onSettled: () => void,
  ): Promise<FileExtractionResult> {
    this.busy = true;
    return new Promise((resolve) => {
      const startedAt = performance.now();
      const job: ActiveJob = {
        id,
        resolve,
        onSettled,
        startedAt,
        deadlineAt: startedAt + timeoutMs,
        timeoutMs,
        timedOut: false,
        aborted: false,
        settled: false,
        cancelTimer: null,
        cancelAbort: null,
      };
      this.activeJob = job;

      if (signal?.aborted) {
        job.aborted = true;
        this.settleActiveJob(job, {
          ok: false,
          code: 'extraction_failed',
          message: '檔案擷取已取消。',
          engine: null,
          elapsedMs: 0,
          workerRssMB: null,
        });
        return;
      }

      let child: WorkerProcess;
      try {
        child = this.spawnChild();
      } catch (error) {
        this.crashes += 1;
        const detail = error instanceof Error ? error.message : String(error);
        this.settleActiveJob(job, {
          ok: false,
          code: 'extraction_failed',
          message: `轉換程序無法啟動（${detail}）。`,
          engine: null,
          elapsedMs: elapsedSince(startedAt),
          workerRssMB: null,
        });
        return;
      }

      if (signal) {
        const onAbort = () => {
          if (job.settled) return;
          job.aborted = true;
          this.terminateChild(true);
          this.settleActiveJob(job, {
            ok: false,
            code: 'extraction_failed',
            message: '檔案擷取已取消。',
            engine: null,
            elapsedMs: elapsedSince(startedAt),
            workerRssMB: null,
          });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        job.cancelAbort = () => signal.removeEventListener('abort', onAbort);
      }

      job.cancelTimer = this.timers.after(timeoutMs, () => {
        if (job.settled) return;
        job.timedOut = true;
        this.timeouts += 1;
        child.kill();
        this.timers.after(KILL_FALLBACK_MS, () => {
          if (job.settled) return;
          if (this.child === child) this.child = null;
          this.settleActiveJob(job, {
            ok: false,
            code: 'extraction_timeout',
            message: `檔案轉換超過上限時間（${job.timeoutMs} ms），已中止工作程序。`,
            engine: null,
            elapsedMs: elapsedSince(startedAt),
            workerRssMB: null,
          });
        });
      });

      const { signal: _signal, ...serializableOptions } = options;
      try {
        child.send({ type: 'convert', id, filePath, options: serializableOptions });
      } catch (error) {
        this.crashes += 1;
        this.terminateChild(true);
        const detail = error instanceof Error ? error.message : String(error);
        this.settleActiveJob(job, {
          ok: false,
          code: 'extraction_failed',
          message: `送出轉換工作失敗（${detail}）。`,
          engine: null,
          elapsedMs: elapsedSince(startedAt),
          workerRssMB: null,
        });
      }
    });
  }

  async close(): Promise<void> {
    const job = this.activeJob;
    if (job && !job.settled) {
      job.settled = true;
      job.cancelTimer?.();
      job.cancelAbort?.();
      this.activeJob = null;
      this.busy = false;
      job.resolve({
        ok: false,
        code: 'extraction_failed',
        message: '檔案轉換器已關閉，已中止進行中的工作。',
        engine: null,
        elapsedMs: elapsedSince(job.startedAt),
        workerRssMB: null,
      });
    }
    const exits: Promise<void>[] = [];
    const current = this.terminateChild(true);
    if (current) exits.push(current);
    for (const previous of [...this.terminating]) {
      previous.kill();
      exits.push(new Promise((resolve) => {
        if (previous.hasExited()) {
          resolve();
          return;
        }
        const cancel = this.timers.after(KILL_FALLBACK_MS, resolve);
        previous.onceExit(() => {
          cancel();
          resolve();
        });
      }));
    }
    this.busy = false;
    await Promise.all(exits);
  }

  private settleActiveJob(job: ActiveJob, payload: FileExtractionResult): boolean {
    if (job.settled) return false;
    job.settled = true;
    job.cancelTimer?.();
    job.cancelAbort?.();
    if (this.activeJob === job) {
      this.activeJob = null;
    }
    this.busy = false;
    job.resolve(payload);
    job.onSettled();
    return true;
  }

  private spawnChild(): WorkerProcess {
    if (this.child) this.terminateChild(true);
    const child = this.spawnWorker(this.workerScript, {
      env: { ...process.env, XR_DOC_PARENT_PID: String(process.pid) },
    });
    this.spawns += 1;
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Uint8Array | string) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      stderrTail = (stderrTail + text).slice(-1200);
    });

    child.onMessage((message) => {
      if (this.child !== child || !isWorkerResultMessage(message)) return;
      const job = this.activeJob;
      if (!job || job.settled || message.id !== job.id) return;
      if (job.timedOut || job.aborted || performance.now() > job.deadlineAt) return;
      this.terminateChild(false);
      this.settleActiveJob(job, { ...message.result, workerRssMB: message.rssMB ?? null });
    });

    child.onError((error) => {
      if (this.child !== child) return;
      this.child = null;
      const job = this.activeJob;
      if (!job || job.settled) return;
      this.crashes += 1;
      this.settleActiveJob(job, {
        ok: false,
        code: 'extraction_failed',
        message: `轉換程序啟動或通訊失敗（${error.message}）。`,
        engine: null,
        exitCode: null,
        signal: null,
        stderr: stderrTail.trim() || null,
        elapsedMs: elapsedSince(job.startedAt),
        workerRssMB: null,
      });
    });

    child.onExit((exitCode, signal) => {
      this.terminating.delete(child);
      if (this.child !== child) return;
      this.child = null;
      const job = this.activeJob;
      if (!job || job.settled) return;
      if (job.timedOut) {
        this.settleActiveJob(job, {
          ok: false,
          code: 'extraction_timeout',
          message: `檔案轉換超過上限時間（${job.timeoutMs} ms），已中止工作程序。`,
          engine: null,
          elapsedMs: elapsedSince(job.startedAt),
          workerRssMB: null,
        });
      } else {
        this.crashes += 1;
        this.settleActiveJob(job, {
          ok: false,
          code: 'extraction_failed',
          message: `轉換程序異常中止（exit=${exitCode}, signal=${signal}）。`,
          engine: null,
          exitCode,
          signal,
          stderr: stderrTail.trim() || null,
          elapsedMs: elapsedSince(job.startedAt),
          workerRssMB: null,
        });
      }
    });

    this.child = child;
    return child;
  }

  private terminateChild(forceImmediate: boolean): Promise<void> | null {
    if (!this.child) return null;
    const child = this.child;
    this.child = null;
    this.terminating.add(child);

    const exitPromise = new Promise<void>((resolve) => {
      if (child.hasExited()) {
        this.terminating.delete(child);
        resolve();
        return;
      }
      let cancelKill: (() => void) | null = null;
      let cancelWait: (() => void) | null = null;
      const done = () => {
        cancelKill?.();
        cancelWait?.();
        this.terminating.delete(child);
        resolve();
      };
      child.onceExit(done);
      cancelWait = this.timers.after(TERMINATE_WAIT_CAP_MS, done);
      if (!forceImmediate) {
        cancelKill = this.timers.after(SHUTDOWN_GRACE_MS, () => child.kill());
      }
    });

    if (forceImmediate) {
      child.kill();
    } else {
      try {
        child.send({ type: 'shutdown' });
      } catch {
        child.kill();
      }
    }
    return exitPromise;
  }
}

/**
 * Runs every file conversion in a dedicated per-file child process so a malformed, hanging,
 * or crashing file never affects the host process or other imports.
 */
export function createFileExtractor(options: FileExtractorOptions = {}): FileExtractor {
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_EXTRACTION_CONCURRENCY);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
  const defaultMaxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const defaultMaxOutputChars = options.maxOutputChars === undefined ? MAX_OUTPUT_CHARS : options.maxOutputChars;
  const defaultMaxPdfPages = options.maxPdfPages ?? MAX_PDF_PAGES;
  const spawnWorker = options.spawnWorker ?? nodeForkSpawner;
  const timers = options.timers ?? backgroundTimers;

  const slots = Array.from({ length: concurrency }, () => new PerFileSlot(DEFAULT_WORKER_SCRIPT, spawnWorker, timers));
  const queue: QueuedTask[] = [];
  let nextId = 1;
  let closed = false;

  function drain(): void {
    if (closed) return;
    for (const slot of slots) {
      if (slot.busy) continue;
      const item = queue.shift();
      if (!item) break;
      item.cancelQueueAbort?.();
      slot.run(item.id, item.filePath, item.options, item.timeoutMs, item.signal, drain)
        .then(item.resolve)
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          item.resolve({
            ok: false,
            code: 'extraction_failed',
            message: detail,
            engine: null,
            elapsedMs: 0,
            workerRssMB: null,
          });
        });
    }
  }

  async function extract(filePath: string, callOptions: FileExtractionOptions = {}): Promise<FileExtractionResult> {
    if (closed) {
      return {
        ok: false,
        code: 'extraction_failed',
        message: '檔案轉換器已關閉。',
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      };
    }
    if (callOptions.signal?.aborted) {
      return {
        ok: false,
        code: 'extraction_failed',
        message: '檔案擷取已取消。',
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      };
    }

    const maxFileBytes = callOptions.maxFileBytes ?? defaultMaxFileBytes;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: 'extraction_failed',
        message: `無法存取檔案（${detail}）。`,
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      };
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        code: 'extraction_failed',
        message: '指定路徑不是一般檔案。',
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      };
    }
    if (stat.size > maxFileBytes) {
      return {
        ok: false,
        code: 'file_too_large',
        message: `檔案大小超過上限（${stat.size} > ${maxFileBytes} bytes）。`,
        engine: null,
        sourceBytes: stat.size,
        elapsedMs: 0,
        workerRssMB: null,
      };
    }

    const timeoutMs = callOptions.timeoutMs ?? defaultTimeoutMs;
    const mergedOptions: FileExtractionOptions = {
      maxFileBytes,
      maxOutputChars: callOptions.maxOutputChars === undefined ? defaultMaxOutputChars : callOptions.maxOutputChars,
      maxPdfPages: callOptions.maxPdfPages ?? defaultMaxPdfPages,
      ...callOptions,
    };
    const id = nextId;
    nextId += 1;

    return new Promise((resolve) => {
      const task: QueuedTask = {
        id,
        filePath,
        options: mergedOptions,
        timeoutMs,
        signal: callOptions.signal,
        resolve,
      };
      if (callOptions.signal) {
        const signal = callOptions.signal;
        const onAbort = () => {
          const index = queue.indexOf(task);
          if (index >= 0) {
            queue.splice(index, 1);
            resolve({
              ok: false,
              code: 'extraction_failed',
              message: '檔案擷取已取消。',
              engine: null,
              elapsedMs: 0,
              workerRssMB: null,
            });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        task.cancelQueueAbort = () => signal.removeEventListener('abort', onAbort);
      }
      queue.push(task);
      drain();
    });
  }

  function stats(): FileExtractorStats {
    return {
      concurrency: slots.length,
      queued: queue.length,
      spawns: slots.reduce((sum, slot) => sum + slot.spawns, 0),
      crashes: slots.reduce((sum, slot) => sum + slot.crashes, 0),
      timeouts: slots.reduce((sum, slot) => sum + slot.timeouts, 0),
    };
  }

  async function close(): Promise<void> {
    closed = true;
    while (queue.length > 0) {
      const item = queue.shift()!;
      item.cancelQueueAbort?.();
      item.resolve({
        ok: false,
        code: 'extraction_failed',
        message: '檔案轉換器已關閉。',
        engine: null,
        elapsedMs: 0,
        workerRssMB: null,
      });
    }
    await Promise.all(slots.map((slot) => slot.close()));
  }

  return { extract, stats, close };
}
