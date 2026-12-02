import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { DocumentMetadata, DocumentStatus, DocumentStatusCounts, SavedDocument } from '../../shared/documents/document-types.js';
import type { SearchHit, SearchQuery, SearchResponse } from '../../shared/api/search-types.js';
import { NO_PUBLISHER_ID } from '../../shared/documents/document-vault.js';
import { planFragmentQuery } from './fragment-query.js';
import { queryTerms, splitLettersFromDigits, typoCandidateTerms, wordMatch, type IndexedTerms, type MarkedTerm, type QueryTerm } from './latin-query.js';
import type { SearchLexicon } from './search-lexicon.js';
import { normalizeSearchText } from './search-normalization.js';
import { searchSnippet } from './search-snippet.js';

const MAX_TOTAL_HITS = 10_000;
const CODE_WIDTH = 5;
const END_OF_FIELD = 'z'.repeat(CODE_WIDTH);
const FIELD_WEIGHTS = '3.0, 2.0, 1.0';

const SCHEMA = `
  pragma journal_mode = wal;
  pragma synchronous = normal;
  create table if not exists docs (
    rowid integer primary key, id text unique not null, ord integer not null,
    sourceType text not null, publisherId text, publishedAtEpoch integer, status text not null,
    metadata text not null, body text not null, searchBody text not null, terms text not null, hash text not null);
  create index if not exists docs_ord on docs(ord);
  create virtual table if not exists grams using fts5(
    t, p, b, content='', contentless_delete=1, detail=full, tokenize='ascii', prefix='${CODE_WIDTH}');
  create virtual table if not exists words using fts5(
    t, p, b, content='', contentless_delete=1, detail=full, tokenize='unicode61 remove_diacritics 0', prefix='2 3 4');
  create table if not exists latin_terms (term text primary key, docs integer not null) without rowid;
  create virtual table if not exists temp.words_vocab using fts5vocab(main, words, row);
`;

interface MatchedRow {
  id: string;
  status: DocumentStatus;
}

interface Filters {
  sql: string;
  params: SQLInputValue[];
}

export class SearchIndex {
  private readonly statements: ReturnType<typeof prepareStatements>;

  private constructor(private readonly db: DatabaseSync, private readonly lexicon: SearchLexicon) {
    this.statements = prepareStatements(db);
  }

  static open(databasePath: string, lexicon: SearchLexicon): SearchIndex {
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(SCHEMA);
      return new SearchIndex(db, lexicon);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  count(): number {
    return Number(this.statements.count.get()!.n);
  }

  countCurrent(documents: SavedDocument[]): number {
    return documents.filter((document) => this.statements.hashOf.get(document.id)?.hash === contentHash(document)).length;
  }

  clear(): void {
    this.transaction(() => {
      this.db.exec(`delete from docs; delete from latin_terms;
        insert into grams(grams) values ('delete-all'); insert into words(words) values ('delete-all');`);
    });
  }

  insert(documents: SavedDocument[]): void {
    this.transaction(() => {
      let nextOrder = Number(this.statements.nextOrder.get()!.n);
      for (const document of documents) {
        const previous = this.removeRow(document.id);
        this.insertRow(document, previous ?? nextOrder++);
      }
    });
  }

  remove(ids: string[]): void {
    this.transaction(() => {
      for (const id of ids) this.removeRow(id);
    });
  }

  search(query: SearchQuery, excludeIds: string[]): SearchResponse {
    const { rows, fragments, marked } = this.match(query);
    const excluded = new Set(excludeIds);
    const matched = rows.filter(({ id }) => !excluded.has(id)).slice(0, MAX_TOTAL_HITS);
    const statusCounts: DocumentStatusCounts = { draft: 0, published: 0 };
    for (const row of matched) statusCounts[row.status] += 1;
    const ordered = query.status ? matched.filter((row) => row.status === query.status) : matched;
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    return {
      hits: ordered.slice(offset, offset + limit).map(({ id }) => this.hit(id, { fragments, terms: marked })),
      total: ordered.length,
      statusCounts,
      offset,
      limit,
    };
  }

  private match(query: SearchQuery): { rows: MatchedRow[]; fragments: string[]; marked: MarkedTerm[] } {
    const plan = planFragmentQuery(query.query, this.lexicon);
    const filters = filterClause(query);
    if (!plan.normalized) {
      const rows = this.db.prepare(`select d.id, d.status from docs d where ${filters.sql} order by d.ord`).all(...filters.params);
      return { rows: rows as unknown as MatchedRow[], fragments: [], marked: [] };
    }
    if (!plan.hasHan) {
      const { rows, marked } = this.rankedWords(this.queryTerms(plan.normalized), filters);
      return { rows, fragments: [], marked };
    }
    const eligibleRows = this.db.prepare(`select d.id, d.status from grams join docs d on d.rowid = grams.rowid
      where grams match ? and ${filters.sql} order by d.ord`)
      .all(plan.groups.map(fragmentExpression).join(' AND '), ...filters.params) as unknown as MatchedRow[];
    const eligible = new Map(eligibleRows.map((row) => [row.id, row]));
    const primary = this.rankedWords(this.queryTerms(plan.normalized), filters).rows.filter(({ id }) => eligible.has(id));
    const primaryIds = new Set(primary.map(({ id }) => id));
    const latin = plan.latinQuery ? this.rankedWords(this.queryTerms(plan.latinQuery), filters) : null;
    const fallback = (latin ? latin.rows : eligibleRows).filter(({ id }) => eligible.has(id) && !primaryIds.has(id));
    return {
      rows: [...primary, ...fallback].map(({ id }) => eligible.get(id)!),
      fragments: plan.groups,
      marked: latin?.marked ?? [],
    };
  }

  private rankedWords(terms: QueryTerm[], filters: Filters): { rows: MatchedRow[]; marked: MarkedTerm[] } {
    if (terms.length === 0) return { rows: [], marked: [] };
    const { tiers, marked } = wordMatch(terms, this.indexedTerms());
    const statement = this.db.prepare(`select d.id, d.status from words join docs d on d.rowid = words.rowid
      where words match ? and ${filters.sql} order by bm25(words, ${FIELD_WEIGHTS}), d.ord`);
    const seen = new Set<string>();
    const rows: MatchedRow[] = [];
    for (const expression of tiers) {
      for (const row of statement.all(expression, ...filters.params) as unknown as MatchedRow[]) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    }
    return { rows, marked };
  }

  private indexedTerms(): IndexedTerms {
    type TermRow = { term: string; docs: number };
    return {
      startingWith: (prefix) => this.statements.termsInRange.all(prefix, `${prefix}\x7f`) as unknown as TermRow[],
      exact: (term) => this.statements.termExact.get(term) as TermRow | undefined,
      isWord: (word) => this.statements.vocabDocs.get(word) !== undefined,
    };
  }

  private queryTerms(normalized: string): QueryTerm[] {
    return queryTerms(normalized, (text) => this.wordTokens(text));
  }

  private wordTokens(normalized: string): string[] {
    return this.lexicon.cut(normalized).map((token) => token.word)
      .filter((word) => /[\p{L}\p{N}]/u.test(word))
      .map(splitLettersFromDigits);
  }

  private hit(id: string, matches: { fragments: string[]; terms: MarkedTerm[] }): SearchHit {
    const row = this.statements.hitOf.get(id) as { metadata: string; body: string; searchBody: string };
    return { ...JSON.parse(row.metadata) as DocumentMetadata, snippet: searchSnippet(row.body, row.searchBody, matches) };
  }

  private insertRow(document: SavedDocument, order: number): void {
    const fields = [document.title, document.publisher?.name ?? '', document.bodyMarkdown].map(normalizeSearchText) as [string, string, string];
    const words = fields.map((field) => this.wordTokens(field).join(' ')) as [string, string, string];
    const terms = [...typoCandidateTerms(words)];
    const { rowid } = this.statements.insertDoc.get(
      document.id, order, document.sourceType, document.publisher?.id ?? null,
      document.publishedAt ? Date.parse(document.publishedAt) : null, document.status,
      JSON.stringify(hitMetadata(document)), document.bodyMarkdown, fields[2], terms.join(' '), contentHash(document),
    ) as { rowid: number };
    this.statements.insertGrams.run(rowid, ...fields.map(bigramTokens));
    this.statements.insertWords.run(rowid, ...words);
    for (const term of terms) this.statements.addTerm.run(term);
  }

  private removeRow(id: string): number | null {
    const row = this.statements.rowOf.get(id) as { rowid: number; ord: number; terms: string } | undefined;
    if (!row) return null;
    for (const term of row.terms.split(' ').filter(Boolean)) {
      this.statements.dropTerm.run(term);
      this.statements.deleteUnusedTerm.run(term);
    }
    this.statements.deleteGrams.run(row.rowid);
    this.statements.deleteWords.run(row.rowid);
    this.statements.deleteDoc.run(row.rowid);
    return row.ord;
  }

  private transaction(work: () => void): void {
    this.db.exec('begin');
    try {
      work();
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }
}

function prepareStatements(db: DatabaseSync) {
  return {
    count: db.prepare('select count(*) as n from docs'),
    nextOrder: db.prepare('select coalesce(max(ord) + 1, 0) as n from docs'),
    rowOf: db.prepare('select rowid, ord, terms from docs where id = ?'),
    hashOf: db.prepare('select hash from docs where id = ?'),
    insertDoc: db.prepare(`insert into docs(id, ord, sourceType, publisherId, publishedAtEpoch, status, metadata, body, searchBody, terms, hash)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning rowid`),
    insertGrams: db.prepare('insert into grams(rowid, t, p, b) values (?, ?, ?, ?)'),
    insertWords: db.prepare('insert into words(rowid, t, p, b) values (?, ?, ?, ?)'),
    deleteDoc: db.prepare('delete from docs where rowid = ?'),
    deleteGrams: db.prepare('delete from grams where rowid = ?'),
    deleteWords: db.prepare('delete from words where rowid = ?'),
    addTerm: db.prepare('insert into latin_terms(term, docs) values (?, 1) on conflict(term) do update set docs = docs + 1'),
    dropTerm: db.prepare('update latin_terms set docs = docs - 1 where term = ?'),
    deleteUnusedTerm: db.prepare('delete from latin_terms where term = ? and docs <= 0'),
    termsInRange: db.prepare('select term, docs from latin_terms where term >= ? and term < ?'),
    termExact: db.prepare('select term, docs from latin_terms where term = ?'),
    vocabDocs: db.prepare('select doc from temp.words_vocab where term = ?'),
    hitOf: db.prepare('select metadata, body, searchBody from docs where id = ?'),
  };
}

export function contentHash(document: SavedDocument): string {
  return createHash('sha256').update(JSON.stringify([hitMetadata(document), document.bodyMarkdown])).digest('hex');
}

function hitMetadata(document: SavedDocument): DocumentMetadata {
  const details = (document as unknown as Record<string, unknown>)[document.sourceType];
  return {
    id: document.id,
    type: document.type,
    sourceType: document.sourceType,
    sourceId: document.sourceId,
    sourceUrl: document.sourceUrl,
    title: document.title,
    publisher: document.publisher ? { id: document.publisher.id ?? null, name: document.publisher.name } : null,
    publishedAt: document.publishedAt,
    collectedAt: document.collectedAt,
    status: document.status,
    ...(details ? { [document.sourceType]: details } : {}),
  };
}

function filterClause(query: SearchQuery): Filters {
  const where = ['1 = 1'];
  const params: SQLInputValue[] = [];
  if (query.sourceType) {
    where.push('d.sourceType = ?');
    params.push(query.sourceType);
  }
  if (query.publisherId === NO_PUBLISHER_ID) {
    where.push('d.publisherId is null');
  } else if (query.publisherId) {
    where.push('d.publisherId = ?');
    params.push(query.publisherId);
  }
  if (query.publishedFrom) {
    where.push('d.publishedAtEpoch >= ?');
    params.push(Date.parse(`${query.publishedFrom}T00:00:00.000Z`));
  }
  if (query.publishedTo) {
    where.push('d.publishedAtEpoch <= ?');
    params.push(Date.parse(`${query.publishedTo}T23:59:59.999Z`));
  }
  return { sql: where.join(' and '), params };
}

function encodeCodePoint(character: string): string {
  let value = character.codePointAt(0)!;
  let code = '';
  for (let i = 0; i < CODE_WIDTH; i += 1) {
    code = String.fromCharCode(97 + (value % 26)) + code;
    value = Math.floor(value / 26);
  }
  return code;
}

function bigramTokens(text: string): string {
  const codes = [...text].map(encodeCodePoint);
  if (codes.length === 0) return '';
  const tokens: string[] = [];
  for (let i = 0; i < codes.length - 1; i += 1) tokens.push(codes[i]! + codes[i + 1]!);
  tokens.push(codes.at(-1)! + END_OF_FIELD);
  return tokens.join(' ');
}

function fragmentExpression(fragment: string): string {
  const codes = [...fragment].map(encodeCodePoint);
  if (codes.length === 1) return `${codes[0]}*`;
  const tokens: string[] = [];
  for (let i = 0; i < codes.length - 1; i += 1) tokens.push(codes[i]! + codes[i + 1]!);
  return `"${tokens.join(' ')}"`;
}
