// Broken, search misses what a user expects, shows deleted documents, or misses the end of a long document.
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { ManagedTranscriptSearch } from '../../../src/domain/search/managed-transcript-search.js';
import type { SqliteSearchBackend } from '../../../src/domain/search/sqlite-search-backend.js';
import { documentSource, openSearchBackend } from '../../support/search.js';
import { recordingLog } from '../../support/log.js';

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

  it('ranks title hits above publisher hits above body hits (3:2:1) regardless of Vault order', async () => {
    const databasePath = await tempDatabase();
    const inBody = {
      ...transcript('rankbody000', '正文段落提及半導體與 telemetry 分析。'),
      title: '一般主題',
      publisher: { id: 'rank-body', name: '一般頻道' },
    };
    const inPublisher = {
      ...transcript('rankpubl000', '這段正文完全沒有目標關鍵字。'),
      title: '一般主題',
      publisher: { id: 'rank-publ', name: '半導體 telemetry 研究室' },
    };
    const inTitle = {
      ...transcript('ranktitle00', '這段正文完全沒有目標關鍵字。'),
      title: '半導體 telemetry 趨勢',
      publisher: { id: 'rank-title', name: '一般頻道' },
    };

    await withSearch(databasePath, () => [inBody, inPublisher, inTitle], async (search) => {
      expect((await search.search({ query: '半導體' })).hits.map(({ id }) => id))
        .toEqual([inTitle.id, inPublisher.id, inBody.id]);
      expect((await search.search({ query: 'telemetry' })).hits.map(({ id }) => id))
        .toEqual([inTitle.id, inPublisher.id, inBody.id]);
    });
  });

  it('folds variants character-by-character without regional vocabulary expansion, and applies bundled char-variants, aliases and domain terms', async () => {
    const databasePath = await tempDatabase();
    const contextual = transcript('context0000', '发展、头发、干燥、干部；服务器與软件。');
    const regional = transcript('regional00', '發展、頭髮、乾燥、幹部；伺服器與軟體。');
    const taiVariants = [
      transcript('sink0000001', '飯店整修洗手臺與吧臺及講臺。'),
      transcript('sink0000002', '無障礙洗手台、吧台與櫃檯及舞臺動線。'),
      transcript('sink0000003', '公共區域增設洗手檯、櫃台、後臺面板與電臺面試室。'),
    ];
    const crossBoundary = [
      transcript('cross000001', '歐盟宣布對俄制裁新方案。'),
      transcript('cross000002', '主管機關核發的核准函已送達。'),
      transcript('cross000003', '季線支撐帶動股價拉升至新高。'),
    ];
    const companions = [
      transcript('var00000001', '訪談有助瞭解市場變化與外銷溫和復甦，衛星藉口排除。'),
      transcript('var00000002', '深入了解内需复苏，衞星與借口另案處理。'),
      transcript('alias000001', '董事會通過年度擴產計畫並強化全球供應鏈。'),
      transcript('alias000002', '研發部門擬定五年計劃並穩固在地供應鍊。'),
      transcript('oneway00001', '客服窗口已正式回覆投資人提問。'),
      transcript('oneway00002', '產線稼動率逐步回復正常水準。'),
      transcript('domain00001', '公司公告十月自結合併營收創高。'),
      transcript('domain00002', '公司自結財務並另案合併子公司。'),
    ];

    await withSearch(databasePath, () => [contextual, regional, ...taiVariants, ...crossBoundary, ...companions], async (search) => {
      const ids = async (query: string) => (await search.search({ query })).hits.map(({ id }) => id).sort();

      for (const query of ['發展', '頭髮', '乾燥', '幹部']) expect((await search.search({ query })).total, query).toBe(2);
      expect(await ids('服務器')).toEqual([contextual.id]);
      expect(await ids('伺服器')).toEqual([regional.id]);
      expect(await ids('軟件')).toEqual([contextual.id]);
      expect(await ids('軟體')).toEqual([regional.id]);

      for (const query of ['洗手台', '洗手臺', '洗手檯']) expect(await ids(query), query).toEqual(taiVariants.map(({ id }) => id).sort());
      for (const query of ['吧台', '吧臺']) expect(await ids(query), query).toEqual(['youtube:sink0000001', 'youtube:sink0000002']);
      for (const query of ['櫃台', '櫃檯']) expect(await ids(query), query).toEqual(['youtube:sink0000002', 'youtube:sink0000003']);
      expect(await ids('後台')).toEqual(['youtube:sink0000003']);
      expect(await ids('電台')).toEqual(['youtube:sink0000003']);
      expect(await ids('講台')).toEqual(['youtube:sink0000001']);
      expect(await ids('舞台')).toEqual(['youtube:sink0000002']);

      expect(await ids('制裁')).toEqual(['youtube:cross000001']);
      expect(await ids('核准')).toEqual(['youtube:cross000002']);
      expect(await ids('升至')).toEqual(['youtube:cross000003']);

      for (const query of ['了解', '瞭解', '復甦', '复苏', '衛星', '衞星', '借口', '藉口']) {
        expect(await ids(query), query).toEqual(['youtube:var00000001', 'youtube:var00000002']);
      }
      for (const query of ['計畫', '計劃', '供應鏈', '供應鍊']) {
        expect(await ids(query), query).toEqual(['youtube:alias000001', 'youtube:alias000002']);
      }
      expect(await ids('回复')).toEqual(['youtube:oneway00001', 'youtube:oneway00002']);
      expect(await ids('回覆')).toEqual(['youtube:oneway00001']);
      expect(await ids('自結合併')).toEqual(['youtube:domain00001']);
      expect(await ids('自結 合併')).toEqual(['youtube:domain00001', 'youtube:domain00002']);
    });
  });

  it('rebuilds automatically on startup when an existing database has a stale or missing built_with fingerprint', async () => {
    const databasePath = await tempDatabase();
    await withSearch(databasePath, () => [document], async () => undefined);

    const raw = new DatabaseSync(databasePath);
    try {
      raw.prepare('update built_with set id = ?').run('stale-fingerprint');
    } finally {
      raw.close();
    }

    await withSearch(databasePath, () => [document], async (search, _backend, rebuilds) => {
      expect(rebuilds).toBe(1);
      expect((await search.search({ query: '森林觀測' })).hits.map(({ id }) => id)).toEqual([document.id]);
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
    const wind = transcript('windpower00', '半導體、個股與現金流量；觀光設備帶動產業；離岸設備帶動風電；台積電 0050');
    const competitor = transcript('offshore000', '離岸設備');
    const ligature = transcript('ligature000', '台积电的 ﬃ 與 CoWoS🙂');
    const byPublisher = { ...transcript('publisher00', '正文沒有目標'), publisher: { id: 'rules', name: '片段規則 ＡＩ' } };
    await withSearch(databasePath, () => [wind, competitor, ligature, byPublisher], async (search) => {
      const ids = async (query: string) => (await search.search({ query })).hits.map(({ id }) => id).sort();
      expect(await ids('觀光產業')).toEqual([wind.id]);
      expect(await ids('觀光 產業')).toEqual([wind.id]);
      expect(await ids('"觀光產業"')).toEqual([]);
      expect(await ids('離岸風電')).toEqual([]);
      expect(await ids('離岸 風電')).toEqual([wind.id]);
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

  it('filters search by status with source and publisher filters, keeps statusCounts invariant, and persists across rebuild and restart', async () => {
    const databasePath = await tempDatabase();
    let docs: SavedDocument[] = [
      { ...transcript('ch1aaaaaaa1', 'ch1aaaaaaa1 談半導體產業，orchard observatory。', 'UC-one'), status: 'published' },
      { ...transcript('ch1aaaaaaa2', 'ch1aaaaaaa2 談半導體產業，orchard observatory。', 'UC-one'), status: 'draft' },
      { ...transcript('ch1aaaaaaa3', 'ch1aaaaaaa3 談半導體產業，orchard observatory。', 'UC-one'), status: 'published' },
      { ...transcript('ch2aaaaaaa1', 'ch2aaaaaaa1 談半導體產業，orchard observatory。', 'UC-two'), status: 'draft' },
      { ...transcript('ch2aaaaaaa2', 'ch2aaaaaaa2 談半導體產業，orchard observatory。', 'UC-two'), status: 'published' },
      { ...transcript('handwritten', '手寫的正文，半導體與 orchard。', 'UC-hand'), status: 'draft' },
    ];
    const ids = (hits: Array<{ id: string }>) => hits.map(({ id }) => id).sort();
    const checkStatus = async (
      search: ManagedTranscriptSearch,
      base: { query: string; sourceType?: string; publisherId?: string },
    ) => {
      const any = await search.search(base);
      const draft = await search.search({ ...base, status: 'draft' });
      const published = await search.search({ ...base, status: 'published' });
      for (const result of [any, draft, published]) expect(result.statusCounts, base.query).toEqual(any.statusCounts);
      expect(any.statusCounts.draft + any.statusCounts.published, base.query).toBe(any.total);
      expect([draft.total, published.total], base.query).toEqual([any.statusCounts.draft, any.statusCounts.published]);
      expect(draft.hits.every((hit) => hit.status === 'draft') && published.hits.every((hit) => hit.status === 'published')).toBe(true);
      return { draft: ids(draft.hits), published: ids(published.hits) };
    };

    const initialAll = {
      draft: ['youtube:ch1aaaaaaa2', 'youtube:ch2aaaaaaa1', 'youtube:handwritten'],
      published: ['youtube:ch1aaaaaaa1', 'youtube:ch1aaaaaaa3', 'youtube:ch2aaaaaaa2'],
    };
    const initialOne = {
      draft: ['youtube:ch1aaaaaaa2'],
      published: ['youtube:ch1aaaaaaa1', 'youtube:ch1aaaaaaa3'],
    };
    const afterPublish = {
      draft: ['youtube:ch2aaaaaaa1', 'youtube:handwritten'],
      published: ['youtube:ch1aaaaaaa1', 'youtube:ch1aaaaaaa2', 'youtube:ch1aaaaaaa3', 'youtube:ch2aaaaaaa2'],
    };

    await withSearch(databasePath, () => docs, async (search) => {
      expect(await checkStatus(search, { query: '半導體' })).toEqual(initialAll);
      expect(await checkStatus(search, { query: 'orchard' })).toEqual(initialAll);
      expect(await checkStatus(search, { query: '半導', sourceType: 'youtube', publisherId: 'UC-one' })).toEqual(initialOne);
      expect(await checkStatus(search, { query: 'orchard', sourceType: 'youtube', publisherId: 'UC-one' })).toEqual(initialOne);

      const promoted = { ...docs[1]!, status: 'published' as const };
      docs = docs.map((doc) => (doc.id === promoted.id ? promoted : doc));
      await search.index(promoted);

      expect(await checkStatus(search, { query: '半導體' })).toEqual(afterPublish);
      expect(await checkStatus(search, { query: 'orchard' })).toEqual(afterPublish);

      await search.rebuild();
      expect(await checkStatus(search, { query: '半導體' })).toEqual(afterPublish);
    });

    await withSearch(databasePath, () => docs, async (search, _backend, rebuilds) => {
      expect(rebuilds).toBe(0);
      const draftsAfterRestart = await search.search({ query: 'orchard', status: 'draft' });
      expect(ids(draftsAfterRestart.hits)).toEqual(afterPublish.draft);
      expect(draftsAfterRestart.statusCounts).toEqual({ draft: 2, published: 4 });
    });
  });
});
