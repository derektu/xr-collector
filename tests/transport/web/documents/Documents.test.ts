// Broken, when search returns 503 search_unavailable the documents page drops the browse list or active filters instead of falling back gracefully.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentPage, DocumentSources } from '../../../../src/shared/documents/document-types.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { DOCUMENTS_PAGE_SIZE } from '../../../../src/transport/web/documents/document-presentation.js';
import { Documents } from '../../../../src/transport/web/documents/Documents.js';
import { SourceDeclarationsProvider } from '../../../../src/transport/web/sources/source-declarations.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';
import { setupWebDom } from '../../../support/web-dom.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  vi.restoreAllMocks();
});

const sourcesFixture: DocumentSources = {
  total: 2,
  groups: [
    {
      sourceType: 'rss',
      label: 'RSS',
      count: 2,
      publishers: [{ id: 'feed-1', name: '半導體週報', subscribed: true, removed: false, count: 2 }],
    },
  ],
};

const browsePage: DocumentPage = {
  documents: [
    {
      id: 'rss:draft-1',
      type: 'rss_article',
      sourceType: 'rss',
      sourceId: 'draft-1',
      title: '草稿文章標題',
      publisher: { id: 'feed-1', name: '半導體週報' },
      publishedAt: '2026-10-10T00:00:00.000Z',
      collectedAt: '2026-10-12T00:00:00.000Z',
      sourceUrl: 'https://example.test/draft-1',
      status: 'draft',
      contentExtent: 'full',
      details: null,
      excerpt: '摘要內容',
    },
  ],
  total: 1,
  offset: 0,
  limit: DOCUMENTS_PAGE_SIZE,
  nextOffset: null,
  statusCounts: { published: 1, draft: 1 },
};

describe('Documents', () => {
  it('falls back to the browse list with active source and status filters when search returns 503 search_unavailable', async () => {
    vi.spyOn(api, 'documentSources').mockResolvedValue(sourcesFixture);
    const searchSpy = vi.spyOn(api, 'searchDocuments').mockRejectedValue(
      new ApiError('搜尋索引正在重建。', 'search_unavailable'),
    );
    const listSpy = vi.spyOn(api, 'listDocuments').mockResolvedValue(browsePage);
    const onNavigate = vi.fn();

    const dom = setupWebDom();
    Object.defineProperty(dom.window, 'history', {
      value: { state: null, replaceState: vi.fn() },
      configurable: true,
    });
    activeCleanup = () => dom.unmount();
    await dom.render(createElement(SourceDeclarationsProvider, {
      value: PRODUCT_DECLARATIONS,
      children: createElement(Documents, {
        state: {
          query: '封裝',
          source: { sourceType: 'rss', publisherId: 'feed-1' },
          status: 'draft',
          page: 1,
        },
        offline: false,
        scroller: () => null,
        onState: vi.fn(),
        onOpen: vi.fn(),
        onNavigate,
        onAdd: vi.fn(),
        onAddFile: vi.fn(),
        onWriteNote: vi.fn(),
        onNotice: vi.fn(),
      }),
    }));

    expect(searchSpy).toHaveBeenCalledWith(
      { query: '封裝', sourceType: 'rss', publisherId: 'feed-1', status: 'draft', offset: 0, limit: DOCUMENTS_PAGE_SIZE },
      expect.any(AbortSignal),
    );
    expect(listSpy).toHaveBeenCalledWith(
      { sourceType: 'rss', publisherId: 'feed-1', status: 'draft', offset: 0, limit: DOCUMENTS_PAGE_SIZE },
      expect.any(AbortSignal),
    );

    const warning = dom.container.querySelector('[data-testid="search-unavailable"]');
    expect(warning?.textContent).toContain('搜尋索引正在重建。');
    const summary = dom.container.querySelector('[data-testid="documents-summary"]');
    expect(summary?.getAttribute('data-mode')).toBe('browse');
    expect(summary?.getAttribute('data-total')).toBe('1');
    expect(dom.container.querySelector('[data-testid="document-list"]')?.textContent).toContain('草稿文章標題');
    expect((dom.container.querySelector('[data-testid="documents-source"] option[value="rss:feed-1"]') as HTMLOptionElement | null)?.selected).toBe(true);
    expect(dom.container.querySelector('[data-testid="documents-status-draft"]')?.getAttribute('aria-checked')).toBe('true');

    const settingsButton = warning?.querySelector('button') as HTMLButtonElement | null;
    settingsButton?.click();
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });
});
