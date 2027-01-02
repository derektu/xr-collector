// Broken, document, search, note, edit, status or trash HTTP routes mis-validate inputs, mis-map
// error codes, break search rebuild order or body limits, or block /api/health during a Vault scan.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { DocumentCatalog } from '../../../../src/domain/vault/documents/document-catalog.js';
import type { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { MarkdownVault } from '../../../../src/domain/vault/documents/markdown-vault.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { SearchResponse, SearchStatus, TranscriptSearch } from '../../../../src/shared/api/search-types.js';
import type {
  DocumentMetadata,
  DocumentPage,
  SavedDocument,
  TrashedDocument,
  TrashedDocumentMetadata,
} from '../../../../src/shared/documents/document-types.js';
import type { TrashRetentionDays } from '../../../../src/shared/documents/trash-retention.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import type { DocumentServiceView, DocumentTrashView } from '../../../../src/transport/server/routes/documents.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { testDocumentService } from '../../../support/document-vault-stubs.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { subscriptionCollection, subscriptionRegistry } from '../../../support/subscription-collection.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SAMPLE_DOC: SavedDocument = {
  id: 'youtube:dQw4w9WgXcQ',
  type: 'Transcript',
  sourceType: 'youtube',
  sourceId: 'dQw4w9WgXcQ',
  sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: '範例影片',
  publisher: { id: 'UC-a', name: '測試頻道' },
  publishedAt: '2026-09-30T00:00:00.000Z',
  collectedAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revision: 'a'.repeat(64),
  status: 'published',
  contentExtent: 'full',
  details: { languageCode: 'zh-Hant', languageName: null, subtitleKind: 'manual' },
  bodyMarkdown: '正文內容。',
};

const SAMPLE_SUMMARY: DocumentMetadata & { excerpt: string } = {
  id: SAMPLE_DOC.id,
  type: SAMPLE_DOC.type,
  sourceType: SAMPLE_DOC.sourceType,
  sourceId: SAMPLE_DOC.sourceId,
  sourceUrl: SAMPLE_DOC.sourceUrl,
  title: SAMPLE_DOC.title,
  publisher: SAMPLE_DOC.publisher,
  publishedAt: SAMPLE_DOC.publishedAt,
  collectedAt: SAMPLE_DOC.collectedAt,
  status: SAMPLE_DOC.status,
  contentExtent: null,
  details: SAMPLE_DOC.details,
  excerpt: '正文內容。',
};

function stubDocuments(overrides: Partial<DocumentServiceView> = {}, trashOverrides: Partial<DocumentTrashView> = {}): DocumentService {
  return serviceStub<DocumentServiceView>({
    trash: serviceStub<DocumentTrashView>(trashOverrides),
    ...overrides,
  }) as DocumentService;
}

describe('document read, list and source routes', () => {
  it('forwards list filters and pagination, validates query params, and maps read errors to 404', async () => {
    const listDocuments = vi.fn(async (): Promise<DocumentPage> => ({
      documents: [SAMPLE_SUMMARY],
      total: 1,
      statusCounts: { draft: 0, published: 1 },
      offset: 20,
      limit: 20,
      nextOffset: null,
    }));
    const read = vi.fn(async (id: string) => {
      if (id === SAMPLE_DOC.id) return SAMPLE_DOC;
      if (id === 'youtube:trashed0001') throw new CollectorError('document_deleted', '這份文件已刪除。');
      throw new CollectorError('document_not_found', '找不到這份文件。');
    });
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: stubDocuments({ listDocuments, read }) } });
    cleanups.push(() => app.close());

    const page = await app.inject('/api/documents?sourceType=youtube&publisherId=UC-a&status=published&offset=20&limit=20');
    expect(page.statusCode).toBe(200);
    expect(page.json()).toEqual({
      documents: [SAMPLE_SUMMARY],
      total: 1,
      statusCounts: { draft: 0, published: 1 },
      offset: 20,
      limit: 20,
      nextOffset: null,
    });
    expect(listDocuments).toHaveBeenCalledWith(
      { sourceType: 'youtube', publisherId: 'UC-a', status: 'published' },
      { offset: 20, limit: 20 },
    );

    const fetched = await app.inject(`/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`);
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toEqual({ document: SAMPLE_DOC });

    const deleted = await app.inject('/api/documents/youtube%3Atrashed0001');
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);
    const missing = await app.inject('/api/documents/youtube%3Amissing0001');
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);

    const tooLongPublisher = 'p'.repeat(201);
    for (const query of [
      'channel=%E5%90%8C%E5%90%8D%E9%A0%BB%E9%81%93',
      'publisherId=UC-a',
      'sourceType=unknown',
      'sourceType=youtube&publisherId=',
      `sourceType=youtube&publisherId=${tooLongPublisher}`,
      'status=trash',
      'status=',
      'status=draft&status=published',
      'sourceType=youtube&sourceType=rss',
      'offset=-1',
      'limit=0',
      'limit=101',
      'limit=abc',
    ]) {
      const rejected = await app.inject(`/api/documents?${query}`);
      expect([rejected.statusCode, rejected.json().error.code], query).toEqual([400, 'invalid_request']);
    }
    expect(listDocuments).toHaveBeenCalledTimes(1);
  });

  it('assembles GET /api/documents/sources from publishers, subscriptions and removals', async () => {
    const channel = (id: string, title: string): SubscriptionRecord => ({
      id, title, url: `https://www.youtube.com/channel/${id}/videos`, enabled: true,
      addedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
      settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
      nextCheckAt: null, lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null,
    });
    const documents = stubDocuments({
      publishers: async () => [
        { sourceType: 'youtube', publisher: { id: 'UC-a', name: '舊名' }, count: 2, latestCollectedAt: '2026-10-02T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: 'UC-gone', name: '已移除頻道' }, count: 1, latestCollectedAt: '2026-10-03T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: 'UC-single', name: '單支頻道' }, count: 1, latestCollectedAt: '2026-10-04T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: null, name: '未記錄 ID' }, count: 1, latestCollectedAt: '2026-10-05T00:00:00.000Z' },
      ],
    });
    const youtube = subscriptionCollection('youtube', {
      list: async () => [channel('UC-a', '最新頻道名')],
      listRemovals: async () => [{ id: 'UC-gone', title: '已移除頻道', url: 'https://www.youtube.com/channel/UC-gone/videos', removedAt: '2026-10-04T00:00:00.000Z' }],
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { documents, subscriptions: subscriptionRegistry([youtube]) },
    });
    cleanups.push(() => app.close());

    const response = await app.inject('/api/documents/sources');
    expect(response.statusCode).toBe(200);
    expect(response.json().sources).toEqual({
      total: 5,
      groups: [{
        sourceType: 'youtube',
        label: 'YouTube',
        count: 5,
        publishers: [
          ...[
            { id: 'UC-a', name: '最新頻道名', count: 2, subscribed: true, removed: false },
            { id: 'UC-gone', name: '已移除頻道', count: 1, subscribed: false, removed: true },
            { id: 'UC-single', name: '單支頻道', count: 1, subscribed: false, removed: false },
          ].sort((left, right) => left.name.localeCompare(right.name, 'zh-Hant') || left.id.localeCompare(right.id)),
          { id: null, name: '未知頻道', count: 1, subscribed: null, removed: false },
        ],
      }],
    });
  });
});

describe('search HTTP routes', () => {
  it('validates /api/search query filters, whitespace normalization and page bounds, and maps 503', async () => {
    const searchRequests: unknown[] = [];
    let unavailable = false;
    const hit = {
      ...SAMPLE_SUMMARY,
      snippet: '…符合<mark>條件</mark>的字幕內容…',
    };
    const search: TranscriptSearch = {
      status: () => ({ state: 'ready', indexedDocuments: 2, lastRebuiltAt: null }),
      index: async () => undefined,
      remove: async () => undefined,
      rebuild: async () => undefined,
      search: async (request): Promise<SearchResponse> => {
        if (unavailable) throw new CollectorError('search_unavailable', '搜尋服務暫時無法使用。');
        searchRequests.push(request);
        return {
          hits: [hit],
          total: 21,
          statusCounts: { draft: 1, published: 20 },
          offset: request.offset ?? 0,
          limit: request.limit ?? 50,
        };
      },
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { search } });
    cleanups.push(() => app.close());

    const response = await app.inject(
      '/api/search?q=%E6%A2%9D%E4%BB%B6&sourceType=youtube&publisherId=UC-a&status=published&publishedFrom=2026-09-01&publishedTo=2026-09-30&offset=20&limit=20',
    );
    expect(response.statusCode).toBe(200);
    expect(searchRequests).toEqual([{
      query: '條件',
      sourceType: 'youtube',
      publisherId: 'UC-a',
      status: 'published',
      publishedFrom: '2026-09-01',
      publishedTo: '2026-09-30',
      offset: 20,
      limit: 20,
    }]);

    const whitespace = await app.inject(`/api/search?q=${encodeURIComponent('\u0085\u00a0　')}`);
    expect(whitespace.statusCode).toBe(200);
    expect(searchRequests.at(-1)).toMatchObject({ query: '', offset: 0, limit: 50 });

    for (const query of [
      `q=${'a'.repeat(501)}`,
      'q=x&channel=%E6%B8%AC%E8%A9%A6%E9%A0%BB%E9%81%93',
      'q=x&publisherId=UC-a',
      'q=x&sourceType=unknown',
      'q=x&status=all',
      'q=x&offset=5&limit=20',
      'q=x&sourceType=youtube&sourceType=youtube',
      'q=test&publishedFrom=not-a-date',
      'publishedFrom=2026-02-30',
      'publishedFrom=2026-10-10&publishedTo=2026-10-01',
      'limit=101',
      'offset=-1',
      'q=first&q=second',
    ]) {
      const rejected = await app.inject(`/api/search?${query}`);
      expect([rejected.statusCode, rejected.json().error.code], query).toEqual([400, 'invalid_request']);
    }
    expect(searchRequests).toHaveLength(2);

    unavailable = true;
    const down = await app.inject('/api/search?q=test');
    expect([down.statusCode, down.json().error.code]).toEqual([503, 'search_unavailable']);
  });

  it('merges vaultDocuments into /api/search/status and rescans before rebuilding on POST /api/search/rebuild', async () => {
    const order: string[] = [];
    let currentStatus: SearchStatus = { state: 'ready', indexedDocuments: 2, lastRebuiltAt: '2026-10-15T01:00:00.000Z' };
    let countValue = 2;
    const documents = stubDocuments({
      count: vi.fn(async () => {
        order.push('count');
        return countValue;
      }),
      rescan: vi.fn(async () => {
        order.push('rescan');
        countValue = 3;
      }),
    });
    const search: TranscriptSearch = {
      status: () => currentStatus,
      index: async () => undefined,
      remove: async () => undefined,
      search: async () => { throw new Error('unused'); },
      rebuild: vi.fn(async () => {
        order.push('rebuild');
        currentStatus = { state: 'ready', indexedDocuments: 3, lastRebuiltAt: '2026-10-15T02:00:00.000Z' };
      }),
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, search } });
    cleanups.push(() => app.close());

    const status = await app.inject('/api/search/status');
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({
      status: { state: 'ready', indexedDocuments: 2, lastRebuiltAt: '2026-10-15T01:00:00.000Z', vaultDocuments: 2 },
    });

    order.length = 0;
    const rebuilt = await app.inject({ method: 'POST', url: '/api/search/rebuild' });
    expect(rebuilt.statusCode).toBe(200);
    expect(rebuilt.json()).toEqual({
      status: { state: 'ready', indexedDocuments: 3, lastRebuiltAt: '2026-10-15T02:00:00.000Z', vaultDocuments: 3 },
    });
    expect(order).toEqual(['rescan', 'rebuild', 'count']);
  });
});

describe('document edit, note and status HTTP routes', () => {
  it('validates PATCH /api/documents/:id, accepts bodies above 32KB, trims title, and maps 404/409', async () => {
    const updateContent = vi.fn(async (id: string, edit: { title?: string; bodyMarkdown?: string; status?: 'draft' | 'published'; revision: string }) => {
      if (id === 'youtube:trashed') throw new CollectorError('document_deleted', '已刪除。');
      if (id === 'youtube:missing') throw new CollectorError('document_not_found', '找不到。');
      if (edit.revision === 'stale') throw new CollectorError('document_changed', '已在別處修改。');
      return {
        ...SAMPLE_DOC,
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.bodyMarkdown !== undefined ? { bodyMarkdown: edit.bodyMarkdown } : {}),
        ...(edit.status !== undefined ? { status: edit.status } : {}),
        revision: 'b'.repeat(64),
      };
    });
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: stubDocuments({ updateContent }) } });
    cleanups.push(() => app.close());

    const longBody = '長段落。'.repeat(20_000);
    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`,
      payload: { title: '  新標題  ', bodyMarkdown: longBody, status: 'draft', revision: SAMPLE_DOC.revision },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().document).toMatchObject({ title: '新標題', status: 'draft', revision: 'b'.repeat(64) });
    expect(updateContent).toHaveBeenCalledWith(SAMPLE_DOC.id, {
      title: '新標題',
      bodyMarkdown: longBody,
      status: 'draft',
      revision: SAMPLE_DOC.revision,
    });

    const bodyOnly = await app.inject({
      method: 'PATCH',
      url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`,
      payload: { bodyMarkdown: '只修改內文。', revision: SAMPLE_DOC.revision },
    });
    expect(bodyOnly.statusCode).toBe(200);
    expect(updateContent).toHaveBeenLastCalledWith(SAMPLE_DOC.id, {
      bodyMarkdown: '只修改內文。',
      revision: SAMPLE_DOC.revision,
    });
    expect('title' in (updateContent.mock.calls.at(-1)![1] as object)).toBe(false);

    const statusOnly = await app.inject({
      method: 'PATCH',
      url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`,
      payload: { status: 'draft', revision: SAMPLE_DOC.revision },
    });
    expect(statusOnly.statusCode).toBe(200);
    expect(updateContent).toHaveBeenLastCalledWith(SAMPLE_DOC.id, {
      status: 'draft',
      revision: SAMPLE_DOC.revision,
    });
    expect('title' in (updateContent.mock.calls.at(-1)![1] as object)).toBe(false);
    expect('bodyMarkdown' in (updateContent.mock.calls.at(-1)![1] as object)).toBe(false);

    const deleted = await app.inject({ method: 'PATCH', url: '/api/documents/youtube%3Atrashed', payload: { title: '改', revision: SAMPLE_DOC.revision } });
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);
    const missing = await app.inject({ method: 'PATCH', url: '/api/documents/youtube%3Amissing', payload: { title: '改', revision: SAMPLE_DOC.revision } });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);
    const conflict = await app.inject({ method: 'PATCH', url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`, payload: { title: '改', revision: 'stale' } });
    expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, 'document_changed']);

    const callsBeforeInvalid = updateContent.mock.calls.length;
    for (const payload of [
      { title: '改' },
      { title: '改', revision: '' },
      { title: '改', revision: '   ' },
      { title: '改', revision: 123 },
      { title: '改', updatedAt: '2026-11-01T00:00:00.000Z' },
      { revision: SAMPLE_DOC.revision },
      { title: ' ', revision: SAMPLE_DOC.revision },
      { title: '兩\n行', revision: SAMPLE_DOC.revision },
      { title: 1, revision: SAMPLE_DOC.revision },
      { bodyMarkdown: null, revision: SAMPLE_DOC.revision },
      { status: 'final', revision: SAMPLE_DOC.revision },
    ]) {
      const rejected = await app.inject({ method: 'PATCH', url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}`, payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(updateContent).toHaveBeenCalledTimes(callsBeforeInvalid);
  });

  it('creates notes on POST /api/documents with 201, trimmed title, default draft or explicit published, and 400 validation', async () => {
    const createNote = vi.fn(async (note: { title: string; bodyMarkdown: string; status: 'draft' | 'published' }): Promise<SavedDocument> => ({
      ...SAMPLE_DOC,
      id: 'note:1234567890abcdef',
      type: 'Note',
      sourceType: 'note',
      sourceId: '1234567890abcdef',
      sourceUrl: null,
      publisher: null,
      details: null,
      title: note.title,
      bodyMarkdown: note.bodyMarkdown,
      status: note.status,
    }));
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: stubDocuments({ createNote }) } });
    cleanups.push(() => app.close());

    const draft = await app.inject({ method: 'POST', url: '/api/documents', payload: { title: '  會議筆記  ', bodyMarkdown: '討論內容。' } });
    expect(draft.statusCode).toBe(201);
    expect(draft.json().document).toMatchObject({ type: 'Note', title: '會議筆記', status: 'draft', bodyMarkdown: '討論內容。' });
    expect(createNote).toHaveBeenCalledWith({ title: '會議筆記', bodyMarkdown: '討論內容。', status: 'draft' });

    const published = await app.inject({ method: 'POST', url: '/api/documents', payload: { title: '正式筆記', bodyMarkdown: '', status: 'published' } });
    expect(published.statusCode).toBe(201);
    expect(published.json().document).toMatchObject({ title: '正式筆記', status: 'published', bodyMarkdown: '' });
    expect(createNote).toHaveBeenCalledWith({ title: '正式筆記', bodyMarkdown: '', status: 'published' });

    for (const payload of [
      { title: ' ', bodyMarkdown: '' },
      { title: '兩\n行', bodyMarkdown: '' },
      { bodyMarkdown: '' },
      { title: '標題' },
      { title: '標題', bodyMarkdown: 42 },
      { title: '標題', bodyMarkdown: '', status: 'final' },
    ]) {
      const rejected = await app.inject({ method: 'POST', url: '/api/documents', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(createNote).toHaveBeenCalledTimes(2);
  });

  it('validates PUT /api/documents/:id/status and maps 404/409 errors', async () => {
    const setStatus = vi.fn(async (id: string, status: 'draft' | 'published', revision: string) => {
      if (id === 'youtube:trashed') throw new CollectorError('document_deleted', '已刪除。');
      if (id === 'youtube:missing') throw new CollectorError('document_not_found', '找不到。');
      if (revision === 'stale') throw new CollectorError('document_changed', '已在別處修改。');
      return { ...SAMPLE_DOC, status, revision: 'c'.repeat(64) };
    });
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: stubDocuments({ setStatus }) } });
    cleanups.push(() => app.close());

    const changed = await app.inject({
      method: 'PUT',
      url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}/status`,
      payload: { status: 'draft', revision: SAMPLE_DOC.revision },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().document).toMatchObject({ status: 'draft', revision: 'c'.repeat(64) });
    expect(setStatus).toHaveBeenCalledWith(SAMPLE_DOC.id, 'draft', SAMPLE_DOC.revision);

    const missing = await app.inject({ method: 'PUT', url: '/api/documents/youtube%3Amissing/status', payload: { status: 'draft', revision: SAMPLE_DOC.revision } });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);
    const deleted = await app.inject({ method: 'PUT', url: '/api/documents/youtube%3Atrashed/status', payload: { status: 'draft', revision: SAMPLE_DOC.revision } });
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);
    const conflict = await app.inject({ method: 'PUT', url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}/status`, payload: { status: 'draft', revision: 'stale' } });
    expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, 'document_changed']);

    const callsBeforeInvalid = setStatus.mock.calls.length;
    for (const payload of [
      { status: 'trash', revision: SAMPLE_DOC.revision },
      { status: 'Draft', revision: SAMPLE_DOC.revision },
      { revision: SAMPLE_DOC.revision },
      { status: null, revision: SAMPLE_DOC.revision },
      { status: 'draft' },
      { status: 'draft', revision: '' },
      { status: 'draft', revision: '   ' },
      { status: 'draft', revision: 42 },
      {},
    ]) {
      const rejected = await app.inject({ method: 'PUT', url: `/api/documents/${encodeURIComponent(SAMPLE_DOC.id)}/status`, payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(setStatus).toHaveBeenCalledTimes(callsBeforeInvalid);
  });
});

describe('delete and trash HTTP routes', () => {
  it('wires delete and all seven trash routes and validates PUT /api/trash-retention', async () => {
    const trashedMeta: TrashedDocumentMetadata = { ...SAMPLE_SUMMARY, deletedAt: '2026-10-02T00:00:00.000Z' };
    const trashedDoc: TrashedDocument = { ...SAMPLE_DOC, deletedAt: '2026-10-02T00:00:00.000Z' };
    let retention: TrashRetentionDays = 30;
    const setRetentionDays = vi.fn(async (days: TrashRetentionDays) => { retention = days; });
    const documents = stubDocuments(
      {
        delete: vi.fn(async (id: string) => ({
          deleted: { id, sourceType: 'youtube', sourceId: 'dQw4w9WgXcQ', title: SAMPLE_DOC.title, deletedAt: '2026-10-02T00:00:00.000Z' },
          indexed: true as const,
        })),
      },
      {
        list: vi.fn(async () => [trashedMeta]),
        read: vi.fn(async (id: string) => {
          if (id === SAMPLE_DOC.id) return trashedDoc;
          throw new CollectorError('document_not_found', '垃圾桶裡沒有這份文件。');
        }),
        restore: vi.fn(async (id: string) => {
          if (id === SAMPLE_DOC.id) return SAMPLE_DOC;
          throw new CollectorError('document_not_found', '垃圾桶裡沒有這份文件。');
        }),
        purge: vi.fn(async (id: string) => ({
          purged: { id, sourceType: 'youtube', sourceId: 'dQw4w9WgXcQ', title: SAMPLE_DOC.title, purgedAt: '2026-10-03T00:00:00.000Z' },
        })),
        empty: vi.fn(async () => ({ purged: 2 })),
        retentionDays: vi.fn(async () => retention),
        setRetentionDays,
      },
    );
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents } });
    cleanups.push(() => app.close());
    const encoded = encodeURIComponent(SAMPLE_DOC.id);

    expect((await app.inject({ method: 'DELETE', url: `/api/documents/${encoded}` })).json()).toMatchObject({
      deleted: { id: SAMPLE_DOC.id },
      indexed: true,
    });
    expect((await app.inject('/api/trash')).json()).toEqual({ documents: [trashedMeta] });
    expect((await app.inject(`/api/trash/${encoded}`)).json()).toEqual({ document: trashedDoc });
    expect((await app.inject('/api/trash/youtube%3Amissing')).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/trash/${encoded}/restore` })).json()).toEqual({ document: SAMPLE_DOC });
    expect((await app.inject({ method: 'POST', url: '/api/trash/youtube%3Amissing/restore' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/trash/${encoded}` })).json()).toMatchObject({
      purged: { id: SAMPLE_DOC.id, purgedAt: '2026-10-03T00:00:00.000Z' },
    });
    expect((await app.inject({ method: 'DELETE', url: '/api/trash' })).json()).toEqual({ purged: 2 });

    expect((await app.inject('/api/trash-retention')).json()).toEqual({ retentionDays: 30 });
    expect((await app.inject({ method: 'PUT', url: '/api/trash-retention', payload: { retentionDays: 90 } })).json()).toEqual({ retentionDays: 90 });
    expect((await app.inject('/api/trash-retention')).json()).toEqual({ retentionDays: 90 });

    for (const payload of [{ retentionDays: 14 }, { retentionDays: '30' }, { retentionDays: null }, {}]) {
      const rejected = await app.inject({ method: 'PUT', url: '/api/trash-retention', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(setRetentionDays).toHaveBeenCalledTimes(1);
  });
});

describe('Vault catalog scan responsiveness', () => {
  it('answers /api/health while the catalog is still scanning the Vault, then serves /api/documents once the scan finishes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-documents-scan-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'documents', 'youtube');
    await mkdir(directory, { recursive: true });
    for (const [videoId, collectedAt] of [['scanning001', '2026-10-01T00:00:00.000Z'], ['scanning002', '2026-10-02T00:00:00.000Z']] as const) {
      const metadata = {
        type: 'Transcript',
        title: `影片 ${videoId}`,
        resource: `https://www.youtube.com/watch?v=${videoId}`,
        tags: [],
        collector: {
          id: `youtube:${videoId}`,
          source: 'youtube',
          source_id: videoId,
          publisher: '測試頻道',
          collected_at: collectedAt,
          content_extent: 'full',
          subtitle: { language_code: 'zh-Hant', kind: 'manual' },
          source_tags: [],
        },
      };
      await writeFile(path.join(directory, `${videoId}.md`), `---\n${stringify(metadata)}---\n\n正文。\n`);
    }

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const vault = new MarkdownVault(new VaultFileWriter(root, PRODUCT_SOURCES), {
      catalog: DocumentCatalog.open(':memory:'),
      readText: async (file) => { await gate; return readFile(file, 'utf8'); },
    });
    cleanups.push(async () => vault.close());
    void vault.rescan();
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { documents: testDocumentService(vault) },
    });
    cleanups.push(() => app.close());

    let listed = false;
    const documents = app.inject('/api/documents').then((response) => { listed = true; return response.json(); });

    expect((await app.inject('/api/health')).statusCode).toBe(200);
    expect(listed).toBe(false);

    openGate();
    expect((await documents).documents.map((doc: SavedDocument) => doc.id)).toEqual(['youtube:scanning002', 'youtube:scanning001']);
  });
});
