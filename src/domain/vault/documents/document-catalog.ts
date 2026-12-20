import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { DocumentListPage, DocumentVersion, PublisherDocuments } from '../../../shared/documents/document-vault.js';
import { NO_PUBLISHER_ID } from '../../../shared/documents/document-vault.js';
import type { DocumentFilter, DocumentMetadata, DocumentStatus, DocumentStatusCounts, SavedDocument } from '../../../shared/documents/document-types.js';
import { documentHash, documentMetadata } from '../../../shared/documents/document-hash.js';
import { parseDocumentMetadata } from '../../../shared/documents/document-metadata.js';
import { DOCUMENT_STATUSES } from '../../../shared/documents/document-status.js';
import { sqlNullableString, sqlNumber, sqlOneOf, sqlString } from '../../../shared/lib/sqlite-rows.js';

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface CatalogEntry {
  document: SavedDocument;
  tags: string[];
  stamp: FileStamp;
}

export interface CatalogChange {
  put?: CatalogEntry[];
  remove?: string[];
  unreadable?: Array<{ path: string; stamp: FileStamp }>;
  readable?: string[];
}

const SCHEMA = `
  pragma journal_mode = wal;
  pragma synchronous = normal;
  create table if not exists documents (
    id text primary key, mtimeMs real not null, size integer not null, hash text not null,
    sourceType text not null, hasPublisher integer not null, publisherId text, publisherName text,
    title text not null, publishedAt text, collectedAt text not null, status text not null, tags text not null,
    metadata text not null);
  create index if not exists documents_order on documents(collectedAt desc, id);
  create index if not exists documents_type on documents(sourceType, collectedAt desc, id);
  create index if not exists documents_publisher on documents(sourceType, publisherId, collectedAt desc, id);
  create index if not exists documents_publisher_names on documents(sourceType, hasPublisher, publisherId, collectedAt desc, id, publisherName);
  create index if not exists documents_status on documents(status, collectedAt desc, id);
  create index if not exists documents_type_status_order on documents(sourceType, status, collectedAt desc, id);
  create index if not exists documents_publisher_status_order on documents(sourceType, publisherId, status, collectedAt desc, id);
  create table if not exists unreadable (path text primary key, mtimeMs real not null, size integer not null);
`;

const LIST_ORDER = 'order by collectedAt desc, id';

export class DocumentCatalog {
  private readonly statements: ReturnType<typeof prepareStatements>;

  private constructor(private readonly db: DatabaseSync) {
    this.statements = prepareStatements(db);
  }

  static open(file: string): DocumentCatalog {
    const db = new DatabaseSync(file);
    try {
      db.exec(SCHEMA);
      return new DocumentCatalog(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  stamps(): Map<string, FileStamp> {
    return stampMap(this.statements.stamps.all().map(parseStampRow));
  }

  unreadable(): Map<string, FileStamp> {
    return stampMap(this.statements.unreadable.all().map(parseStampRow));
  }

  apply(change: CatalogChange): void {
    this.db.exec('begin');
    try {
      for (const id of change.remove ?? []) this.statements.removeDocument.run(id);
      for (const entry of change.put ?? []) this.statements.putDocument.run(...documentRow(entry));
      for (const path of change.readable ?? []) this.statements.removeUnreadable.run(path);
      for (const { path, stamp } of change.unreadable ?? []) this.statements.putUnreadable.run(path, stamp.mtimeMs, stamp.size);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  page(filter: DocumentFilter, range: { offset: number; limit: number }): DocumentListPage {
    const where = filterClause(filter);
    const statusCounts: DocumentStatusCounts = { draft: 0, published: 0 };
    const counted = this.db.prepare(`select status, count(*) as n from documents where ${where.sql} group by status`).all(...where.params);
    for (const raw of counted) {
      const { status, n } = parseStatusCountRow(raw);
      statusCounts[status] = n;
    }
    const selected = filter.status === undefined ? where : { sql: `${where.sql} and status = ?`, params: [...where.params, filter.status] };
    const documents = this.db.prepare(`select metadata from documents where ${selected.sql} ${LIST_ORDER} limit ? offset ?`)
      .all(...selected.params, range.limit, range.offset)
      .map(parseMetadataRow);
    return {
      documents,
      total: filter.status === undefined ? statusCounts.draft + statusCounts.published : statusCounts[filter.status],
      statusCounts,
    };
  }

  publishers(): PublisherDocuments[] {
    return this.statements.publishers.all().map(parsePublisherRow);
  }

  publisherDocuments(sourceType: string, publisherId: string): DocumentMetadata[] {
    return this.statements.publisherDocuments.all(sourceType, publisherId).map(parseMetadataRow);
  }

  versions(): DocumentVersion[] {
    return this.statements.versions.all().map(parseVersionRow);
  }
}

function prepareStatements(db: DatabaseSync) {
  return {
    stamps: db.prepare('select id as key, mtimeMs, size from documents'),
    unreadable: db.prepare('select path as key, mtimeMs, size from unreadable'),
    removeDocument: db.prepare('delete from documents where id = ?'),
    putDocument: db.prepare(`insert or replace into documents(
      id, mtimeMs, size, hash, sourceType, hasPublisher, publisherId, publisherName, title, publishedAt, collectedAt, status, tags, metadata)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    putUnreadable: db.prepare('insert or replace into unreadable(path, mtimeMs, size) values (?, ?, ?)'),
    removeUnreadable: db.prepare('delete from unreadable where path = ?'),
    // External: with one max() aggregate, SQLite takes the bare columns of each group from the row holding the maximum:
    // https://www.sqlite.org/lang_select.html#bareagg
    publishers: db.prepare(`select sourceType, hasPublisher, publisherId, publisherName, count(*) as count, max(collectedAt) as latestCollectedAt
      from documents group by sourceType, hasPublisher, publisherId order by latestCollectedAt desc, sourceType, publisherId`),
    publisherDocuments: db.prepare(`select metadata from documents where sourceType = ? and publisherId = ? ${LIST_ORDER}`),
    versions: db.prepare(`select id, hash from documents ${LIST_ORDER}`),
  };
}

function documentRow({ document, tags, stamp }: CatalogEntry): SQLInputValue[] {
  return [
    document.id, stamp.mtimeMs, stamp.size, documentHash(document),
    document.sourceType, document.publisher ? 1 : 0, document.publisher?.id ?? null, document.publisher?.name ?? null,
    document.title, document.publishedAt, document.collectedAt, document.status, JSON.stringify(tags),
    JSON.stringify(documentMetadata(document)),
  ];
}

function filterClause(filter: DocumentFilter): { sql: string; params: SQLInputValue[] } {
  const where = ['1 = 1'];
  const params: SQLInputValue[] = [];
  if (filter.sourceType) {
    where.push('sourceType = ?');
    params.push(filter.sourceType);
  }
  if (filter.publisherId === NO_PUBLISHER_ID) {
    where.push('publisherId is null');
  } else if (filter.publisherId !== undefined) {
    where.push('publisherId = ?');
    params.push(filter.publisherId);
  }
  return { sql: where.join(' and '), params };
}

function stampMap(rows: Array<{ key: string } & FileStamp>): Map<string, FileStamp> {
  return new Map(rows.map(({ key, mtimeMs, size }) => [key, { mtimeMs, size }]));
}

function parseStampRow(row: Record<string, unknown>): { key: string } & FileStamp {
  return {
    key: sqlString(row, 'key'),
    mtimeMs: sqlNumber(row, 'mtimeMs'),
    size: sqlNumber(row, 'size'),
  };
}

function parseStatusCountRow(row: Record<string, unknown>): { status: DocumentStatus; n: number } {
  return {
    status: sqlOneOf(row, 'status', DOCUMENT_STATUSES),
    n: sqlNumber(row, 'n'),
  };
}

function parseMetadataRow(row: Record<string, unknown>): DocumentMetadata {
  return parseDocumentMetadata(sqlString(row, 'metadata'));
}

function parsePublisherRow(row: Record<string, unknown>): PublisherDocuments {
  const hasPublisher = sqlNumber(row, 'hasPublisher');
  const publisherId = sqlNullableString(row, 'publisherId');
  const publisherName = sqlNullableString(row, 'publisherName');
  return {
    sourceType: sqlString(row, 'sourceType'),
    publisher: hasPublisher ? { id: publisherId, name: publisherName ?? '' } : null,
    count: sqlNumber(row, 'count'),
    latestCollectedAt: sqlString(row, 'latestCollectedAt'),
  };
}

function parseVersionRow(row: Record<string, unknown>): DocumentVersion {
  return {
    id: sqlString(row, 'id'),
    hash: sqlString(row, 'hash'),
  };
}
