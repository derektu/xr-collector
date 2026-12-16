/** Minimal readable stderr stream surface observed on a spawned worker process. */
export interface WorkerStderrStream {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
}

/** A running child process that exchanges structured messages with its parent. */
export interface WorkerProcess {
  readonly stderr: WorkerStderrStream | null;
  send(message: unknown): void;
  kill(): void;
  onMessage(listener: (message: unknown) => void): void;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  onceExit(listener: () => void): void;
  hasExited(): boolean;
}

/** Options passed to a worker spawner when starting an isolated child process. */
export interface WorkerSpawnOptions {
  env: Readonly<Record<string, string | undefined>>;
}

/** Starts one isolated child process running `scriptPath` (Node `fork` or Electron `utilityProcess.fork`). */
export type WorkerSpawner = (scriptPath: string, options: WorkerSpawnOptions) => WorkerProcess;
