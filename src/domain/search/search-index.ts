import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { DocumentStatus, DocumentStatusCounts, SavedDocument } from '../../shared/documents/document-types.js';
import type { SearchHit, SearchQuery, SearchResponse } from '../../shared/api/search-types.js';
import { NO_PUBLISHER_ID, type DocumentVersion } from '../../shared/documents/document-vault.js';
import { documentHash, documentMetadata } from '../../shared/documents/document-hash.js';
import { parseDocumentMetadata, parseVersionRow } from '../../shared/documents/document-metadata.js';
import { DOCUMENT_STATUSES } from '../../shared/documents/document-status.js';
import { requireSqlRow, sqlNumber, sqlOneOf, sqlString } from '../../shared/lib/sqlite-rows.js';
import { FRAGMENT_PREFIX, fragmentGroupExpression, fragmentTokens, planFragmentQuery } from './fragment-query.js';
import {
  queryTerms,
  typoCandidateTerms,
  wordMatch,
  wordTokens,
  type IndexedTerms,
  type MarkedTerm,
  type QueryTerm,
} from './latin-query.js';
import type { SearchLexicon } from './search-lexicon.js';
import { SEARCH_INDEX_VERSION } from './search-projection.js';
import { searchSnippet } from './search-snippet.js';

const MAX_TOTAL_HITS = 10_000;
const FIELD_WEIGHTS = '3.0, 2.0, 1.0';

const RECREATE_SCHEMA = `
  drop table if exists docs;
  drop table if exists grams;
  drop table if exists words;
  drop table if exists latin_terms;
  create table docs (
    rowid integer primary key, id text unique not null, ord integer not null,
    sourceType text not null, publisherId text, publishedAtEpoch integer, status text not null,
    metadata text not null, body text not null, searchBody text not null, terms text not null, hash text not null);
  create index docs_ord on docs(ord);
  create virtual table grams using fts5(
    t, p, b, content='', contentless_delete=1, detail=full, tokenize='ascii', prefix='${FRAGMENT_PREFIX}');
  create virtual table words using fts5(
    t, p, b, content='', contentless_delete=1, detail=full, tokenize='unicode61 remove_diacritics 0', prefix='2 3 4');
  create table latin_terms (term text primary key, docs integer not null) without rowid;
  delete from built_with;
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
      prepareSchema(db, lexicon);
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
    return sqlNumber(requireSqlRow(this.statements.count.get(), 'docs count'), 'n');
  }

  versions(): DocumentVersion[] {
    return this.statements.versions.all().map(parseVersionRow);
  }

  clear(): void {
    this.transaction(() => {
      this.db.exec(`delete from docs; delete from latin_terms;
        insert into grams(grams) values ('delete-all'); insert into words(words) values ('delete-all');`);
    });
  }

  insert(documents: SavedDocument[]): void {
    this.transaction(() => {
      let nextOrder = sqlNumber(requireSqlRow(this.statements.nextOrder.get(), 'docs nextOrder'), 'n');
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
    if (!plan.rawNormalized) {
      const rows = this.db.prepare(`select d.id, d.status from docs d where ${filters.sql} order by d.ord`)
        .all(...filters.params)
        .map(parseMatchedRow);
      return { rows, fragments: [], marked: [] };
    }
    if (!plan.hasHan) {
      const { rows, marked } = this.rankedWords(queryTerms(plan.rawNormalized, this.lexicon, false), filters);
      return { rows, fragments: [], marked };
    }
    const eligibleRows = this.db.prepare(`select d.id, d.status from grams join docs d on d.rowid = grams.rowid
      where grams match ? and ${filters.sql} order by d.ord`)
      .all(plan.fragmentGroups.map(fragmentGroupExpression).join(' AND '), ...filters.params)
      .map(parseMatchedRow);
    const eligible = new Map(eligibleRows.map((row) => [row.id, row]));
    const primary = this.rankedWords(queryTerms(plan.rawNormalized, this.lexicon, true), filters).rows
      .filter(({ id }) => eligible.has(id));
    const primaryIds = new Set(primary.map(({ id }) => id));
    const latin = plan.latinQuery ? this.rankedWords(queryTerms(plan.latinQuery, this.lexicon, false), filters) : null;
    const fallback = (latin ? latin.rows : eligibleRows).filter(({ id }) => eligible.has(id) && !primaryIds.has(id));
    const rows: MatchedRow[] = [];
    for (const candidate of [...primary, ...fallback]) {
      const matchedRow = eligible.get(candidate.id);
      if (matchedRow) rows.push(matchedRow);
    }
    return {
      rows,
      fragments: [...new Set(plan.fragmentGroups.flat())],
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
      for (const row of statement.all(expression, ...filters.params).map(parseMatchedRow)) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    }
    return { rows, marked };
  }

  private indexedTerms(): IndexedTerms {
    return {
      startingWith: (prefix) => this.statements.termsInRange.all(prefix, `${prefix}\x7f`).map(parseTermRow),
      exact: (term) => {
        const row = this.statements.termExact.get(term);
        return row ? parseTermRow(row) : undefined;
      },
      isWord: (word) => this.statements.vocabDocs.get(word) !== undefined,
    };
  }

  private hit(id: string, matches: { fragments: string[]; terms: MarkedTerm[] }): SearchHit {
    const row = parseHitRow(requireSqlRow(this.statements.hitOf.get(id), `docs hit "${id}"`));
    return {
      ...parseDocumentMetadata(row.metadata),
      snippet: searchSnippet(row.body, row.searchBody, matches, this.lexicon.normalizer),
    };
  }

  private insertRow(document: SavedDocument, order: number): void {
    const fields: [string, string, string] = [
      this.lexicon.normalizer.normalize(document.title),
      this.lexicon.normalizer.normalize(document.publisher?.name ?? ''),
      this.lexicon.normalizer.normalize(document.bodyMarkdown),
    ];
    const words: [string, string, string] = [
      wordTokens(fields[0], this.lexicon).join(' '),
      wordTokens(fields[1], this.lexicon).join(' '),
      wordTokens(fields[2], this.lexicon).join(' '),
    ];
    const terms = [...typoCandidateTerms(words)];
    const inserted = requireSqlRow(
      this.statements.insertDoc.get(
        document.id, order, document.sourceType, document.publisher?.id ?? null,
        document.publishedAt ? Date.parse(document.publishedAt) : null, document.status,
        JSON.stringify(documentMetadata(document)), document.bodyMarkdown, fields[2], terms.join(' '), documentHash(document),
      ),
      `insert doc "${document.id}"`,
    );
    const rowid = sqlNumber(inserted, 'rowid');
    this.statements.insertGrams.run(rowid, fragmentTokens(fields[0]), fragmentTokens(fields[1]), fragmentTokens(fields[2]));
    this.statements.insertWords.run(rowid, words[0], words[1], words[2]);
    for (const term of terms) this.statements.addTerm.run(term);
  }

  private removeRow(id: string): number | null {
    const raw = this.statements.rowOf.get(id);
    if (!raw) return null;
    const row = parseStoredRow(raw);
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
    this.db.exec('begin immediate');
    try {
      work();
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }
}

function buildFingerprint(lexicon: SearchLexicon): string {
  return createHash('sha256')
    .update(JSON.stringify([SEARCH_INDEX_VERSION, lexicon.normalizer.id, lexicon.fingerprint]))
    .digest('hex');
}

function prepareSchema(db: DatabaseSync, lexicon: SearchLexicon): void {
  const built = buildFingerprint(lexicon);
  db.exec('pragma journal_mode = wal; pragma synchronous = normal; create table if not exists built_with (id text)');
  const row = db.prepare('select id from built_with').get();
  const existing = row && typeof row.id === 'string' ? row.id : null;
  if (existing !== built) {
    db.exec('begin immediate');
    try {
      db.exec(RECREATE_SCHEMA);
      db.prepare('insert into built_with (id) values (?)').run(built);
      db.exec('commit');
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  }
  db.exec('create virtual table if not exists temp.words_vocab using fts5vocab(main, words, row)');
}

function prepareStatements(db: DatabaseSync) {
  return {
    count: db.prepare('select count(*) as n from docs'),
    nextOrder: db.prepare('select coalesce(max(ord) + 1, 0) as n from docs'),
    rowOf: db.prepare('select rowid, ord, terms from docs where id = ?'),
    versions: db.prepare('select id, hash from docs'),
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

function parseMatchedRow(row: Record<string, unknown>): MatchedRow {
  return {
    id: sqlString(row, 'id'),
    status: sqlOneOf(row, 'status', DOCUMENT_STATUSES),
  };
}

function parseTermRow(row: Record<string, unknown>): { term: string; docs: number } {
  return {
    term: sqlString(row, 'term'),
    docs: sqlNumber(row, 'docs'),
  };
}

function parseHitRow(row: Record<string, unknown>): { metadata: string; body: string; searchBody: string } {
  return {
    metadata: sqlString(row, 'metadata'),
    body: sqlString(row, 'body'),
    searchBody: sqlString(row, 'searchBody'),
  };
}

function parseStoredRow(row: Record<string, unknown>): { rowid: number; ord: number; terms: string } {
  return {
    rowid: sqlNumber(row, 'rowid'),
    ord: sqlNumber(row, 'ord'),
    terms: sqlString(row, 'terms'),
  };
}
