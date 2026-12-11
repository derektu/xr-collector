import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/**
 * Node source that keeps a child process alive without timers or sleeps until a signal ends it.
 */
export const IDLE_CHILD_SOURCE = 'new MessageChannel().port1.onmessage = () => {}';

/** Spawns a Node child process that stays idle until the test or the product ends it. */
export function spawnIdleChild(options: SpawnOptions = {}, extraArgs: string[] = []): ChildProcess {
  return spawn(process.execPath, ['-e', IDLE_CHILD_SOURCE, ...extraArgs], options);
}
