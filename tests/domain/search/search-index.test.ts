// Broken, a corrupt search database row silently produces malformed counts or fields, or a changed lexicon/normalizer silently reuses a stale index.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { parseAliases } from '../../../src/domain/search/search-aliases.js';
import { SearchIndex } from '../../../src/domain/search/search-index.js';
import { createSearchLexicon, parseLexicon } from '../../../src/domain/search/search-lexicon.js';
import { parseCharVariants } from '../../../src/domain/search/search-normalization.js';

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const simpleLexicon = createSearchLexicon({
  entries: parseLexicon('森林 100\n觀測 100\n'),
});

function sampleDocument(id: string): SavedDocument {
  return {
    id: `youtube:${id}`,
    type: 'Transcript',
    sourceType: 'youtube',
    sourceId: id,
    sourceUrl: `https://www.youtube.com/watch?v=${id}`,
    title: '森林觀測 Forest',
    publisher: { id: 'UC-1', name: '頻道' },
    publishedAt: '2026-10-01T00:00:00.000Z',
    collectedAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
    revision: 'rev-test',
    status: 'published',
    contentExtent: 'full',
    details: null,
    bodyMarkdown: '這是一份關於森林觀測與 forest telemetry 的測試文件。',
  };
}

describe('SearchIndex with malformed SQLite rows', () => {
  it('rejects a corrupt document status across empty, Han and Latin queries', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-index-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'search.sqlite');
    const index = SearchIndex.open(file, simpleLexicon);
    cleanup.push(() => index.close());
    index.insert([sampleDocument('aaaaaaaaaa1')]);

    const raw = new DatabaseSync(file);
    try {
      raw.prepare("update docs set status = 'bogus' where id = ?").run('youtube:aaaaaaaaaa1');
    } finally {
      raw.close();
    }

    expect(() => index.search({ query: '' }, [])).toThrow(/status.*bogus/u);
    expect(() => index.search({ query: '林觀' }, [])).toThrow(/status.*bogus/u);
    expect(() => index.search({ query: '森林觀測' }, [])).toThrow(/status.*bogus/u);
    expect(() => index.search({ query: 'forest' }, [])).toThrow(/status.*bogus/u);
  });

  it.each([
    ['broken JSON', '{'],
    ['missing required fields', JSON.stringify({ id: 'youtube:aaaaaaaaaa1' })],
  ])('rejects corrupt metadata JSON (%s) when returning search hits', async (_label, broken) => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-index-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'search.sqlite');
    const index = SearchIndex.open(file, simpleLexicon);
    cleanup.push(() => index.close());
    index.insert([sampleDocument('aaaaaaaaaa1')]);

    const raw = new DatabaseSync(file);
    try {
      raw.prepare('update docs set metadata = ? where id = ?').run(broken, 'youtube:aaaaaaaaaa1');
    } finally {
      raw.close();
    }

    expect(() => index.search({ query: 'forest' }, [])).toThrow(/Invalid document metadata/u);
  });
});

describe('SearchIndex built_with fingerprint', () => {
  it('reuses the index when only alias direction changes, and clears it when char variants, domain terms or built_with change', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-fingerprint-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'search.sqlite');
    const baseEntries = parseLexicon('森林 100\n觀測 100\n');

    const first = SearchIndex.open(file, createSearchLexicon({
      entries: baseEntries,
      aliases: parseAliases('回复 -> 回覆\n'),
    }));
    first.insert([sampleDocument('aaaaaaaaaa1')]);
    first.close();

    const directionOnly = SearchIndex.open(file, createSearchLexicon({
      entries: baseEntries,
      aliases: parseAliases('回复 回覆\n'),
    }));
    expect(directionOnly.count()).toBe(1);
    directionOnly.close();

    const domainAdded = SearchIndex.open(file, createSearchLexicon({
      entries: baseEntries,
      domainTerms: ['自結合併'],
      aliases: parseAliases('回复 回覆\n'),
    }));
    expect(domainAdded.count()).toBe(0);
    expect(domainAdded.versions()).toEqual([]);
    domainAdded.insert([sampleDocument('aaaaaaaaaa1')]);
    domainAdded.close();

    const variantChanged = SearchIndex.open(file, createSearchLexicon({
      entries: baseEntries,
      domainTerms: ['自結合併'],
      charVariants: parseCharVariants('瞭 了\n'),
      aliases: parseAliases('回复 回覆\n'),
    }));
    expect(variantChanged.count()).toBe(0);
    variantChanged.insert([sampleDocument('aaaaaaaaaa1')]);
    variantChanged.close();

    const raw = new DatabaseSync(file);
    try {
      raw.exec('drop table built_with');
    } finally {
      raw.close();
    }

    const missingFingerprint = SearchIndex.open(file, createSearchLexicon({
      entries: baseEntries,
      domainTerms: ['自結合併'],
      charVariants: parseCharVariants('瞭 了\n'),
      aliases: parseAliases('回复 回覆\n'),
    }));
    expect(missingFingerprint.count()).toBe(0);
    missingFingerprint.close();
  });
});
