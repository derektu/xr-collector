/** Runs asynchronous tasks one after another in FIFO order without letting a failure stall later tasks. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  /** Queues `work` behind previously scheduled tasks and resolves or rejects with its own outcome. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Resolves once every task queued so far has settled. */
  idle(): Promise<void> {
    return this.tail;
  }
}

/** Re-throws the reason of the first rejected entry in `results`, if any. */
export function throwFirstRejection(results: readonly PromiseSettledResult<unknown>[]): void {
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}
