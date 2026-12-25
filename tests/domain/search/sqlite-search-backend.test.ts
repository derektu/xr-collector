// Broken, search misses what a user expects, shows deleted documents, misses the end of a long
// document, or holds up the rest of the App while it rebuilds or answers a query.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkerOptions } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../support/wait.js';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { ManagedTranscriptSearch } from '../../../src/domain/search/managed-transcript-search.js';
import type { SqliteSearchBackend } from '../../../src/domain/search/sqlite-search-backend.js';
import { documentSource, openSearchBackend } from '../../support/search.js';
import { recordingLog } from '../../support/log.js';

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

function transcript(sourceId: string, body: string, publisherId: string | null = 'channel-1'): SavedDocument {
  return {
    id: `youtube:${sourceId}`,
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId,
    sourceUrl: `https://www.youtube.com/watch?v=${sourceId}`,
    title: `影片 ${sourceId}`,
    publisher: { id: publisherId, name: publisherId ? '測試頻道' : '舊頻道' },
    publishedAt: '2026-09-12T00:00:00.000Z',
    collectedAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z', revision: 'rev-test', status: 'published', contentExtent: 'full',
    details: { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    bodyMarkdown: body,
  };
}

const document = transcript('dQw4w9WgXcQ', '這份字幕裡有獨特的森林觀測關鍵詞。');

async function tempDatabase(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-collector-search-test-'));
  roots.push(root);
  return path.join(root, 'search.sqlite');
}

async function openBackend(databasePath: string): Promise<SqliteSearchBackend> {
  const backend = await openSearchBackend(databasePath);
  open.add(backend);
  return backend;
}

async function withSearch<T>(
  databasePath: string,
  documents: () => SavedDocument[],
  use: (search: ManagedTranscriptSearch, backend: SqliteSearchBackend, rebuilds: number) => Promise<T>,
): Promise<T> {
  const backend = await openBackend(databasePath);
  try {
    let rebuilds = 0;
    const search = new ManagedTranscriptSearch(
      backend,
      documentSource(documents),
      recordingLog(),
      { stateStore: { load: async () => ({ lastRebuiltAt: null }), save: async () => { rebuilds += 1; } } },
    );
    await search.start();
    return await use(search, backend, rebuilds);
  } finally {
    open.delete(backend);
    await backend.close();
  }
}

describe('search on the App database', () => {
  it('searches after restart and rebuilds after the local index is removed', async () => {
    const databasePath = await tempDatabase();
    const firstHit = (search: ManagedTranscriptSearch) => search.search({
      query: '森林觀測', sourceType: 'youtube', publisherId: 'channel-1', publishedFrom: '2026-09-01', publishedTo: '2026-09-30',
    }).then((result) => result.hits[0]?.id);

    await expect(withSearch(databasePath, () => [document], firstHit)).resolves.toBe(document.id);
    await expect(withSearch(databasePath, () => [document], async (search, _backend, rebuilds) => {
      expect(rebuilds).toBe(0);
      return firstHit(search);
    })).resolves.toBe(document.id);

    for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) await rm(file, { force: true });
    await expect(withSearch(databasePath, () => [document], firstHit)).resolves.toBe(document.id);
  });

  it('catches up at startup when the Vault has the same count but different content or identity', async () => {
    const databasePath = await tempDatabase();
    const original = [transcript('aaaaaaaaaaa', '原本的沙漠內容'), transcript('bbbbbbbbbbb', '第二篇的海洋內容')];
    await withSearch(databasePath, () => original, async () => undefined);

    const changed = [transcript('aaaaaaaaaaa', '改寫後的冰河內容'), transcript('ccccccccccc', '新來的火山內容')];
    await withSearch(databasePath, () => changed, async (search) => {
      expect((await search.search({ query: '冰河' })).hits.map(({ id }) => id)).toEqual(['youtube:aaaaaaaaaaa']);
      expect((await search.search({ query: '火山' })).hits.map(({ id }) => id)).toEqual(['youtube:ccccccccccc']);
      expect((await search.search({ query: '沙漠' })).total).toBe(0);
      expect((await search.search({ query: '海洋' })).total).toBe(0);
    });

    await withSearch(databasePath, () => changed, async (_search, _backend, rebuilds) => {
      expect(rebuilds).toBe(0);
    });
  });

  it('pages hits with an exact total and filters documents without a publisher ID', async () => {
    const databasePath = await tempDatabase();
    const documents = Array.from({ length: 30 }, (_, index) => transcript(
      `page${String(index).padStart(7, '0')}`,
      `${index % 2 === 0 ? '共同關鍵詞' : '共同关键词'} 第 ${index} 篇`,
      index < 3 ? null : 'channel-1',
    ));
    await withSearch(databasePath, () => documents, async (search) => {
      const pages = await Promise.all([0, 20].map((offset) => search.search({ query: '共同關鍵詞', offset, limit: 20 })));
      expect(pages.map((page) => [page.total, page.hits.length])).toEqual([[30, 20], [30, 10]]);
      expect(new Set(pages.flatMap((page) => page.hits.map(({ id }) => id))).size).toBe(30);
      expect(pages[0]!.hits[0]!.snippet).toContain('<mark>');

      const withoutPublisher = await search.search({ query: '共同關鍵詞', sourceType: 'youtube', publisherId: 'none' });
      expect(withoutPublisher.total).toBe(3);
      expect(withoutPublisher.hits.every((hit) => hit.publisher?.id === null)).toBe(true);
    });
  });

  it('normalizes document and query text while returning raw metadata and snippets', async () => {
    const databasePath = await tempDatabase();
    const variants = [
      { sourceId: 'traditional', title: '台積電 ＡＩ', publisher: 'CoWoS 頻道', body: '發展 ００５０與台積電🙂 <script>raw</script>' },
      { sourceId: 'simplified0', title: '台积电 AI', publisher: 'cowos 频道', body: '发展 0050与台积电🙂 <script>raw</script>' },
      { sourceId: 'variant0000', title: '臺積電 ai', publisher: 'ＣｏＷｏＳ 頻道', body: '發展 0050與臺積電🙂 <script>raw</script>' },
    ].map(({ sourceId, title, publisher, body }) => ({
      ...transcript(sourceId, body), title, publisher: { id: 'normalization', name: publisher },
    }));

    await withSearch(databasePath, () => variants, async (search) => {
      const expectedIds = new Set(variants.map(({ id }) => id));
      for (const query of ['台積電', '台积电', '臺積電', 'ＡＩ', 'AI', 'CoWoS', 'cowos', '００５０', '0050']) {
        const result = await search.search({ query });
        expect(result.total, query).toBe(3);
        expect(new Set(result.hits.map(({ id }) => id)), query).toEqual(expectedIds);
      }
      const simplified = await search.search({ query: '台积电', limit: 10 });
      expect(simplified.hits.find(({ id }) => id === 'youtube:simplified0')).toMatchObject({
        title: '台积电 AI', publisher: { name: 'cowos 频道' },
      });
      const rawSnippet = simplified.hits.find(({ id }) => id === 'youtube:simplified0')!.snippet;
      expect(rawSnippet).toContain('<mark>台积电</mark>');
      expect(rawSnippet).toContain('🙂 <script>raw</script>');
      expect((await search.search({ query: ' \n\t　' })).total).toBe(3);
    });
  });

  it('applies the same projection independently to title, publisher and body', async () => {
    const databasePath = await tempDatabase();
    const inTitle = { ...transcript('fieldtitle0', '正文沒有目標'), title: '光刻机標題' };
    const inPublisher = {
      ...transcript('fieldpubl00', '正文沒有目標'),
      publisher: { id: 'field-publisher', name: '光刻機發布者' },
    };
    const inBody = transcript('fieldbody00', '正文只有這裡寫光刻機');
    const expected = new Set([inTitle.id, inPublisher.id, inBody.id]);
    await withSearch(databasePath, () => [inTitle, inPublisher, inBody], async (search) => {
      for (const query of ['光刻机', '光刻機']) {
        const result = await search.search({ query });
        expect(result.total, query).toBe(3);
        expect(new Set(result.hits.map(({ id }) => id)), query).toEqual(expected);
      }
      const simplified = await search.search({ query: '光刻机' });
      expect(simplified.hits.find(({ id }) => id === inTitle.id)?.title).toBe('光刻机標題');
      expect(simplified.hits.find(({ id }) => id === inPublisher.id)?.publisher?.name).toBe('光刻機發布者');
    });
  });

  it('uses OpenCC phrase context without expanding regional vocabulary', async () => {
    const databasePath = await tempDatabase();
    const contextual = transcript('context0000', '发展、头发、干燥、干部；服务器與软件。');
    const regional = transcript('regional00', '發展、頭髮、乾燥、幹部；伺服器與軟體。');
    await withSearch(databasePath, () => [contextual, regional], async (search) => {
      for (const query of ['發展', '頭髮', '乾燥', '幹部']) expect((await search.search({ query })).total, query).toBe(2);
      expect((await search.search({ query: '服務器' })).hits.map(({ id }) => id)).toEqual([contextual.id]);
      expect((await search.search({ query: '伺服器' })).hits.map(({ id }) => id)).toEqual([regional.id]);
      expect((await search.search({ query: '軟件' })).hits.map(({ id }) => id)).toEqual([contextual.id]);
      expect((await search.search({ query: '軟體' })).hits.map(({ id }) => id)).toEqual([regional.id]);
    });
  });

  it('keeps complete words first and recalls only contiguous Chinese fragments', async () => {
    const databasePath = await tempDatabase();
    const exactWord = transcript('exactword00', '今天談股，也談別的主題。');
    const fragment = transcript('fragment000', '半導體與個股現金流量，也追蹤離岸風電。');
    const scattered = transcript('scattered00', '半年展望由導師說明，直觀分析後產品賣光；離岸市場稍後有風。');
    const crossField = { ...transcript('crossfield0', '體'), title: '半', publisher: { id: 'channel-1', name: '導' } };
    await withSearch(databasePath, () => [fragment, scattered, crossField, exactWord], async (search) => {
      expect((await search.search({ query: '股' })).hits.map(({ id }) => id)).toEqual([exactWord.id, fragment.id]);
      expect((await search.search({ query: '半導' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      expect((await search.search({ query: '導體' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      expect((await search.search({ query: '金' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      expect((await search.search({ query: '觀光' })).total).toBe(0);
      expect((await search.search({ query: '離岸風' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      expect((await search.search({ query: '"半導體與個股"' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      expect((await search.search({ query: '半導體 現金' })).hits.map(({ id }) => id)).toEqual([fragment.id]);
      const snippet = (await search.search({ query: '導體' })).hits[0]!.snippet;
      expect(snippet).toContain('半<mark>導體</mark>');
    });
  });

  it('matches pure Latin and mixed queries with typos and a prefix, marking the whole document word a typo matched', async () => {
    const databasePath = await tempDatabase();
    const target = transcript('mixedlatin0', 'semiconductor roadmap 與半導體供應鏈');
    const wrongChinese = transcript('wrongcjk000', 'semiconductor roadmap，半年後由導師更新');
    await withSearch(databasePath, () => [target, wrongChinese], async (search) => {
      expect((await search.search({ query: 'semiconductr' })).hits.map(({ id }) => id)).toContain(target.id);
      expect((await search.search({ query: 'semicon' })).hits.map(({ id }) => id)).toContain(target.id);
      const mixed = await search.search({ query: 'semiconductr 半導' });
      expect(mixed.hits.map(({ id }) => id)).toEqual([target.id]);
      expect(mixed.hits[0]!.snippet).toContain('<mark>semiconductor</mark> roadmap');
      expect(mixed.hits[0]!.snippet).toContain('<mark>半導</mark>');
      expect((await search.search({ query: 'semicon 半導' })).hits.map(({ id }) => id)).toEqual([target.id]);
    });
  });

  it('matches quoted phrases, numbers and CJK typos only as written, and marks only the raw text that matched', async () => {
    const databasePath = await tempDatabase();
    const wind = transcript('windpower00', '半導體、個股與現金流量；離岸設備帶動風電；台積電 0050');
    const competitor = transcript('offshore000', '離岸設備');
    const ligature = transcript('ligature000', '台积电的 ﬃ 與 CoWoS🙂');
    const byPublisher = { ...transcript('publisher00', '正文沒有目標'), publisher: { id: 'rules', name: '片段規則 ＡＩ' } };
    await withSearch(databasePath, () => [wind, competitor, ligature, byPublisher], async (search) => {
      const ids = async (query: string) => (await search.search({ query })).hits.map(({ id }) => id).sort();
      expect(await ids('離岸風電')).toEqual([wind.id]);
      expect(await ids('離岸 風電')).toEqual([wind.id]);
      expect(await ids('"離岸風電"')).toEqual([]);
      expect(await ids('"半導體、個股"')).toEqual([wind.id]);
      expect(await ids('"半導體 個股"')).toEqual([]);
      expect(await ids('50')).toEqual([]);
      expect(await ids('台績電')).toEqual([]);

      const publisherHit = (await search.search({ query: '片段規則 ai' })).hits;
      expect(publisherHit.map(({ id }) => id)).toEqual([byPublisher.id]);
      expect(publisherHit[0]!.publisher?.name).toBe('片段規則 ＡＩ');
      expect(publisherHit[0]!.snippet).not.toContain('<mark>');

      const raw = (await search.search({ query: 'ffi' })).hits.find(({ id }) => id === ligature.id);
      expect(raw?.snippet).toContain('<mark>ﬃ</mark>');
    });
  });

  it.each([
    ['a letter and digit word, written apart', 'usb4', 'the usb 4.0 hub', '<mark>usb 4</mark>.0 hub'],
    ['a letter and digit word, written together', 'usb4', 'a USB4 dock', '<mark>USB4</mark> dock'],
    ['a quoted phrase, written with a hyphen', '"jp morgan"', 'the JP-Morgan report', '<mark>JP-Morgan</mark> report'],
  ])('marks a phrase match in the snippet: %s', async (_case, query, body, marked) => {
    const document = transcript('phrasemark0', `開頭的段落。${body}`);
    await withSearch(await tempDatabase(), () => [document], async (search) => {
      const hits = (await search.search({ query })).hits;
      expect(hits.map(({ id }) => id)).toEqual([document.id]);
      expect(hits[0]!.snippet).toContain(marked);
    });
  });

  it('stops returning a deleted document as soon as its removal is requested, and needs no rebuild after a restart', async () => {
    const databasePath = await tempDatabase();
    const kept = transcript('keep0000000', '共同的草原內容，保留下來。');
    const deleted = transcript('gone0000000', '共同的草原內容，只有這篇有獨特的峽谷字。');
    let vault = [kept, deleted];
    await withSearch(databasePath, () => vault, async (search, backend) => {
      expect((await search.search({ query: '草原' })).total).toBe(2);
      const excluded = await backend.search({ query: '草原' }, [deleted.id]);
      expect([excluded.total, excluded.hits.map(({ id }) => id)]).toEqual([1, [kept.id]]);
      vault = [kept];
      await search.remove(deleted.id);
      expect((await search.search({ query: '峽谷' })).total).toBe(0);
      const common = await search.search({ query: '草原' });
      expect(common.hits.map(({ id }) => id)).toEqual([kept.id]);
      expect(common.total).toBe(1);
    });
    await withSearch(databasePath, () => vault, async (search, _backend, rebuilds) => {
      expect(rebuilds).toBe(0);
      expect((await search.search({ query: '峽谷' })).total).toBe(0);
    });
  });

  it('finds an English word in the last paragraph of a document longer than 80,000 characters', async () => {
    const filler = '這一段逐字稿談半導體與供應鏈的變化，也提到 market outlook 與 roadmap。\n\n'.repeat(2_000);
    const long = transcript('longbody000', `${filler}The last paragraph mentions a zeppelin.`);
    expect(long.bodyMarkdown.length).toBeGreaterThan(80_000);
    await withSearch(await tempDatabase(), () => [long], async (search) => {
      const result = await search.search({ query: 'zeppelin' });
      expect(result.hits.map(({ id }) => id)).toEqual([long.id]);
      expect(result.hits[0]!.snippet).toContain('<mark>zeppelin</mark>');
    });
  });

  it('keeps the main thread free while the database indexes a long document, so other requests are answered meanwhile', async () => {
    const gate = new SharedArrayBuffer(8);
    const control = new Int32Array(gate);
    const databasePath = await tempDatabase();
    workerOverride.gate = gate;
    let backend: SqliteSearchBackend;
    try {
      backend = await openBackend(databasePath);
    } finally {
      workerOverride.gate = null;
    }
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
    const databasePath = await tempDatabase();
    workerOverride.exitBeforeReady = true;
    try {
      await expect(openSearchBackend(databasePath)).rejects.toThrow(/exited/i);
    } finally {
      workerOverride.exitBeforeReady = false;
    }
  });
});
