// Broken, search results drift from the Vault, missing documents or showing deleted ones.
import { describe, expect, it } from 'vitest';
import { MAX_PENDING_REMOVALS } from '../../../src/domain/search/managed-transcript-search.js';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import type { TranscriptSearch } from '../../../src/shared/api/search-types.js';
import {
  ManagedTranscriptSearch,
  UnavailableTranscriptSearch,
  type SearchBackend,
  type SearchStateStore,
} from '../../../src/domain/search/managed-transcript-search.js';
import { recordingLog } from '../../support/log.js';
import { documentSource } from '../../support/search.js';
import { documentHash } from '../../../src/shared/documents/document-hash.js';

const documents: SavedDocument[] = [
  {
    id: 'youtube:dQw4w9WgXcQ',
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: '第一支影片',
    publisher: { id: 'channel-1', name: '測試頻道' },
    publishedAt: '2026-09-01T00:00:00.000Z',
    collectedAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z', revision: 'rev-1', status: 'published', contentExtent: 'full',
    details: { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    bodyMarkdown: '第一份字幕',
  },
  {
    id: 'youtube:aqz-KE-bpKQ',
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId: 'aqz-KE-bpKQ',
    sourceUrl: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
    title: '第二支影片',
    publisher: { id: 'channel-2', name: '另一個頻道' },
    publishedAt: '2026-09-02T00:00:00.000Z',
    collectedAt: '2026-09-17T00:01:00.000Z', updatedAt: '2026-09-17T00:01:00.000Z', revision: 'rev-2', status: 'published', contentExtent: 'full',
    details: { languageCode: 'en', languageName: 'English', subtitleKind: 'automatic' },
    bodyMarkdown: 'Second transcript',
  },
];

function fakeBackend(held: SavedDocument[], calls: { clears: number; upserts: string[][] }): SearchBackend {
  return {
    count: async () => documents.length,
    versions: async () => held.map((document) => ({ id: document.id, hash: documentHash(document) })),
    clear: async () => { calls.clears += 1; },
    upsert: async (items) => { calls.upserts.push(items.map(({ id }) => id)); },
    remove: async () => undefined,
    search: async () => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 }),
  };
}

function memoryStateStore(initial: string | null = null): SearchStateStore & { saved: Array<string | null> } {
  let lastRebuiltAt = initial;
  const saved: Array<string | null> = [];
  return {
    saved,
    load: async () => ({ lastRebuiltAt }),
    save: async (state) => {
      lastRebuiltAt = state.lastRebuiltAt;
      saved.push(state.lastRebuiltAt);
    },
  };
}

describe('ManagedTranscriptSearch', () => {
  it('rebuilds an empty index from the Vault on startup and records when', async () => {
    const calls = { clears: 0, upserts: [] as string[][] };
    const store = memoryStateStore();
    const search = new ManagedTranscriptSearch(
      fakeBackend([], calls),
      documentSource(() => documents),
      recordingLog(),
      { stateStore: store, now: () => new Date('2026-10-15T01:02:03.000Z') },
    );

    const initial = search.status();
    expect(initial).toEqual({ state: 'starting', indexedDocuments: 0, lastRebuiltAt: null });
    expect('message' in initial).toBe(false);

    await search.start();

    expect(calls).toEqual({ clears: 1, upserts: [documents.map(({ id }) => id)] });
    expect(store.saved).toEqual(['2026-10-15T01:02:03.000Z']);
    const ready = search.status();
    expect(ready).toEqual({
      state: 'ready',
      indexedDocuments: 2,
      lastRebuiltAt: '2026-10-15T01:02:03.000Z',
    });
    expect('message' in ready).toBe(false);
  });

  it('keeps a current index and reports the stored rebuild time after a restart', async () => {
    const calls = { clears: 0, upserts: [] as string[][] };
    const search = new ManagedTranscriptSearch(
      fakeBackend(documents, calls),
      documentSource(() => documents),
      recordingLog(),
      { stateStore: memoryStateStore('2026-10-01T00:00:00.000Z') },
    );

    await search.start();

    expect(calls).toEqual({ clears: 0, upserts: [] });
    expect(search.status()).toMatchObject({ state: 'ready', lastRebuiltAt: '2026-10-01T00:00:00.000Z' });
  });

  it('reports a failed rebuild with its reason and keeps the previous rebuild time', async () => {
    const store = memoryStateStore('2026-10-01T00:00:00.000Z');
    const backend = { ...fakeBackend(documents, { clears: 0, upserts: [] }), clear: async () => { throw new Error('engine down'); } };
    const search = new ManagedTranscriptSearch(backend, documentSource(() => documents), recordingLog(), { stateStore: store });
    await search.start();

    await expect(search.rebuild()).rejects.toThrow('engine down');

    expect(search.status()).toEqual({
      state: 'error',
      indexedDocuments: 2,
      lastRebuiltAt: '2026-10-01T00:00:00.000Z',
      message: '無法重建搜尋索引。',
    });
    await expect(search.search({ query: '字幕' })).rejects.toMatchObject({ code: 'search_unavailable', message: '無法重建搜尋索引。' });
  });

  it('reports unavailable search with its reason and rejects operations with it', async () => {
    const search: TranscriptSearch = new UnavailableTranscriptSearch('無法啟動搜尋引擎。');
    expect(search.status()).toEqual({
      state: 'unavailable',
      indexedDocuments: 0,
      lastRebuiltAt: null,
      message: '無法啟動搜尋引擎。',
    });
    await expect(search.search({ query: '字幕' })).rejects.toMatchObject({ code: 'search_unavailable', message: '無法啟動搜尋引擎。' });
    await expect(search.rebuild()).rejects.toMatchObject({ code: 'search_unavailable', message: '無法啟動搜尋引擎。' });
  });

  it('reads and sends a full rebuild in batches, so memory does not grow with the number of documents', async () => {
    const many = Array.from({ length: 250 }, (_, index) => ({ ...documents[0]!, id: `youtube:${String(index).padStart(11, 'b')}` }));
    const calls = { clears: 0, upserts: [] as string[][] };
    const search = new ManagedTranscriptSearch(fakeBackend([], calls), documentSource(() => many), recordingLog());

    await search.start();

    expect(calls.upserts.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(calls.upserts.flat()).toEqual(many.map(({ id }) => id));
  });
});

function recordingBackend(initial: SavedDocument[]) {
  const held = new Map(initial.map((document) => [document.id, document]));
  const calls = { removes: [] as string[][], excludes: [] as string[][], upserts: [] as string[][], rebuilds: 0 };
  let removeFails = false;
  const backend: SearchBackend = {
    count: async () => held.size,
    versions: async () => [...held.values()].map((document) => ({ id: document.id, hash: documentHash(document) })),
    clear: async () => { calls.rebuilds += 1; held.clear(); },
    upsert: async (items) => { calls.upserts.push(items.map(({ id }) => id)); for (const item of items) held.set(item.id, item); },
    remove: async (ids) => { calls.removes.push(ids); if (removeFails) throw new Error('engine down'); for (const id of ids) held.delete(id); },
    search: async (_query, excludeIds) => {
      calls.excludes.push(excludeIds);
      const hits = [...held.values()].filter((document) => !excludeIds.includes(document.id)).map((document) => ({ ...document, snippet: document.bodyMarkdown }));
      return { hits, total: hits.length, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 };
    },
  };
  return { backend, held, calls, setRemoveFails(value: boolean) { removeFails = value; } };
}

describe('catching up with the Vault at startup', () => {
  it('sends only the documents whose content changed or that are new, and removes the ones the Vault no longer has', async () => {
    const [kept, edited] = documents as [SavedDocument, SavedDocument];
    const gone = { ...kept, id: 'youtube:gone0000000', sourceId: 'gone0000000' };
    const added = { ...kept, id: 'youtube:added000000', sourceId: 'added000000' };
    const engine = recordingBackend([kept, edited, gone]);
    const vault = [kept, { ...edited, bodyMarkdown: '改寫後的字幕' }, added];
    const search = new ManagedTranscriptSearch(engine.backend, documentSource(() => vault), recordingLog());

    await search.start();

    expect(engine.calls.rebuilds).toBe(0);
    expect(engine.calls.upserts).toEqual([[edited.id, added.id]]);
    expect(engine.calls.removes).toEqual([[gone.id]]);
    expect([...engine.held.values()].map(({ id, bodyMarkdown }) => [id, bodyMarkdown]).sort())
      .toEqual(vault.map(({ id, bodyMarkdown }) => [id, bodyMarkdown]).sort());
  });
});

describe('removing deleted documents from search (A3)', () => {
  it('excludes a document whose removal failed and removes it with the next index change', async () => {
    let vault = [...documents];
    const engine = recordingBackend(documents);
    const search = new ManagedTranscriptSearch(engine.backend, documentSource(() => vault), recordingLog());
    await search.start();
    const [first, second] = documents as [SavedDocument, SavedDocument];

    engine.setRemoveFails(true);
    vault = [second];
    await expect(search.remove(first.id)).rejects.toThrow('engine down');

    expect(search.status().state).toBe('ready');
    const result = await search.search({ query: '字幕' });
    expect(result.hits.map(({ id }) => id)).toEqual([second.id]);
    expect(result.total).toBe(1);
    expect(engine.calls.excludes.at(-1)).toEqual([first.id]);
    expect(engine.held.has(first.id)).toBe(true);

    engine.setRemoveFails(false);
    await search.index(second);
    expect(engine.held.has(first.id)).toBe(false);
    await search.search({ query: '字幕' });
    expect(engine.calls.excludes.at(-1)).toEqual([]);
  });

  it('rebuilds from the Vault instead of sending a filter longer than the limit', async () => {
    const many = Array.from({ length: MAX_PENDING_REMOVALS + 2 }, (_, index) => ({
      ...documents[0]!, id: `youtube:${String(index).padStart(11, 'x')}`, sourceId: String(index).padStart(11, 'x'),
    }));
    let vault = [...many];
    const engine = recordingBackend(many);
    const search = new ManagedTranscriptSearch(engine.backend, documentSource(() => vault), recordingLog());
    await search.start();
    engine.setRemoveFails(true);

    for (const document of many.slice(0, MAX_PENDING_REMOVALS)) {
      vault = vault.filter((candidate) => candidate.id !== document.id);
      await search.remove(document.id).catch(() => undefined);
    }
    await search.search({ query: 'x' });
    expect(engine.calls.excludes.at(-1)).toHaveLength(MAX_PENDING_REMOVALS);

    const extra = many[MAX_PENDING_REMOVALS]!;
    vault = vault.filter((candidate) => candidate.id !== extra.id);
    await search.remove(extra.id);

    expect(engine.calls.rebuilds).toBe(1);
    expect([...engine.held.keys()]).toEqual([many[MAX_PENDING_REMOVALS + 1]!.id]);
    await search.search({ query: 'x' });
    expect(engine.calls.excludes.at(-1)).toEqual([]);
    expect(Math.max(...engine.calls.excludes.map((ids) => ids.length))).toBeLessThanOrEqual(MAX_PENDING_REMOVALS);
  });

  it('removes at the next start a document whose removal never reached the index', async () => {
    const engine = recordingBackend(documents);
    const search = new ManagedTranscriptSearch(engine.backend, documentSource(() => [documents[1]!]), recordingLog());
    await search.start();
    expect(engine.calls.rebuilds).toBe(0);
    expect([...engine.held.keys()]).toEqual([documents[1]!.id]);
  });

  it('drops the error message when transitioning from error back to rebuilding, updating, and ready', async () => {
    const engine = recordingBackend(documents);
    let failSearch = true;
    const backend: SearchBackend = {
      ...engine.backend,
      async search(query, excludeIds) {
        if (failSearch) throw new Error('sqlite corrupt');
        return engine.backend.search(query, excludeIds);
      },
    };
    const transitions: ReturnType<ManagedTranscriptSearch['status']>[] = [];
    const search = new ManagedTranscriptSearch(backend, documentSource(() => documents), recordingLog(), {
      statusChanged: () => { transitions.push(search.status()); },
    });
    await search.start();

    await expect(search.search({ query: '測試' })).rejects.toMatchObject({ code: 'search_unavailable' });
    failSearch = false;
    await search.rebuild();

    failSearch = true;
    await expect(search.search({ query: '測試' })).rejects.toMatchObject({ code: 'search_unavailable' });
    failSearch = false;
    await search.index(documents[0]!);

    expect(transitions.some((status) => status.state === 'error')).toBe(true);
    expect(transitions.some((status) => status.state === 'rebuilding')).toBe(true);
    expect(transitions.some((status) => status.state === 'updating')).toBe(true);
    for (const status of transitions) {
      if (status.state === 'error' || status.state === 'unavailable') {
        expect(typeof status.message).toBe('string');
      } else {
        expect('message' in status).toBe(false);
      }
    }
  });
});
