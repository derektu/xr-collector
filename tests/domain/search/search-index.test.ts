// Broken, a corrupt search database row silently produces malformed counts or fields instead of failing cleanly.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { SearchIndex } from '../../../src/domain/search/search-index.js';
import type { SearchLexicon } from '../../../src/domain/search/search-lexicon.js';

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const simpleLexicon: SearchLexicon = {
  cut(text) {
    const tokens = [];
    for (const match of text.matchAll(/[a-z0-9]+|[\p{Script=Han}]+/giu)) {
      const start = match.index;
      tokens.push({ word: match[0], start, end: start + match[0].length });
    }
    return tokens;
  },
};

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
