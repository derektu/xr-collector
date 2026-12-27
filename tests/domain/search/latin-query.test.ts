// Broken, an English query misses a document a user expects, such as a misspelled or split company
// name, or returns documents that only share scattered letters and digits with it.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { queryTerms } from '../../../src/domain/search/latin-query.js';
import { parseAliases } from '../../../src/domain/search/search-aliases.js';
import { createSearchLexicon } from '../../../src/domain/search/search-lexicon.js';
import type { SqliteSearchBackend } from '../../../src/domain/search/sqlite-search-backend.js';
import { openSearchBackend } from '../../support/search.js';

const bodies = {
  usbSpaced: 'a usb 4 dock',
  usbVersion: 'the usb 4.0 hub',
  usbApart: 'a usb cable with 40 pins',
  meego: 'the meego phone',
  jpMorgan: 'a jp morgan report',
  nvidia: 'nvidia gpu',
  intel: 'intel chips',
  windows: 'windows laptop',
  semiconductor: 'semiconductor roadmap',
  fiscal: 'fiscal 20241',
  version: 'version 8point3 release',
};

function note(id: string, body: string): SavedDocument {
  return {
    id: `note:${id}`, type: 'Note', sourceType: 'note', sourceId: id, sourceUrl: null, title: '筆記', publisher: null,
    publishedAt: null, collectedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', revision: 'rev-test', status: 'published', contentExtent: 'full',
    details: null, bodyMarkdown: body,
  };
}

let root: string;
let backend: SqliteSearchBackend;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'xr-latin-query-'));
  backend = await openSearchBackend(path.join(root, 'search.sqlite'));
  await backend.upsert(Object.entries(bodies).map(([id, body]) => note(id, body)));
});

afterAll(async () => {
  await backend.close();
  await rm(root, { recursive: true, force: true });
});

async function matched(query: string): Promise<string[]> {
  return (await backend.search({ query }, [])).hits.map(({ id }) => id.replace('note:', '')).sort();
}

describe('English query rules', () => {
  it.each([
    ['letters and digits split apart the same way in documents and queries', '8point3', ['version']],
    ['letters and digits split apart the same way in documents and queries', 'point 3', ['version']],
    ['letter and digit parts of one word must stay adjacent', 'usb4', ['usbSpaced', 'usbVersion']],
    ['adjacent query words may join into one word', 'Mee Go', ['meego']],
    ['a query word may split into two adjacent indexed words', 'JPMorgan', ['jpMorgan']],
    ['up to 4 letters allow no typo', 'intl', []],
    ['5 to 8 letters allow one typo', 'Nvdia', ['nvidia']],
    ['5 to 8 letters allow no second typo', 'Nvdai', []],
    ['9 letters or more allow two typos', 'smeiconductro', ['semiconductor']],
    ['9 letters or more allow no third typo', 'smeicnoductro', []],
    ['a wrong first letter counts as two typos', 'Bindows', []],
    ['a wrong first letter counts as two typos', 'xemiconductor', ['semiconductor']],
    ['only the last query word matches as a prefix', 'roadmap semicon', ['semiconductor']],
    ['only the last query word matches as a prefix', 'semicon roadmap', []],
    ['the last query word may be a misspelled prefix', 'semicondcu', ['semiconductor']],
    ['numbers allow no typo', '20240', []],
  ])('%s: %s', async (_rule, query, expected) => {
    expect(await matched(query)).toEqual([...expected].sort());
  });

  it('keeps repeated English terms exact instead of deduplicating into a prefix match', async () => {
    const exactCheck = await mkdtemp(path.join(tmpdir(), 'xr-latin-repeat-'));
    const repeated = await openSearchBackend(path.join(exactCheck, 'search.sqlite'));
    try {
      await repeated.upsert([note('exact', 'ai 晶片'), note('prefix', 'air 飛機')]);
      expect((await repeated.search({ query: 'ai ai' }, [])).hits.map(({ id }) => id)).toEqual(['note:exact']);
    } finally {
      await repeated.close();
      await rm(exactCheck, { recursive: true, force: true });
    }
  });

  it('ranks exact words first, then prefixes, then typos', async () => {
    const ranking = await mkdtemp(path.join(tmpdir(), 'xr-latin-ranking-'));
    const ranked = await openSearchBackend(path.join(ranking, 'search.sqlite'));
    try {
      await ranked.upsert([note('typo', 'a widow here'), note('prefix', 'many windows here'), note('exact', 'a window here')]);
      expect((await ranked.search({ query: 'window' }, [])).hits.map(({ id }) => id)).toEqual(['note:exact', 'note:prefix', 'note:typo']);
    } finally {
      await ranked.close();
      await rm(ranking, { recursive: true, force: true });
    }
  });

  it('aligns raw slices per sub-token when expanding one-way aliases inside hyphenated or mixed domain terms', () => {
    const lexicon = createSearchLexicon({
      domainTerms: ['回复-專案', 'a-回复', 'a1-回复'],
      aliases: parseAliases('回复 -> 回覆\n'),
    });

    expect(queryTerms(lexicon.normalizer.normalizeRaw('回复-專案'), lexicon)).toEqual([
      { text: '回复', phrase: false, alternatives: ['回复', '回覆'] },
      { text: '专案', phrase: false },
    ]);
    expect(queryTerms(lexicon.normalizer.normalizeRaw('a-回复'), lexicon)).toEqual([
      { text: 'a', phrase: false },
      { text: '回复', phrase: false, alternatives: ['回复', '回覆'] },
    ]);
    expect(queryTerms(lexicon.normalizer.normalizeRaw('a1-回复'), lexicon)).toEqual([
      { text: 'a', phrase: false },
      { text: '1', phrase: false },
      { text: '回复', phrase: false, alternatives: ['回复', '回覆'] },
    ]);
    expect(queryTerms(lexicon.normalizer.normalizeRaw('回复-專案 回复-專案'), lexicon)).toEqual([
      { text: '回复', phrase: false, alternatives: ['回复', '回覆'] },
      { text: '专案', phrase: false },
    ]);
    expect(queryTerms(lexicon.normalizer.normalizeRaw('usb4 a-回复'), lexicon)).toEqual([
      { text: 'usb 4', phrase: true },
      { text: 'a', phrase: false },
      { text: '回复', phrase: false, alternatives: ['回复', '回覆'] },
    ]);
  });
});
