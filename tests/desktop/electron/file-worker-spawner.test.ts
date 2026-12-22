// Broken, Electron utilityProcess file extraction passes undefined env entries, drops IPC messages or exit state, misformats error reports, or throws on kill().
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createElectronWorkerSpawner } from '../../../src/desktop/electron/file-worker-spawner.js';

interface RecordedForkCall {
  scriptPath: string;
  args: string[];
  options: {
    stdio: ['ignore', 'ignore', 'pipe'];
    env: Record<string, string>;
    serviceName: string;
  };
}

class FakeUtilityChild extends EventEmitter {
  readonly stderr = { on: vi.fn() };
  readonly posted: unknown[] = [];
  readonly killSpy;

  constructor(options: { killThrows?: boolean } = {}) {
    super();
    this.killSpy = vi.fn(() => {
      if (options.killThrows) throw new Error('process already gone');
      return true;
    });
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  kill(): boolean {
    return this.killSpy();
  }
}

function makeFakeChild(options: { killThrows?: boolean } = {}) {
  const child = new FakeUtilityChild(options);
  return {
    emitter: child,
    posted: child.posted,
    kill: child.killSpy,
    stderr: child.stderr,
    child,
  };
}

describe('createElectronWorkerSpawner', () => {
  it('filters undefined env entries, forwards fork options and stderr, and bridges postMessage and message events', () => {
    const calls: RecordedForkCall[] = [];
    const fake = makeFakeChild();
    const spawner = createElectronWorkerSpawner((scriptPath, args, options) => {
      calls.push({ scriptPath, args, options });
      return fake.child;
    });

    const worker = spawner('/app/extract-worker.js', {
      env: { KEEP: 'value', EMPTY: '', DROP: undefined },
    });

    expect(calls).toEqual([{
      scriptPath: '/app/extract-worker.js',
      args: [],
      options: {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { KEEP: 'value', EMPTY: '' },
        serviceName: 'XR Collector File Extractor',
      },
    }]);
    expect(worker.stderr).toBe(fake.stderr);

    worker.send({ id: 1, filePath: '/tmp/sample.pdf' });
    expect(fake.posted).toEqual([{ id: 1, filePath: '/tmp/sample.pdf' }]);

    const received: unknown[] = [];
    worker.onMessage((message) => received.push(message));
    fake.emitter.emit('message', { id: 1, ok: true });
    expect(received).toEqual([{ id: 1, ok: true }]);
  });

  it('converts utilityProcess error events into Error instances and truncates reports at 300 characters', () => {
    const fake = makeFakeChild();
    const spawner = createElectronWorkerSpawner(() => fake.child);
    const worker = spawner('/app/extract-worker.js', { env: {} });

    const errors: Error[] = [];
    worker.onError((error) => errors.push(error));

    fake.emitter.emit('error', 'FatalError', 'worker.js:12', 'short failure');
    const longReport = 'R'.repeat(350);
    fake.emitter.emit('error', 'OOM', 'v8', longReport);

    expect(errors).toHaveLength(2);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]?.message).toBe('FatalError at worker.js:12: short failure');
    expect(errors[1]?.message).toBe(`OOM at v8: ${'R'.repeat(300)}`);
  });

  it('tracks exit state across onExit, onceExit, and hasExited', () => {
    const fake = makeFakeChild();
    const spawner = createElectronWorkerSpawner(() => fake.child);
    const worker = spawner('/app/extract-worker.js', { env: {} });

    const exits: Array<[number | null, string | null]> = [];
    let onceCount = 0;
    worker.onExit((code, signal) => exits.push([code, signal]));
    worker.onceExit(() => { onceCount += 1; });

    expect(worker.hasExited()).toBe(false);
    fake.emitter.emit('exit', 0);
    expect(worker.hasExited()).toBe(true);
    expect(exits).toEqual([[0, null]]);
    expect(onceCount).toBe(1);

    fake.emitter.emit('exit', 1);
    expect(exits).toEqual([[0, null], [1, null]]);
    expect(onceCount).toBe(1);
  });

  it('delegates kill() to the child process and swallows errors thrown by child.kill()', () => {
    const okFake = makeFakeChild();
    const okWorker = createElectronWorkerSpawner(() => okFake.child)('/app/worker.js', { env: {} });
    okWorker.kill();
    expect(okFake.kill).toHaveBeenCalledTimes(1);

    const throwingFake = makeFakeChild({ killThrows: true });
    const throwingWorker = createElectronWorkerSpawner(() => throwingFake.child)('/app/worker.js', { env: {} });
    expect(() => throwingWorker.kill()).not.toThrow();
    expect(throwingFake.kill).toHaveBeenCalledTimes(1);
  });
});
