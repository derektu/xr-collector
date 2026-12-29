// Broken, POST /api/pages fails to validate inputs, enforce the 10 MB body limit, save provided HTML
// offline or fall back to queued jobs (with 503 when offline), or document open and extension check routes misbehave.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { NewDocument } from '../../../../src/shared/documents/document-vault.js';
import type { JobView } from '../../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { CapturedDocument } from '../../../../src/shared/sources/source-contract.js';
import type { CollectionJobs } from '../../../../src/transport/server/routes/jobs.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubCapturedWeb = (url: string, title = '測試網頁'): CapturedDocument => ({
  sourceType: 'web',
  key: '1234567890abcdef',
  sourceUrl: url,
  title,
  publisher: { id: null, name: '測試網站' },
  publishedAt: null,
  contentExtent: 'full',
  details: null,
  bodyMarkdown: '擷取後的網頁正文。',
});

const stubSavedWeb = (id: string, status: 'draft' | 'published' = 'published'): SavedDocument => ({
  id,
  type: 'Web',
  sourceType: 'web',
  sourceId: id.slice('web:'.length),
  sourceUrl: 'https://news.example.com/articles/1',
  title: '測試網頁',
  publisher: null,
  publishedAt: null,
  collectedAt: '2026-10-15T00:00:00.000Z',
  updatedAt: '2026-10-15T00:00:00.000Z',
  revision: 'rev-1',
  status,
  contentExtent: 'full',
  details: null,
  bodyMarkdown: '擷取後的網頁正文。',
});

const stubVideoJob = (documentStatus: 'draft' | 'published'): JobView => ({
  id: 'job-yt-1',
  kind: 'youtube.video',
  state: 'queued',
  phase: null,
  vaultPath: '/vault',
  vaultId: 'vault-id',
  parentId: null,
  source: { type: 'youtube', id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: null, publisher: null },
  createdAt: '2026-10-15T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  updatedAt: '2026-10-15T00:00:00.000Z',
  progress: null,
  scope: null,
  publishedNotBefore: null,
  documentStatus,
  items: null,
  result: null,
  error: null,
  retry: null,
  wait: null,
  recovery: null,
  retryOf: null,
  dismissedAt: null,
  retriedBy: null,
});

describe('POST /api/pages, document open and extension check (#401)', () => {
  it('validates POST /api/pages body fields and URL ownership before capturing or queueing', async () => {
    const providedHtml = vi.fn(async () => null);
    const submitItem = vi.fn(async () => { throw new Error('must not be called'); });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { providedHtml, jobs: serviceStub<CollectionJobs>({ submitItem }) },
    });
    cleanups.push(() => app.close());

    for (const [payload, code] of [
      [{}, 'invalid_request'],
      [{ url: 'https://news.example.com/a' }, 'invalid_request'],
      [{ url: 'https://news.example.com/a', html: 123 }, 'invalid_request'],
      [{ url: 'https://news.example.com/a', html: '<p>x</p>', title: 123 }, 'invalid_request'],
      [{ url: 'https://news.example.com/a', html: '<p>x</p>', status: 'archived' }, 'invalid_request'],
      [{ url: 'not a url', html: '<p>x</p>' }, 'invalid_url'],
      [{ url: 'ftp://news.example.com/a', html: '<p>x</p>' }, 'unsupported_url'],
    ] as const) {
      const response = await app.inject({ method: 'POST', url: '/api/pages', payload });
      expect([response.statusCode, response.json().error.code], JSON.stringify(payload)).toEqual([400, code]);
    }
    expect(providedHtml).not.toHaveBeenCalled();
    expect(submitItem).not.toHaveBeenCalled();
  });

  it('accepts pages larger than the default 32 KB bodyLimit and rejects payloads over 10 MB with 413', async () => {
    const providedHtml = vi.fn(async (_type: string, input: { url: string }) => stubCapturedWeb(input.url));
    const saveProvided = vi.fn(async () => ({ outcome: 'created' as const, document: stubSavedWeb('web:1234567890abcdef'), indexed: true as const }));
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { providedHtml, documents: serviceStub<DocumentService>({ saveProvided }) },
    });
    cleanups.push(() => app.close());

    const largeHtml = `<article><!-- ${'x'.repeat(80 * 1024)} --><p>content</p></article>`;
    expect(Buffer.byteLength(largeHtml, 'utf8')).toBeGreaterThan(64 * 1024);
    const large = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { url: 'https://news.example.com/long-report', html: largeHtml },
    });
    expect(large.statusCode).toBe(200);
    expect(large.json()).toMatchObject({ outcome: 'created', document: { id: 'web:1234567890abcdef' } });

    const oversized = `{"url":"https://news.example.com/huge","html":"${'a'.repeat(10 * 1024 * 1024 + 1024)}"}`;
    const tooLarge = await app.inject({
      method: 'POST',
      url: '/api/pages',
      headers: { 'content-type': 'application/json' },
      payload: oversized,
    });
    expect(tooLarge.statusCode).toBe(413);
  });

  it('saves provided HTML offline when captured, and falls back to queued jobs when not (returning 503 offline)', async () => {
    let online = false;
    const providedHtml = vi.fn(async (type: string, input: { url: string; html: string; title?: string }) =>
      type === 'web' ? stubCapturedWeb(input.url, input.title ?? '預設標題') : null,
    );
    const saveProvided = vi.fn(async (_doc: NewDocument, status: 'draft' | 'published' = 'published') => ({
      outcome: 'created' as const,
      document: stubSavedWeb('web:1234567890abcdef', status),
      indexed: true as const,
    }));
    const submitItem = vi.fn(async (_type: string, _url: string, status: 'draft' | 'published' = 'published') => ({
      deduplicated: false,
      job: stubVideoJob(status),
    }));
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        providedHtml,
        documents: serviceStub<DocumentService>({ saveProvided }),
        jobs: serviceStub<CollectionJobs>({ submitItem }),
      },
      device: {
        connectivity: {
          status: () => ({ state: online ? 'online' : 'offline', checkedAt: null }),
          check: async () => (online ? 'online' : 'offline'),
          confirm: async () => (online ? 'online' : 'offline'),
        },
      },
    });
    cleanups.push(() => app.close());

    const savedOffline = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { url: 'https://portal.example.com/member/report-42', html: '<article>member</article>', title: '會員報告', status: 'draft' },
    });
    expect(savedOffline.statusCode).toBe(200);
    expect(savedOffline.json()).toMatchObject({ outcome: 'created', indexed: true, document: { id: 'web:1234567890abcdef', status: 'draft' } });
    expect(providedHtml).toHaveBeenCalledWith('web', { url: 'https://portal.example.com/member/report-42', html: '<article>member</article>', title: '會員報告' });
    expect(saveProvided).toHaveBeenCalledWith(expect.objectContaining({ title: '會員報告' }), 'draft');
    expect(submitItem).not.toHaveBeenCalled();

    const offlineVideo = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', html: '<html></html>' },
    });
    expect([offlineVideo.statusCode, offlineVideo.json().error.code]).toEqual([503, 'offline']);
    expect(submitItem).not.toHaveBeenCalled();

    online = true;
    const queuedVideo = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', html: '<html></html>', status: 'draft' },
    });
    expect(queuedVideo.statusCode).toBe(200);
    expect(queuedVideo.json()).toMatchObject({
      outcome: 'queued',
      deduplicated: false,
      job: { id: 'job-yt-1', kind: 'youtube.video', documentStatus: 'draft' },
    });
    expect(submitItem).toHaveBeenCalledWith('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'draft');
  });

  it('opens an existing document via URL on web or callback on desktop, and returns 404 for missing or deleted documents', async () => {
    const docId = 'web:1234567890abcdef';
    const read = vi.fn(async (id: string) => {
      if (id === docId) return stubSavedWeb(docId);
      if (id === 'web:deleted000000000') throw new CollectorError('document_deleted', '這份文件已刪除。');
      throw new CollectorError('document_not_found', '找不到這份文件。');
    });

    const webApp = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { documents: serviceStub<DocumentService>({ read }) },
      listener: { uiUrl: () => 'http://127.0.0.1:7175' },
    });
    cleanups.push(() => webApp.close());

    const webOpen = await webApp.inject({ method: 'POST', url: `/api/documents/${encodeURIComponent(docId)}/open` });
    expect(webOpen.statusCode).toBe(200);
    expect(webOpen.json()).toEqual({
      mode: 'url',
      documentId: docId,
      url: `http://127.0.0.1:7175/documents/${encodeURIComponent(docId)}`,
    });

    const missing = await webApp.inject({ method: 'POST', url: `/api/documents/${encodeURIComponent('web:0000000000000000')}/open` });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);

    const deleted = await webApp.inject({ method: 'POST', url: `/api/documents/${encodeURIComponent('web:deleted000000000')}/open` });
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);

    const openedIds: string[] = [];
    const desktopApp = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { documents: serviceStub<DocumentService>({ read }) },
      listener: { openDocument: (id) => { openedIds.push(id); } },
    });
    cleanups.push(() => desktopApp.close());

    const desktopOpen = await desktopApp.inject({ method: 'POST', url: `/api/documents/${encodeURIComponent(docId)}/open` });
    expect(desktopOpen.statusCode).toBe(200);
    expect(desktopOpen.json()).toEqual({ mode: 'app', documentId: docId });
    expect(openedIds).toEqual([docId]);
  });

  it('reports Vault readiness from GET /api/extension/check', async () => {
    const readyApp = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: { extensionConnection: serviceStub() },
    });
    cleanups.push(() => readyApp.close());

    const readyCheck = await readyApp.inject('/api/extension/check');
    expect(readyCheck.statusCode).toBe(200);
    expect(readyCheck.json()).toEqual({ appVersion: expect.any(String), vaultReady: true });
    expect('vaultMessage' in readyCheck.json()).toBe(false);

    const notReadyApp = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: {
        extensionConnection: serviceStub(),
        notReady: () => '尚未設定知識庫。',
        vaultSetup: serviceStub({
          status: () => ({
            state: 'not_ready' as const,
            newVault: { location: '/test', name: 'Vault' },
            failure: { path: '/missing', reason: '找不到知識庫。' },
          }),
        }),
      },
    });
    cleanups.push(() => notReadyApp.close());

    const notReadyCheck = await notReadyApp.inject('/api/extension/check');
    expect(notReadyCheck.statusCode).toBe(200);
    expect(notReadyCheck.json()).toEqual({
      appVersion: expect.any(String),
      vaultReady: false,
      vaultMessage: '找不到知識庫。',
    });
  });
});
