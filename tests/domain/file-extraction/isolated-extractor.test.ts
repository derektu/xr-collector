// Broken, a hanging, crashing, or aborted file conversion stalls other imports or leaves orphan workers behind.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileExtractor } from '../../../src/domain/file-extraction/index.js';
import type { WorkerProcess, WorkerSpawner } from '../../../src/shared/lib/worker-process-types.js';
import { timersAfter } from '../../support/timers.js';
import { flushMicrotasks } from '../../support/wait.js';

function createManualTimers() {
  const scheduled: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const timers = timersAfter((ms, run) => {
    const entry = { ms, run, cancelled: false };
    scheduled.push(entry);
    return () => { entry.cancelled = true; };
  });
  return {
    timers,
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
  emitMessage(msg: unknown): void;
  emitError(error: Error): void;
  emitExit(code: number | null, signal: string | null): void;
}

function createFakeChild(): FakeChildControl {
  const sent: unknown[] = [];
  let messageListener: ((msg: unknown) => void) | null = null;
  let errorListener: ((err: Error) => void) | null = null;
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  let exited = false;

  const control: FakeChildControl = {
    sent,
    killed: false,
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
      stderr: null,
      send(message) {
        sent.push(message);
      },
      kill() {
        control.killed = true;
        control.emitExit(null, 'SIGKILL');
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
    const pCrash = extractor.extract(file);
    const pSuccess = extractor.extract(file);

    expect(children).toHaveLength(1);
    fireNext();
    const rTimeout = await pTimeout;
    expect(rTimeout).toMatchObject({ ok: false, code: 'extraction_timeout' });
    expect(children[0]!.killed).toBe(true);

    await flushMicrotasks();
    expect(children).toHaveLength(2);
    children[1]!.emitExit(139, null);
    const rCrash = await pCrash;
    expect(rCrash).toMatchObject({ ok: false, code: 'extraction_failed', exitCode: 139 });

    await flushMicrotasks();
    expect(children).toHaveLength(3);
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
    const pAbortedQueue = extractor.extract(file, { signal: abortQueued.signal });
    const pQueued = extractor.extract(file);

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
});
