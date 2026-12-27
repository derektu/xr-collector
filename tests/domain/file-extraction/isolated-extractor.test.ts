// Broken, a hanging, crashing, or aborted file conversion stalls other imports or leaves orphan workers behind.
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileExtractor } from '../../../src/domain/file-extraction/index.js';
import type { WorkerProcess, WorkerSpawner } from '../../../src/shared/lib/worker-process-types.js';
import { timersAfter } from '../../support/timers.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';

function createManualTimers() {
  const scheduled: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const timers = timersAfter((ms, run) => {
    const entry = { ms, run, cancelled: false };
    scheduled.push(entry);
    return () => { entry.cancelled = true; };
  });
  return {
    timers,
    pendingCount() {
      return scheduled.filter((entry) => !entry.cancelled).length;
    },
    fireNext() {
      const next = scheduled.find((entry) => !entry.cancelled);
      if (!next) return;
      next.cancelled = true;
      next.run();
    },
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'xr-extractor-iso-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  await writeFile(file, content, 'utf8');
  return file;
}

interface FakeChildControl {
  process: WorkerProcess;
  sent: unknown[];
  killed: boolean;
  killCount: number;
  emitStderr(chunk: string): void;
  emitMessage(msg: unknown): void;
  emitError(error: Error): void;
  emitExit(code: number | null, signal: string | null): void;
}

function createFakeChild(options: {
  exitOnKill?: boolean | ((killCount: number) => boolean);
  sendError?: Error;
} = {}): FakeChildControl {
  const sent: unknown[] = [];
  const stderr = new EventEmitter();
  let messageListener: ((msg: unknown) => void) | null = null;
  let errorListener: ((err: Error) => void) | null = null;
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  let exited = false;
  const shouldExitOnKill = options.exitOnKill ?? true;

  const control: FakeChildControl = {
    sent,
    killed: false,
    killCount: 0,
    emitStderr(chunk) {
      stderr.emit('data', chunk);
    },
    emitMessage(msg) {
      messageListener?.(msg);
    },
    emitError(err) {
      errorListener?.(err);
    },
    emitExit(code, signal) {
      if (exited) return;
      exited = true;
      for (const listener of [...exitListeners]) listener(code, signal);
    },
    process: {
      stderr,
      send(message) {
        if (options.sendError) throw options.sendError;
        sent.push(message);
      },
      kill() {
        control.killed = true;
        control.killCount += 1;
        const exitNow = typeof shouldExitOnKill === 'function' ? shouldExitOnKill(control.killCount) : shouldExitOnKill;
        if (exitNow) control.emitExit(null, 'SIGKILL');
      },
      onMessage(listener) {
        messageListener = listener;
      },
      onError(listener) {
        errorListener = listener;
      },
      onExit(listener) {
        exitListeners.push(listener);
      },
      onceExit(listener) {
        exitListeners.push(() => listener());
      },
      hasExited() {
        return exited;
      },
    },
  };
  return control;
}

describe('per-file isolated extractor', () => {
  it('spawns a fresh real child process for each file and closes cleanly', async () => {
    const fileA = await tempFile('a.md', '# Doc A\n\nContent A');
    const fileB = await tempFile('b.txt', 'Content B');
    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 15_000 });
    cleanups.push(() => extractor.close());

    const first = await extractor.extract(fileA);
    const second = await extractor.extract(fileB);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok) expect(first.markdown).toBe('# Doc A\n\nContent A');
    if (second.ok) expect(second.markdown).toBe('Content B');
    expect(extractor.stats()).toMatchObject({ spawns: 2, crashes: 0, timeouts: 0, queued: 0 });
  });

  it('enforces hard timeout, isolates worker crash, and continues serving queued files', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers, fireNext } = createManualTimers();
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild();
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 500, spawnWorker, timers });
    cleanups.push(() => extractor.close());

    const pTimeout = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(1));
    const pCrash = extractor.extract(file);
    await eventually(() => expect(extractor.stats().queued).toBe(1));
    const pSuccess = extractor.extract(file);
    await eventually(() => expect(extractor.stats().queued).toBe(2));
    fireNext();
    const rTimeout = await pTimeout;
    expect(rTimeout).toMatchObject({ ok: false, code: 'extraction_timeout' });
    expect(children[0]!.killed).toBe(true);

    await eventually(() => expect(children).toHaveLength(2));
    children[1]!.emitExit(139, null);
    const rCrash = await pCrash;
    expect(rCrash).toMatchObject({ ok: false, code: 'extraction_failed', exitCode: 139 });

    await eventually(() => expect(children).toHaveLength(3));
    const req = children[2]!.sent[0] as { id: number };
    children[2]!.emitMessage({
      type: 'result',
      id: req.id,
      rssMB: 42,
      result: {
        ok: true,
        engine: 'plain-text',
        detected: { kind: 'text', ext: 'txt', sniffed: 'text' },
        textEncoding: 'utf-8',
        extractedTitle: null,
        sourceBytes: 5,
        sourceSha256: 'a'.repeat(64),
        outputSha256: 'b'.repeat(64),
        pages: null,
        warnings: [],
        markdown: 'hello',
        postProcessEffect: null,
        quality: { chars: 5, lines: 1, headings: 0, tableRows: 0, tableDataRows: 0, images: 0, internalImages: 0, replacementChars: 0, cjkChars: 0, rawHtmlTags: {}, targetHtmlTags: {} },
        elapsedMs: 1,
        workerRssMB: null,
      },
    });

    const rSuccess = await pSuccess;
    expect(rSuccess).toMatchObject({ ok: true, markdown: 'hello', workerRssMB: 42 });
    expect(extractor.stats()).toMatchObject({ spawns: 3, timeouts: 1, crashes: 1, queued: 0 });
  });

  it('settles active and queued work immediately on close() and respects AbortSignal', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers } = createManualTimers();
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild();
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 5_000, spawnWorker, timers });
    const abortQueued = new AbortController();

    const pActive = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(1));
    const pAbortedQueue = extractor.extract(file, { signal: abortQueued.signal });
    await eventually(() => expect(extractor.stats().queued).toBe(1));
    const pQueued = extractor.extract(file);
    await eventually(() => expect(extractor.stats().queued).toBe(2));
    abortQueued.abort();
    expect(await pAbortedQueue).toMatchObject({ ok: false, code: 'extraction_failed' });

    const closing = extractor.close();
    const [rActive, rQueued] = await Promise.all([pActive, pQueued]);
    await closing;

    expect(rActive).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(rQueued).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(children[0]!.killed).toBe(true);
  });

  it('rejects oversized files before spawning a worker', async () => {
    const file = await tempFile('large.txt', 'X'.repeat(512));
    const extractor = createFileExtractor({ maxFileBytes: 128 });
    cleanups.push(() => extractor.close());

    const result = await extractor.extract(file);
    expect(result).toMatchObject({ ok: false, code: 'file_too_large' });
    expect(extractor.stats().spawns).toBe(0);
  });

  it('resolves immediately without spawning when given an already-aborted signal', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const extractor = createFileExtractor({ concurrency: 1 });
    cleanups.push(() => extractor.close());

    const result = await extractor.extract(file, { signal: AbortSignal.abort() });
    expect(result).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(extractor.stats()).toMatchObject({ spawns: 0, queued: 0 });
  });

  it('cancels the kill fallback timer when a timed-out worker exits or when close() runs', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers, fireNext, pendingCount } = createManualTimers();
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild({ exitOnKill: false });
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 500, spawnWorker, timers });
    cleanups.push(() => extractor.close());

    const first = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(1));
    fireNext();
    expect(pendingCount()).toBe(1);
    children[0]!.emitExit(null, 'SIGKILL');
    expect(await first).toMatchObject({ ok: false, code: 'extraction_timeout' });
    expect(pendingCount()).toBe(0);

    const second = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(2));
    fireNext();
    expect(pendingCount()).toBe(1);
    const closing = extractor.close();
    children[1]!.emitExit(null, 'SIGKILL');
    await closing;
    expect(await second).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(pendingCount()).toBe(0);
  });

  it('tracks a timed-out worker that outlives the kill fallback so close() kills and reaps it', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers, fireNext } = createManualTimers();
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild({ exitOnKill: (count) => count >= 2 });
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 500, spawnWorker, timers });

    const pending = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(1));
    fireNext();
    fireNext();
    expect(await pending).toMatchObject({ ok: false, code: 'extraction_timeout' });
    expect(children[0]!.killCount).toBe(1);
    expect(children[0]!.process.hasExited()).toBe(false);

    await extractor.close();
    expect(children[0]!.killCount).toBe(2);
    expect(children[0]!.process.hasExited()).toBe(true);
  });

  it('trusts the injected timeout timer rather than rejecting a reply based on wall-clock time', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers } = createManualTimers();
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild();
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 500, spawnWorker, timers });
    cleanups.push(() => extractor.close());

    let settled = false;
    const pending = extractor.extract(file).then((result) => {
      settled = true;
      return result;
    });
    await eventually(() => expect(children).toHaveLength(1));
    now = 10_000;
    const req = children[0]!.sent[0] as { id: number };
    children[0]!.emitMessage({
      type: 'result',
      id: req.id,
      rssMB: 12,
      result: {
        ok: true,
        engine: 'plain-text',
        detected: { kind: 'text', ext: 'txt', sniffed: 'text' },
        textEncoding: 'utf-8',
        extractedTitle: null,
        sourceBytes: 5,
        sourceSha256: 'a'.repeat(64),
        outputSha256: 'b'.repeat(64),
        pages: null,
        warnings: [],
        markdown: 'hello',
        postProcessEffect: null,
        quality: { chars: 5, lines: 1, headings: 0, tableRows: 0, tableDataRows: 0, images: 0, internalImages: 0, replacementChars: 0, cjkChars: 0, rawHtmlTags: {}, targetHtmlTags: {} },
        elapsedMs: 1,
        workerRssMB: null,
      },
    });
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await pending).toMatchObject({ ok: true, markdown: 'hello' });
  });

  it('does not enqueue or spawn a worker when closed or aborted while stat is pending', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers } = createManualTimers();
    const spawnWorker: WorkerSpawner = () => createFakeChild().process;

    const extractorA = createFileExtractor({ concurrency: 1, spawnWorker, timers });
    const pendingClose = extractorA.extract(file);
    const closing = extractorA.close();
    expect(await pendingClose).toMatchObject({ ok: false, code: 'extraction_failed' });
    await closing;
    expect(extractorA.stats().spawns).toBe(0);

    const childrenB: FakeChildControl[] = [];
    const extractorB = createFileExtractor({
      concurrency: 1,
      spawnWorker: () => {
        const child = createFakeChild();
        childrenB.push(child);
        return child.process;
      },
      timers,
    });
    cleanups.push(() => extractorB.close());
    const blocking = extractorB.extract(file);
    await eventually(() => expect(childrenB).toHaveLength(1));

    const controller = new AbortController();
    const pendingAbort = extractorB.extract(file, { signal: controller.signal });
    controller.abort();
    expect(await pendingAbort).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(extractorB.stats()).toMatchObject({ spawns: 1, queued: 0 });

    await extractorB.close();
    await blocking;
  });

  it('kills the active worker and frees its slot when an in-flight extraction is aborted via AbortSignal', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers, pendingCount } = createManualTimers();
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      const child = createFakeChild({ exitOnKill: false });
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 5_000, spawnWorker, timers });
    cleanups.push(() => extractor.close());

    const activeAbort = new AbortController();
    const first = extractor.extract(file, { signal: activeAbort.signal });
    await eventually(() => expect(children).toHaveLength(1));
    const second = extractor.extract(file);
    await eventually(() => expect(extractor.stats().queued).toBe(1));

    activeAbort.abort();
    expect(await first).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(children[0]!.killed).toBe(true);
    children[0]!.emitExit(null, 'SIGKILL');

    await eventually(() => expect(children).toHaveLength(2));
    const req = children[1]!.sent[0] as { id: number };
    children[1]!.emitMessage({
      type: 'result',
      id: req.id,
      rssMB: 18,
      result: {
        ok: true,
        engine: 'plain-text',
        detected: { kind: 'text', ext: 'txt', sniffed: 'text' },
        textEncoding: 'utf-8',
        extractedTitle: null,
        sourceBytes: 5,
        sourceSha256: 'a'.repeat(64),
        outputSha256: 'b'.repeat(64),
        pages: null,
        warnings: [],
        markdown: 'hello',
        postProcessEffect: null,
        quality: { chars: 5, lines: 1, headings: 0, tableRows: 0, tableDataRows: 0, images: 0, internalImages: 0, replacementChars: 0, cjkChars: 0, rawHtmlTags: {}, targetHtmlTags: {} },
        elapsedMs: 1,
        workerRssMB: null,
      },
    });
    expect(await second).toMatchObject({ ok: true, markdown: 'hello', workerRssMB: 18 });
    expect(extractor.stats()).toMatchObject({ spawns: 2, crashes: 0, timeouts: 0, queued: 0 });
    children[1]!.emitExit(0, null);
    expect(pendingCount()).toBe(0);
  });

  it('recovers the slot after synchronous spawnWorker failure, child.send failure, and child.onError', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers } = createManualTimers();
    let attempt = 0;
    const children: FakeChildControl[] = [];
    const spawnWorker: WorkerSpawner = () => {
      attempt += 1;
      if (attempt === 1) throw new Error('EAGAIN fork failed');
      if (attempt === 2) {
        const child = createFakeChild({ sendError: new Error('IPC channel closed') });
        children.push(child);
        return child.process;
      }
      const child = createFakeChild();
      children.push(child);
      return child.process;
    };

    const extractor = createFileExtractor({ concurrency: 1, timeoutMs: 5_000, spawnWorker, timers });
    cleanups.push(() => extractor.close());

    const spawnFailed = await extractor.extract(file);
    expect(spawnFailed).toMatchObject({ ok: false, code: 'extraction_failed', message: expect.stringContaining('EAGAIN fork failed') });

    const sendFailed = await extractor.extract(file);
    expect(sendFailed).toMatchObject({ ok: false, code: 'extraction_failed', message: expect.stringContaining('IPC channel closed') });
    expect(children[0]!.killed).toBe(true);

    const erroredPromise = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(2));
    children[1]!.emitStderr('worker stderr detail\n');
    children[1]!.emitError(new Error('EPIPE ipc error'));
    const errored = await erroredPromise;
    expect(errored).toMatchObject({
      ok: false,
      code: 'extraction_failed',
      message: expect.stringContaining('EPIPE ipc error'),
      stderr: 'worker stderr detail',
    });

    const succeededPromise = extractor.extract(file);
    await eventually(() => expect(children).toHaveLength(3));
    const req = children[2]!.sent[0] as { id: number };
    children[2]!.emitMessage({
      type: 'result',
      id: req.id,
      rssMB: 20,
      result: {
        ok: true,
        engine: 'plain-text',
        detected: { kind: 'text', ext: 'txt', sniffed: 'text' },
        textEncoding: 'utf-8',
        extractedTitle: null,
        sourceBytes: 5,
        sourceSha256: 'a'.repeat(64),
        outputSha256: 'b'.repeat(64),
        pages: null,
        warnings: [],
        markdown: 'hello',
        postProcessEffect: null,
        quality: { chars: 5, lines: 1, headings: 0, tableRows: 0, tableDataRows: 0, images: 0, internalImages: 0, replacementChars: 0, cjkChars: 0, rawHtmlTags: {}, targetHtmlTags: {} },
        elapsedMs: 1,
        workerRssMB: null,
      },
    });
    expect(await succeededPromise).toMatchObject({ ok: true, markdown: 'hello', workerRssMB: 20 });
    expect(extractor.stats()).toMatchObject({ spawns: 3, crashes: 3, timeouts: 0, queued: 0 });
  });

  it('rejects new extract calls without spawning once closed', async () => {
    const file = await tempFile('sample.txt', 'hello');
    const { timers } = createManualTimers();
    let spawns = 0;
    const extractor = createFileExtractor({
      concurrency: 1,
      spawnWorker: () => {
        spawns += 1;
        return createFakeChild().process;
      },
      timers,
    });
    await extractor.close();
    expect(await extractor.extract(file)).toMatchObject({ ok: false, code: 'extraction_failed' });
    expect(spawns).toBe(0);
  });
});
