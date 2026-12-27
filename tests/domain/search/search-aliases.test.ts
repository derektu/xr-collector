// Broken, phrase-family aliases miss variant writings, leak reverse matches on one-way rules, blow up on repeated alias queries, or misrank mixed Latin-Chinese queries.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { createAliasExpander, parseAliases } from '../../../src/domain/search/search-aliases.js';
import { SearchIndex } from '../../../src/domain/search/search-index.js';
import { createSearchLexicon, parseLexicon } from '../../../src/domain/search/search-lexicon.js';
import { defaultNormalizer } from '../../../src/domain/search/search-normalization.js';

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function note(id: string, body: string, title = '筆記'): SavedDocument {
  return {
    id: `note:${id}`,
    type: 'Note',
    sourceType: 'note',
    sourceId: id,
    sourceUrl: null,
    title,
    publisher: null,
    publishedAt: null,
    collectedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    revision: 'rev-test',
    status: 'published',
    contentExtent: 'full',
    details: null,
    bodyMarkdown: body,
  };
}

function markedSpans(snippet: string): string[] {
  return [...snippet.matchAll(/<mark>([^<]*)<\/mark>/gu)].map((match) => match[1] ?? '');
}

async function openTempIndex(documents: SavedDocument[], lexicon = createSearchLexicon()): Promise<SearchIndex> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-search-aliases-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const index = SearchIndex.open(path.join(root, 'search.sqlite'), lexicon);
  cleanup.push(() => index.close());
  index.insert(documents);
  return index;
}

function idsFor(index: SearchIndex, query: string): string[] {
  return index.search({ query }, []).hits.map(({ id }) => id.replace('note:', ''));
}

describe('external phrase-family aliases', () => {
  it('parses bidirectional groups, one-way rules and comments while rejecting invalid or duplicate rules', () => {
    expect(parseAliases('# 註解\n計畫 計劃 # 財經常用\n回复 -> 回覆 # 單向\n')).toEqual([
      { kind: 'group', terms: ['計畫', '計劃'] },
      { kind: 'oneway', from: '回复', to: ['回覆'] },
    ]);

    expect(() => parseAliases('台積電 TSMC\n')).toThrow(/line 1/u);
    expect(() => parseAliases('計畫 計劃\n計畫 專案\n')).toThrow(/line 2/u);
    expect(() => parseAliases('甲 -> 乙\n甲 -> 丙\n')).toThrow(/line 2/u);
    expect(() => parseAliases('孤詞\n')).toThrow(/line 1/u);
    expect(() => parseAliases('甲 -> 乙 -> 丙\n')).toThrow(/line 1/u);
    expect(() => parseAliases('甲 乙 -> 丙\n')).toThrow(/line 1/u);
    expect(() => createAliasExpander(defaultNormalizer, [
      { kind: 'group', terms: ['計畫', '計劃'] },
      { kind: 'group', terms: ['计画', '方案'] },
    ])).toThrow(/conflict/u);
    expect(() => createAliasExpander(defaultNormalizer, [
      { kind: 'oneway', from: '回复', to: ['回覆'] },
      { kind: 'group', terms: ['回復', '復原'] },
    ])).toThrow(/conflict/u);
  });

  it('caps fragment expansion at 16 combinations and exposes protectedTerms', () => {
    const expander = createAliasExpander(defaultNormalizer, parseAliases('甲乙 丙丁\n'));
    expect(expander.protectedTerms).toEqual(['甲乙', '丙丁']);
    const fiveRepeats = '甲乙'.repeat(5);
    const expanded = expander.expandFragment(fiveRepeats, fiveRepeats);
    expect(expanded.length).toBe(16);
    expect(expanded[0]).toBe(fiveRepeats);
  });

  it('matches repeated and mixed bidirectional aliases and highlights the document spelling', async () => {
    const lexicon = createSearchLexicon({ aliases: parseAliases('計畫 計劃\n') });
    const index = await openTempIndex([
      note('aa', '今年計畫與計畫執行'),
      note('ab', '今年計畫與計劃執行'),
      note('ba', '今年計劃與計畫執行'),
      note('bb', '今年計劃與計劃執行'),
    ], lexicon);

    expect(idsFor(index, '"計畫與計畫"').sort()).toEqual(['aa', 'ab', 'ba', 'bb']);
    const hit = index.search({ query: '計畫' }, []).hits.find(({ id }) => id === 'note:bb');
    expect(hit).toBeDefined();
    expect(markedSpans(hit?.snippet ?? '')).toEqual(['計劃', '計劃']);
  });

  it('expands one-way aliases only from left to right without polluting reverse queries', async () => {
    const lexicon = createSearchLexicon({ aliases: parseAliases('回复 -> 回覆\n') });
    const index = await openTempIndex([
      note('s', '公司已回复來信'),
      note('t', '公司已回覆來信'),
      note('recover', '景氣逐步回復正常'),
      note('repeat', '已收到回覆回復通知'),
    ], lexicon);

    expect(idsFor(index, '回复').sort()).toEqual(['recover', 'repeat', 's', 't']);
    expect(idsFor(index, '回覆').sort()).toEqual(['repeat', 't']);
    expect(idsFor(index, '"回复回复"')).toEqual(['repeat']);
    expect(idsFor(index, '回复 "回復|回覆"')).toEqual([]);
  });

  it('ranks joined English words together with Chinese alias expansions in either order', async () => {
    const lexicon = createSearchLexicon({
      entries: parseLexicon('統計 100\n畫面 100\n發表 100\n'),
      aliases: parseAliases('計畫 計劃\n'),
    });
    const index = await openTempIndex([
      note('fragment-only', 'meego 統計畫面'),
      note('split-a', 'mee go 計畫發表'),
      note('split-b', 'mee go 計劃發表'),
      note('joined-a', 'meego 計畫發表'),
      note('joined-b', 'meego 計劃發表'),
    ], lexicon);

    const forward = idsFor(index, 'mee go 計畫');
    expect(forward.at(-1)).toBe('fragment-only');
    expect(forward.slice(0, 4).sort()).toEqual(['joined-a', 'joined-b', 'split-a', 'split-b']);

    const reverse = idsFor(index, '計畫 mee go');
    expect(reverse.at(-1)).toBe('fragment-only');
    expect(reverse.slice(0, 4).sort()).toEqual(['joined-a', 'joined-b', 'split-a', 'split-b']);
  });

  it('deduplicates repeated and alternating alias terms without overflowing FTS5', async () => {
    const lexicon = createSearchLexicon({ aliases: parseAliases('計畫 計劃\n') });
    const index = await openTempIndex([note('a', '年度計畫'), note('b', '年度計劃')], lexicon);

    expect(idsFor(index, Array(100).fill('計畫').join(' ')).sort()).toEqual(['a', 'b']);
    expect(idsFor(index, Array(20).fill('計畫 計劃').join(' ')).sort()).toEqual(['a', 'b']);
  });

  it('marks snippets spanning long whitespace across a 2,000-character chunk boundary', async () => {
    const body = `${'甲'.repeat(1999)}計${' '.repeat(100)}畫結束`;
    const index = await openTempIndex([note('only', body)]);
    const hit = index.search({ query: '"計 畫"' }, []).hits[0];
    expect(hit).toBeDefined();
    expect(markedSpans(hit?.snippet ?? '')).toEqual([`計${' '.repeat(100)}畫`]);
  });
});
