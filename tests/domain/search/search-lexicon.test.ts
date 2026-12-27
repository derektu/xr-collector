// Broken, a query splits terms inconsistently, misses companion dictionaries, or accepts malformed lexicon files.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { planFragmentQuery } from '../../../src/domain/search/fragment-query.js';
import { parseAliases } from '../../../src/domain/search/search-aliases.js';
import { SearchIndex } from '../../../src/domain/search/search-index.js';
import {
  createSearchLexicon,
  loadSearchLexicon,
  parseDomainTerms,
  parseLexicon,
  type SearchLexicon,
} from '../../../src/domain/search/search-lexicon.js';
import { parseCharVariants } from '../../../src/domain/search/search-normalization.js';

const resource = path.resolve('resources/search/coct-main.txt');
const lexiconPromise = loadSearchLexicon(resource);

const words = (lexicon: SearchLexicon, text: string) =>
  lexicon.cut(lexicon.normalizer.normalize(text)).map(({ word }) => word);

describe('external COCT search lexicon and companion dictionaries', () => {
  it('folds COCT entries, merges homographic frequencies and keeps domain and alias terms whole', async () => {
    const lexicon = await lexiconPromise;
    const cases: Array<[string, string[]]> = [
      ['離岸風電', ['离岸风电']],
      ['供應鏈重組', ['供应链', '重组']],
      ['自結合併營收', ['自结合并', '营收']],
      ['研究生命起源', ['研究', '生命', '起源']],
      ['觀光產業', ['观光', '产业']],
      ['AI半導體2026', ['ai', '半导体', '2026']],
      ['台越，觀光', ['台', '越', ',', '观光']],
      ['半導 體', ['半', '导', ' ', '体']],
      ['自由現金流量', ['自由现金流量']],
      ['乾燥幹部頭髮發展', ['干燥', '干部', '头发', '发展']],
    ];
    for (const [text, expected] of cases) expect(words(lexicon, text), text).toEqual(expected);
  });

  it('plans Chinese fragments with alias expansion, adjacent unknown Han runs, quotes and Latin terms', async () => {
    const lexicon = await lexiconPromise;
    expect(planFragmentQuery('觀光產業', lexicon)).toMatchObject({
      fragmentGroups: [['观光'], ['产业']],
      latinQuery: '',
      hasHan: true,
    });
    expect(planFragmentQuery('台越 觀光', lexicon)).toMatchObject({
      fragmentGroups: [['台越'], ['观光']],
    });
    expect(planFragmentQuery('AI半導體2026', lexicon)).toMatchObject({
      fragmentGroups: [['半导体']],
      latinQuery: 'ai 2026',
    });
    expect(planFragmentQuery('"AI 半導體" 供應鏈', lexicon)).toMatchObject({
      fragmentGroups: [['ai 半导体'], ['供应链', '供应炼']],
    });
    expect(planFragmentQuery('回复', lexicon).fragmentGroups).toEqual([['回复', '回覆']]);
    expect(planFragmentQuery('回覆', lexicon).fragmentGroups).toEqual([['回覆']]);
    expect(planFragmentQuery('自結合併', lexicon).fragmentGroups).toEqual([['自结合并']]);
  });

  it('supports # comments in lexicon and domain-terms while preserving # inside words', () => {
    expect(parseLexicon('# 註解\nC# 50 n # 語言\n現金 100\n')).toEqual([
      { word: 'C#', frequency: 50 },
      { word: '現金', frequency: 100 },
    ]);
    expect(parseDomainTerms('# 領域詞\nC# # 保留井字\n供應鏈\n')).toEqual(['C#', '供應鏈']);
  });

  it('merges frequencies of folded homographs and registers alias terms as complete words', () => {
    const base = parseLexicon('上升 50\n上昇 50\n供應 100\n鏈 10\n');
    const lexicon = createSearchLexicon({ entries: base, aliases: parseAliases('供應鏈 供應鍊\n') });
    expect(words(lexicon, '供應鏈重組')).toEqual(['供应链', '重', '组']);
    expect(words(lexicon, '上升趨勢')).toEqual(['上升', '趋', '势']);
  });

  it('computes an order-independent fingerprint sensitive to lexicon terms but not alias direction', () => {
    const entries = parseLexicon('自由 100\n現金 100\n流量 100\n');
    const original = createSearchLexicon({ entries, aliases: parseAliases('回复 -> 回覆\n') });
    const reversedEntries = createSearchLexicon({ entries: [...entries].reverse(), aliases: parseAliases('回复 回覆\n') });
    const withDomainTerm = createSearchLexicon({ entries, domainTerms: ['均線'], aliases: parseAliases('回复 -> 回覆\n') });
    expect(reversedEntries.fingerprint).toBe(original.fingerprint);
    expect(withDomainTerm.fingerprint).not.toBe(original.fingerprint);
  });

  it('buffers ASCII runs and rejects unsegmentable terms', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-lexicon-'));
    try {
      const dictionaryPath = path.join(root, 'dictionary.txt');
      await writeFile(dictionaryPath, 'abc 100 n\ns 1 n\n');
      expect((await loadSearchLexicon(dictionaryPath)).cut('abcs').map(({ word }) => word)).toEqual(['abc', 's']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    for (const term of ['KD 指標', 'P/E', '']) {
      expect(() => createSearchLexicon({ domainTerms: [term] })).toThrow(/Search lexicon term/u);
    }
  });

  it('loads sibling char-variants, aliases and domain-terms when present and treats absent files as empty', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-lexicon-companions-'));
    try {
      const dictionaryPath = path.join(root, 'coct-main.txt');
      await writeFile(dictionaryPath, '供應 100 n\n鏈 10 n\n');
      const bare = await loadSearchLexicon(dictionaryPath);
      expect(words(bare, '供應鏈')).toEqual(['供应', '链']);

      await writeFile(path.join(root, 'char-variants.txt'), '瞭 了\n');
      await writeFile(path.join(root, 'aliases.txt'), '計畫 計劃\n');
      await writeFile(path.join(root, 'domain-terms.txt'), '自結合併\n');
      const full = await loadSearchLexicon(dictionaryPath);
      expect(full.normalizer.normalize('瞭解')).toBe('了解');
      expect(full.aliases.expandFragment('計畫', '计画')).toEqual(['计画', '计划']);
      expect(words(full, '自結合併')).toEqual(['自结合并']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces folding, whole-word and alias contracts generically across every entry in bundled companion dictionaries', async () => {
    const lexicon = await lexiconPromise;
    const directory = path.dirname(resource);
    const [charVariantsText, aliasesText, domainTermsText] = await Promise.all([
      readFile(path.join(directory, 'char-variants.txt'), 'utf8'),
      readFile(path.join(directory, 'aliases.txt'), 'utf8'),
      readFile(path.join(directory, 'domain-terms.txt'), 'utf8'),
    ]);

    const charVariants = parseCharVariants(charVariantsText);
    for (const [from, to] of charVariants) {
      const foldedFrom = lexicon.normalizer.normalize(from);
      const foldedTo = lexicon.normalizer.normalize(to);
      expect(foldedFrom, `char-variant ${from} -> ${to}`).toBe(foldedTo);
      expect(lexicon.normalizer.normalize(foldedFrom), `idempotent ${from}`).toBe(foldedFrom);
    }

    const domainTerms = parseDomainTerms(domainTermsText);
    for (const term of domainTerms) {
      const normalized = lexicon.normalizer.normalize(term);
      expect(lexicon.cut(normalized).map(({ word }) => word), `domain-term ${term}`).toEqual([normalized]);
    }

    const aliases = parseAliases(aliasesText);
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-bundled-aliases-'));
    const index = SearchIndex.open(path.join(root, 'search.sqlite'), lexicon);
    try {
      const docs: SavedDocument[] = [];
      const makeDoc = (id: string, body: string): SavedDocument => ({
        id: `note:${id}`,
        type: 'Note',
        sourceType: 'note',
        sourceId: id,
        sourceUrl: null,
        title: '',
        publisher: null,
        publishedAt: null,
        collectedAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        revision: 'rev-test',
        status: 'published',
        contentExtent: 'full',
        details: null,
        bodyMarkdown: body,
      });

      const rules = aliases.map((rule, ruleIndex) => {
        const tag = `rule${ruleIndex}tag`;
        if (rule.kind === 'group') {
          const termDocs = rule.terms.map((term, termIndex) => {
            const id = `g${ruleIndex}t${termIndex}`;
            docs.push(makeDoc(id, `${tag} ${term}`));
            return { term, id: `note:${id}` };
          });
          return { kind: 'group' as const, tag, termDocs };
        }
        const fromId = `o${ruleIndex}from`;
        docs.push(makeDoc(fromId, `${tag} ${rule.from}`));
        const targetDocs = rule.to.map((target, targetIndex) => {
          const id = `o${ruleIndex}to${targetIndex}`;
          docs.push(makeDoc(id, `${tag} ${target}`));
          return { term: target, id: `note:${id}` };
        });
        return { kind: 'oneway' as const, tag, from: rule.from, fromId: `note:${fromId}`, targetDocs };
      });

      index.insert(docs);

      for (const rule of rules) {
        if (rule.kind === 'group') {
          const expectedIds = rule.termDocs.map(({ id }) => id).sort();
          for (const { term } of rule.termDocs) {
            const normalized = lexicon.normalizer.normalize(term);
            expect(lexicon.cut(normalized).map(({ word }) => word), `alias group term ${term}`).toEqual([normalized]);
            const hitIds = index.search({ query: `${rule.tag} ${term}` }, []).hits.map(({ id }) => id).sort();
            expect(hitIds, `bidirectional alias ${term}`).toEqual(expectedIds);
          }
        } else {
          const normalizedFrom = lexicon.normalizer.normalize(rule.from);
          expect(lexicon.cut(normalizedFrom).map(({ word }) => word), `one-way alias source ${rule.from}`).toEqual([normalizedFrom]);
          const expectedFromIds = [rule.fromId, ...rule.targetDocs.map(({ id }) => id)].sort();
          const fromHits = index.search({ query: `${rule.tag} ${rule.from}` }, []).hits.map(({ id }) => id).sort();
          expect(fromHits, `one-way alias forward ${rule.from}`).toEqual(expectedFromIds);
          for (const { term, id } of rule.targetDocs) {
            const normalizedTarget = lexicon.normalizer.normalize(term);
            expect(lexicon.cut(normalizedTarget).map(({ word }) => word), `one-way alias target ${term}`).toEqual([normalizedTarget]);
            const reverseHits = index.search({ query: `${rule.tag} ${term}` }, []).hits.map(({ id: hitId }) => hitId);
            expect(reverseHits, `one-way alias reverse ${term}`).toContain(id);
            expect(reverseHits, `one-way alias no reverse leak ${term} -> ${rule.from}`).not.toContain(rule.fromId);
          }
        }
      }
    } finally {
      index.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['a missing main file', null, {}, /missing/u],
    ['a zero frequency', Buffer.from('詞 0 n\n'), {}, /invalid frequency/u],
    ['a duplicate raw word', Buffer.from('詞 1 n\n詞 2 n\n'), {}, /duplicate word/u],
    ['a line without a frequency', Buffer.from('詞\n'), {}, /word frequency/u],
    ['main file bytes that are not UTF-8', Buffer.from([0xff, 0xfe]), {}, /valid UTF-8/u],
    ['companion char-variants bytes that are not UTF-8', Buffer.from('詞 1 n\n'), { 'char-variants.txt': Buffer.from([0xff, 0xfe]) }, /valid UTF-8/u],
    ['malformed companion char-variants', Buffer.from('詞 1 n\n'), { 'char-variants.txt': Buffer.from('甲 Ａ\n') }, /line 1/u],
    ['companion aliases bytes that are not UTF-8', Buffer.from('詞 1 n\n'), { 'aliases.txt': Buffer.from([0xff, 0xfe]) }, /valid UTF-8/u],
    ['malformed companion aliases', Buffer.from('詞 1 n\n'), { 'aliases.txt': Buffer.from('孤詞\n') }, /line 1/u],
    ['companion domain-terms bytes that are not UTF-8', Buffer.from('詞 1 n\n'), { 'domain-terms.txt': Buffer.from([0xff, 0xfe]) }, /valid UTF-8/u],
    ['invalid companion domain-terms', Buffer.from('詞 1 n\n'), { 'domain-terms.txt': Buffer.from('P/E\n') }, /Search lexicon term/u],
  ])('refuses %s before the engine starts', async (_label, mainBytes, companions, error) => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-search-lexicon-'));
    try {
      const dictionaryPath = path.join(root, 'dictionary.txt');
      if (mainBytes) await writeFile(dictionaryPath, mainBytes);
      for (const [name, content] of Object.entries(companions)) {
        await writeFile(path.join(root, name), content);
      }
      await expect(loadSearchLexicon(dictionaryPath)).rejects.toThrow(error);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
