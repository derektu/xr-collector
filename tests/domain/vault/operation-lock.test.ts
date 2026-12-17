// Broken, an export, import or Vault switch runs over another one or over a write, or a write right after one finishes is refused as busy.
import { describe, expect, it, vi } from 'vitest';
import { VaultOperationLock } from '../../../src/domain/vault/operation-lock.js';
import { flushMicrotasks } from '../../support/wait.js';

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function lock(overrides: Partial<ConstructorParameters<typeof VaultOperationLock>[0]> = {}) {
  const suspended: boolean[] = [];
  const release = vi.fn();
  const value = new VaultOperationLock({
    hold: async () => release,
    idle: async () => undefined,
    suspend: (state) => { suspended.push(state); },
    ...overrides,
  });
  return { value, suspended, release };
}

const failure = (error: unknown) => ({ message: error instanceof Error ? error.message : 'failed' });
const exported = { exportPath: '/exports/vault.zip', exportBytes: 12 };
const relocated = { previousVaultPath: '/vaults/old', interruptedJobs: 0, resumedJobs: 0 };

describe('Vault operation lock', () => {
  it('releases collection and accepts another write before success or failure becomes observable', async () => {
    let successAtRelease: string | null = null;
    let successWriteAccepted = false;
    let successfulLock!: VaultOperationLock;
    successfulLock = new VaultOperationLock({
      hold: async () => () => {
        successAtRelease = successfulLock.status().state;
        successfulLock.enterWrite()();
        successWriteAccepted = true;
      },
      idle: async () => undefined,
      suspend: () => undefined,
    });
    expect(successfulLock.status()).toEqual({ state: 'idle', message: '' });
    await successfulLock.start({
      operation: 'export', failed: failure,
      body: async (reporter) => {
        reporter.progress('exporting', 'working');
        return { value: undefined, message: 'done', result: exported };
      },
    });
    expect(successAtRelease).toBe('exporting');
    expect(successWriteAccepted).toBe(true);
    expect(successfulLock.status()).toEqual({ state: 'completed', operation: 'export', message: 'done', result: exported });
    expect(() => successfulLock.enterWrite()()).not.toThrow();
    await successfulLock.start({
      operation: 'preview', failed: failure, body: async () => ({ value: undefined, message: 'previewed' }),
    });
    expect(successfulLock.status()).toEqual({ state: 'completed', operation: 'preview', message: 'previewed' });

    let failureAtRelease: string | null = null;
    let failedLock!: VaultOperationLock;
    failedLock = new VaultOperationLock({
      hold: async () => () => { failureAtRelease = failedLock.status().state; },
      idle: async () => undefined,
      suspend: () => undefined,
    });
    await expect(failedLock.start({
      operation: 'export', failed: failure,
      body: async (reporter) => { reporter.progress('validating', 'checking'); throw new Error('broken'); },
    })).rejects.toThrow('broken');
    expect(failureAtRelease).toBe('validating');
    expect(failedLock.status()).toEqual({ state: 'error', operation: 'export', message: 'broken', errorCode: null, partialImport: null });
    expect(() => failedLock.enterWrite()()).not.toThrow();
    await failedLock.start({
      operation: 'export', failed: failure, body: async () => ({ value: undefined, message: 'retry success', result: exported }),
    });
    expect(failedLock.status()).toEqual({ state: 'completed', operation: 'export', message: 'retry success', result: exported });
  });

  it('refuses a second operation and a write while an operation runs, and an operation while a write is active', async () => {
    const gate = deferred();
    const held = lock();
    const running = held.value.start({
      operation: 'open', failed: failure,
      body: async () => { await gate.promise; return { value: undefined, message: 'done', result: relocated }; },
    });
    expect(() => held.value.start({
      operation: 'export', failed: failure, body: async () => ({ value: undefined, message: 'done', result: exported }),
    })).toThrowError(/其他知識庫操作/u);
    expect(() => held.value.enterWrite()).toThrow(expect.objectContaining({ code: 'vault_busy' }));
    gate.resolve();
    await running;

    const release = held.value.enterWrite();
    expect(() => held.value.start({
      operation: 'export', failed: failure, body: async () => ({ value: undefined, message: 'done', result: exported }),
    })).toThrowError(/其他知識庫操作/u);
    release();
  });

  it('resolves finished() only after the active operation settles, whether it succeeds or fails', async () => {
    const gate = deferred();
    const held = lock();
    let done = false;
    void held.value.start({
      operation: 'export', failed: failure,
      body: async () => { await gate.promise; return { value: 'ok', message: 'done', result: exported }; },
    });
    const waitingSuccess = held.value.finished().then(() => { done = true; });
    await flushMicrotasks();
    expect(done).toBe(false);
    gate.resolve();
    await waitingSuccess;
    expect(held.value.status().state).toBe('completed');

    const failedGate = deferred();
    let failedDone = false;
    void held.value.start({
      operation: 'export', failed: failure,
      body: async () => { await failedGate.promise; throw new Error('boom'); },
    });
    const waitingFailure = held.value.finished().then(() => { failedDone = true; });
    await flushMicrotasks();
    expect(failedDone).toBe(false);
    failedGate.resolve();
    await waitingFailure;
    expect(held.value.status()).toMatchObject({ state: 'error', message: 'boom' });
  });
});
