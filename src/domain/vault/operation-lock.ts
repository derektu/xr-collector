import { CollectorError, type CollectorErrorCode } from '../../shared/lib/collector-error.js';
import type {
  ExportResult, ImportResult, PartialImportFailure, RelocationResult, TransferOperation, TransferOperationCompleted,
  TransferOperationStatus, TransferRunningState,
} from '../../shared/vault/vault-types.js';

export type OperationStatus = TransferOperationStatus;

export interface OperationFailure {
  message: string;
  errorCode?: CollectorErrorCode | null;
  partialImport?: PartialImportFailure | null;
}

export interface OperationReporter {
  progress(state: TransferRunningState, message: string, files?: { completed: number; total: number }): void;
  files(completed: number, total?: number): void;
}

type OperationRunBase<O extends TransferOperation, C, T> = {
  operation: O;
  body: (reporter: OperationReporter) => Promise<C & { value: T; message: string }>;
  failed: (error: unknown) => OperationFailure;
};

export type OperationRun<T> =
  | OperationRunBase<'export', { result: ExportResult }, T>
  | OperationRunBase<'import', { result: ImportResult }, T>
  | OperationRunBase<'open' | 'create', { result: RelocationResult }, T>
  | OperationRunBase<'preview', object, T>;

interface LockDependencies {
  hold(): Promise<() => void>;
  idle(): Promise<void>;
  suspend(value: boolean): void;
  changed?: () => void;
}

export class VaultOperationLock {
  private current: OperationStatus = { state: 'idle', message: '' };
  private get value(): OperationStatus { return this.current; }
  private set value(next: OperationStatus) {
    this.current = next;
    this.dependencies.changed?.();
  }
  private running = false;
  private releaseHold: (() => void) | null = null;
  private writes = 0;
  private active: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: LockDependencies) {}

  status(): OperationStatus { return structuredClone(this.value); }
  finished(): Promise<void> { return this.active; }
  isLocked(): boolean { return this.running; }

  enterWrite(): () => void {
    if (this.running) throw this.busyWrite();
    this.writes += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.writes -= 1;
    };
  }

  start<T>(run: OperationRun<T>): Promise<T> {
    this.acquire(run.operation);
    const task = this.perform(run);
    this.active = task.then(() => undefined, () => undefined);
    return task;
  }

  setIdle(message: string): void {
    if (this.running) throw this.busyWrite();
    this.value = { state: 'idle', message };
  }

  private acquire(operation: TransferOperation): void {
    if (this.running || this.writes) {
      throw new CollectorError('vault_busy', '正在進行其他知識庫操作，請等它完成後再試。');
    }
    this.running = true;
    this.dependencies.suspend(true);
    this.value = {
      state: 'waiting', operation, message: '正在等待目前的收集步驟完成…', completedFiles: 0, totalFiles: 0,
    };
  }

  private async perform<T>(run: OperationRun<T>): Promise<T> {
    const reporter: OperationReporter = {
      progress: (state, message, files) => {
        const current = this.current;
        const counts = isRunning(current) ? { completedFiles: current.completedFiles, totalFiles: current.totalFiles } : { completedFiles: 0, totalFiles: 0 };
        this.value = {
          state, operation: run.operation, message,
          ...(files ? { completedFiles: files.completed, totalFiles: files.total } : counts),
        };
      },
      files: (completed, total) => {
        const current = this.current;
        if (!isRunning(current)) return;
        this.value = { ...current, completedFiles: completed, totalFiles: total ?? current.totalFiles };
      },
    };
    try {
      this.releaseHold = await this.dependencies.hold();
      await this.dependencies.idle();
      const completed = await this.execute(run, reporter);
      this.release();
      this.value = completed.status;
      return completed.value;
    } catch (error) {
      this.release();
      const failed = run.failed(error);
      this.value = {
        state: 'error', operation: run.operation, message: failed.message,
        errorCode: failed.errorCode ?? (error instanceof CollectorError ? error.code : null),
        partialImport: failed.partialImport ?? null,
      };
      throw error;
    }
  }

  private async execute<T>(run: OperationRun<T>, reporter: OperationReporter): Promise<{ value: T; status: TransferOperationCompleted }> {
    switch (run.operation) {
      case 'export': {
        const done = await run.body(reporter);
        return { value: done.value, status: { state: 'completed', operation: 'export', message: done.message, result: done.result } };
      }
      case 'import': {
        const done = await run.body(reporter);
        return { value: done.value, status: { state: 'completed', operation: 'import', message: done.message, result: done.result } };
      }
      case 'open':
      case 'create': {
        const done = await run.body(reporter);
        return { value: done.value, status: { state: 'completed', operation: run.operation, message: done.message, result: done.result } };
      }
      case 'preview': {
        const done = await run.body(reporter);
        return { value: done.value, status: { state: 'completed', operation: 'preview', message: done.message } };
      }
    }
  }

  private release(): void {
    const releaseHold = this.releaseHold;
    this.releaseHold = null;
    this.running = false;
    this.dependencies.suspend(false);
    releaseHold?.();
  }

  private busyWrite(): CollectorError {
    const operation = this.value.state === 'idle' ? null : this.value.operation;
    return new CollectorError('vault_busy', operation === 'open' || operation === 'create' ? '正在切換知識庫，請等它完成後再操作。' : '正在匯出或匯入知識庫，請等它完成後再操作。');
  }
}

function isRunning(status: OperationStatus): status is Extract<OperationStatus, { state: TransferRunningState }> {
  return status.state !== 'idle' && status.state !== 'completed' && status.state !== 'error';
}
