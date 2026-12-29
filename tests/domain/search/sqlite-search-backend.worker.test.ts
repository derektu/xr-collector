// Broken, search holds up the main thread while indexing, or leaves pending callers hanging when the search worker exits or crashes.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkerOptions } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqliteSearchBackend } from '../../../src/domain/search/sqlite-search-backend.js';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { openSearchBackend } from '../../support/search.js';
import { eventually } from '../../support/wait.js';

const workerOverride = vi.hoisted(() => ({
  gate: null as SharedArrayBuffer | null,
  exitBeforeReady: false,
}));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  class TestWorker extends actual.Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      if (workerOverride.exitBeforeReady) {
        super('process.exit(1)', { eval: true });
        return;
      }
      if (workerOverride.gate) {
        super(new URL('./fixtures/gated-search-worker.ts', import.meta.url), {
          ...options,
          workerData: { ...(options?.workerData as Record<string, unknown>), gate: workerOverride.gate },
        });
        return;
      }
      super(filename, options);
    }
  }
  return { ...actual, Worker: TestWorker };
});

const roots: string[] = [];
const open = new Set<SqliteSearchBackend>();

afterEach(async () => {
  await Promise.all([...open].map((backend) => backend.close()));
  open.clear();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function transcript(sourceId: string, body: string): SavedDocument {
  return {
    id: `youtube:${sourceId}`,
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId,
    sourceUrl: `https://www.youtube.com/watch?v=${sourceId}`,
    title: `影片 ${sourceId}`,
    publisher: { id: 'channel-1', name: '測試頻道' },
    publishedAt: '2026-09-12T00:00:00.000Z',
    collectedAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
    revision: 'rev-test',
    status: 'published',
    contentExtent: 'full',
    details: { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    bodyMarkdown: body,
  };
}

async function tempDatabase(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-collector-search-worker-test-'));
  roots.push(root);
  return path.join(root, 'search.sqlite');
}

async function openGatedBackend(gate: SharedArrayBuffer): Promise<SqliteSearchBackend> {
  workerOverride.gate = gate;
  try {
    const backend = await openSearchBackend(await tempDatabase());
    open.add(backend);
    return backend;
  } finally {
    workerOverride.gate = null;
  }
}

describe('SqliteSearchBackend worker lifecycle', () => {
  it('keeps the main thread free while the database indexes a long document, so other requests are answered meanwhile', async () => {
    const gate = new SharedArrayBuffer(8);
    const control = new Int32Array(gate);
    const backend = await openGatedBackend(gate);
    let indexed = false;
    const indexing = backend.upsert([transcript('slowindex00', '半導體供應鏈與 semiconductor roadmap 的長篇討論。')])
      .then(() => { indexed = true; });
    try {
      await eventually(() => expect(Atomics.load(control, 0)).toBe(1));
      for (let request = 0; request < 5; request += 1) await stat(tmpdir());
      expect(indexed).toBe(false);
    } finally {
      Atomics.store(control, 1, 1);
      Atomics.notify(control, 1);
    }
    await indexing;
    expect(await backend.count()).toBe(1);
  });

  it('rejects open() immediately when the search worker exits before posting a ready message', async () => {
    workerOverride.exitBeforeReady = true;
    try {
      await expect(openSearchBackend(await tempDatabase())).rejects.toThrow(/exited/i);
    } finally {
      workerOverride.exitBeforeReady = false;
    }
  });

  it.each([
    ['unexpected non-zero exit', 2, /exited with code 1/u],
    ['unhandled worker error', 3, /Simulated search worker crash/u],
  ] as const)('rejects every pending and subsequent call when the search worker crashes after ready (%s)', async (_label, action, expectedError) => {
    const gate = new SharedArrayBuffer(8);
    const control = new Int32Array(gate);
    const backend = await openGatedBackend(gate);

    const pendingInsert = backend.upsert([transcript('crashdoc000', '工作執行緒崩潰測試正文。')]);
    await eventually(() => expect(Atomics.load(control, 0)).toBe(1));
    const pendingSearch = backend.search({ query: '崩潰' });
    const pendingCount = backend.count();

    Atomics.store(control, 1, action);
    Atomics.notify(control, 1);

    await expect(pendingInsert).rejects.toThrow(expectedError);
    await expect(pendingSearch).rejects.toThrow(expectedError);
    await expect(pendingCount).rejects.toThrow(expectedError);
    await expect(backend.search({ query: '崩潰' })).rejects.toThrow(expectedError);
    await expect(backend.count()).rejects.toThrow(expectedError);
    await expect(backend.close()).resolves.toBeUndefined();
  });
});
