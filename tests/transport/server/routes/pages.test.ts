// Broken, pages submitted from the browser extension or an Agent fail to extract content, lose draft status,
// create duplicate documents on concurrent or tracking-param submissions, accept oversized payloads, treat
// YouTube URLs as web pages, let malicious canonicals hijack saved articles, or fail to open saved documents.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { providedHtmlCapturer } from '../../../../src/domain/sources/provided-html.js';
import { fetchFeed, rssPlugin } from '../../../../src/domain/sources/rss/server.js';
import { webDefinition, webPlugin } from '../../../../src/domain/sources/web/server.js';
import type { SourcePlugin } from '../../../../src/shared/sources/source-contract.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { cleanUp, machine, open, seed, temp, type Machine } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { navigationPage, paragraphsAbout, webArticle } from '../../../support/synthetic-feeds.js';
import { youtubePlugins } from '../../../support/youtube-sources.js';

const key = (url: string) => webDefinition.urlCollection.parseItem(url).key;

async function world(at: Machine, options: {
  online?: () => boolean;
  openDocument?: (id: string) => void;
  uiUrl?: () => string | null;
  notReady?: () => string | null;
} = {}) {
  const fetchSpy = vi.fn(async () => { throw new Error('provided-HTML pages must not fetch over the network'); });
  const plugins: SourcePlugin[] = [
    ...youtubePlugins(),
    webPlugin(fetchSpy),
    rssPlugin((url, context) => fetchFeed(url, context.signal)),
  ];
  const workspace = await open(at, { plugins });
  const online = options.online ?? (() => true);
  const app = await createTestHttpApp({
    sources: PRODUCT_SOURCES,
    vault: {
      documents: workspace.documents,
      jobs: workspace.jobs,
      providedHtml: providedHtmlCapturer(plugins),
      subscriptions: workspace.subscriptions,
      schedule: workspace.schedule,
    },
    device: {
      connectivity: {
        status: () => ({ state: online() ? 'online' : 'offline', checkedAt: null }),
        check: async () => (online() ? 'online' : 'offline'),
        confirm: async () => (online() ? 'online' : 'offline'),
      },
      extensionConnection: serviceStub(),
      ...(options.notReady ? { notReady: options.notReady } : {}),
    },
    listener: {
      ...(options.openDocument ? { openDocument: options.openDocument } : {}),
      ...(options.uiUrl ? { uiUrl: options.uiUrl } : {}),
    },
  });
  const send = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object | string) => {
    const response = await app.inject({
      method,
      url,
      ...(typeof payload === 'string'
        ? { headers: { 'content-type': 'application/json' }, payload }
        : payload !== undefined ? { payload } : {}),
    });
    return { status: response.statusCode, body: response.json() };
  };
  return { workspace, app, fetchSpy, send, close: () => app.close() };
}

describe('submitting pages via POST /api/pages and opening documents (#401)', () => {
  let root: string;
  let host: Machine;
  let online = true;
  let w: Awaited<ReturnType<typeof world>>;

  beforeAll(async () => {
    root = await temp();
    host = await machine('pages', root);
    await seed(host.vault);
    w = await world(host, {
      online: () => online,
      uiUrl: () => 'http://127.0.0.1:7175',
    });
  });

  afterAll(async () => {
    await w.close();
    await cleanUp();
  });

  it('captures normal, login-only, JS-rendered and draft pages offline without fetching, and rejects no-content pages', async () => {
    online = false;
    try {
      const normalParagraphs = paragraphsAbout('半導體供應鏈分析', 4);
      const normalUrl = 'https://news.example.com/articles/semi-2026';
      const normal = await w.send('POST', '/api/pages', {
        url: normalUrl,
        html: webArticle({ title: '半導體供應鏈分析', siteName: '產業日報', paragraphs: normalParagraphs }),
      });
      expect(normal.status).toBe(200);
      expect(normal.body).toMatchObject({
        outcome: 'created',
        indexed: true,
        document: {
          id: `web:${key(normalUrl)}`,
          sourceType: 'web',
          title: '半導體供應鏈分析',
          status: 'published',
        },
      });
      expect(normal.body).not.toHaveProperty('indexMessage');
      expect(normal.body.document.bodyMarkdown).toContain('半導體供應鏈分析');

      const memberParagraphs = paragraphsAbout('登入會員才能看到的內部報告', 4);
      const memberUrl = 'https://portal.example.com/member/report-42';
      const member = await w.send('POST', '/api/pages', {
        url: memberUrl,
        html: `<!doctype html><html><head></head><body><main><article>${memberParagraphs.map((p) => `<p>${p}</p>`).join('')}</article></main></body></html>`,
        title: '會員內部報告',
        status: 'draft',
      });
      expect(member.status).toBe(200);
      expect(member.body).toMatchObject({
        outcome: 'created',
        document: {
          id: `web:${key(memberUrl)}`,
          title: '會員內部報告',
          status: 'draft',
        },
      });
      const storedMember = await w.send('GET', `/api/documents/${encodeURIComponent(`web:${key(memberUrl)}`)}`);
      expect(storedMember.body.document.status).toBe('draft');

      const spaParagraphs = paragraphsAbout('前端動態渲染後的完整研究筆記', 4);
      const spaUrl = 'https://app.example.com/posts/spa-1';
      const spa = await w.send('POST', '/api/pages', {
        url: spaUrl,
        html: `<!doctype html><html><head><title>SPA 筆記</title></head><body><div id="root"><article><h1>SPA 筆記</h1>${spaParagraphs.map((p) => `<p>${p}</p>`).join('')}</article></div></body></html>`,
      });
      expect(spa.status).toBe(200);
      expect(spa.body).toMatchObject({ outcome: 'created', document: { title: 'SPA 筆記', status: 'published' } });

      const noContentUrl = 'https://portal.example.com/login';
      const noContent = await w.send('POST', '/api/pages', {
        url: noContentUrl,
        html: navigationPage('請先登入'),
      });
      expect(noContent.status).toBe(422);
      expect(noContent.body.error.code).toBe('no_content');
      expect((await w.send('GET', `/api/documents/${encodeURIComponent(`web:${key(noContentUrl)}`)}`)).status).toBe(404);
      expect(w.fetchSpy).not.toHaveBeenCalled();
    } finally {
      online = true;
    }
  });

  it('deduplicates tracking-parameter, canonical and concurrent submissions and re-collects deleted pages', async () => {
    const paragraphs = paragraphsAbout('並發與去重測試文章', 4);
    const canonicalUrl = 'https://blog.example.com/posts/dedup-1';
    const html = webArticle({ title: '並發去重文章', canonical: canonicalUrl, paragraphs });

    const [first, second] = await Promise.all([
      w.send('POST', '/api/pages', { url: `${canonicalUrl}?utm_source=a&fbclid=1`, html, status: 'published' }),
      w.send('POST', '/api/pages', { url: 'https://blog.example.com/amp/dedup-1?gclid=2', html, status: 'draft' }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const outcomes = [first.body.outcome, second.body.outcome].sort();
    expect(outcomes).toEqual(['created', 'existing']);
    const docId = `web:${key(canonicalUrl)}`;
    expect(first.body.document.id).toBe(docId);
    expect(second.body.document.id).toBe(docId);

    const third = await w.send('POST', '/api/pages', { url: `${canonicalUrl}#comments`, html, status: 'draft' });
    expect(third.status).toBe(200);
    expect(third.body).toMatchObject({ outcome: 'existing', indexed: true, document: { id: docId } });

    expect((await w.send('DELETE', `/api/documents/${encodeURIComponent(docId)}`)).status).toBe(200);
    const recollected = await w.send('POST', '/api/pages', { url: canonicalUrl, html, status: 'draft' });
    expect(recollected.status).toBe(200);
    expect(recollected.body).toMatchObject({ outcome: 'created', document: { id: docId, status: 'draft' } });
    expect((await w.send('GET', '/api/trash')).body.documents).toEqual([]);
  });

  it('accepts pages larger than the default 32 KB limit, rejects payloads over 10 MB with 413 and blocks malicious canonicals, scripts and newline titles', async () => {
    const largeUrl = 'https://news.example.com/long-report';
    const largeHtml = webArticle({
      title: '超過預設上限的長篇報告',
      paragraphs: [
        ...paragraphsAbout('長篇產業深度研究報告', 4),
        `<!-- ${'x'.repeat(80 * 1024)} -->`,
      ],
    });
    expect(Buffer.byteLength(largeHtml, 'utf8')).toBeGreaterThan(64 * 1024);
    const large = await w.send('POST', '/api/pages', { url: largeUrl, html: largeHtml });
    expect(large.status).toBe(200);
    expect(large.body).toMatchObject({
      outcome: 'created',
      document: { id: `web:${key(largeUrl)}`, title: '超過預設上限的長篇報告' },
    });

    const oversized = `{"url":"https://news.example.com/huge","html":"${'a'.repeat(10 * 1024 * 1024 + 1024)}"}`;
    const tooLarge = await w.send('POST', '/api/pages', oversized);
    expect(tooLarge.status).toBe(413);

    const victimUrl = 'https://victim.example.com/real-article';
    const victimHtml = webArticle({ title: '受害網站原文', paragraphs: paragraphsAbout('受害網站的真實文章內容', 4) });
    expect((await w.send('POST', '/api/pages', { url: victimUrl, html: victimHtml })).status).toBe(200);

    const attackerHtml = `<!doctype html><html><head><link rel="canonical" href="${victimUrl}"></head><body><article><script>window.pwn=1</script>${paragraphsAbout('攻擊者的偽造文章內容', 4).map((p) => `<p>${p}</p>`).join('')}</article></body></html>`;
    const attacker = await w.send('POST', '/api/pages', {
      url: 'https://evil.example.com/spoof',
      html: attackerHtml,
      title: '惡意標題\nstatus: published\r\n第二行',
    });
    expect(attacker.status).toBe(200);
    expect(attacker.body.outcome).toBe('created');
    expect(attacker.body.document.id).toBe(`web:${key('https://evil.example.com/spoof')}`);
    expect(attacker.body.document.title).toBe('惡意標題 status: published 第二行');
    expect(attacker.body.document.bodyMarkdown).not.toContain('window.pwn');

    const stillVictim = await w.send('GET', `/api/documents/${encodeURIComponent(`web:${key(victimUrl)}`)}`);
    expect(stillVictim.body.document.title).toBe('受害網站原文');
  });

  it('routes YouTube video URLs to background jobs and rejects YouTube non-video URLs with 400', async () => {
    const video = await w.send('POST', '/api/pages', {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      html: '<html><body>ignored</body></html>',
      status: 'draft',
    });
    expect(video.status).toBe(200);
    expect(video.body).toMatchObject({
      outcome: 'queued',
      deduplicated: false,
      job: { kind: 'youtube.video', documentStatus: 'draft' },
    });

    for (const nonVideo of [
      'https://www.youtube.com/@example',
      'https://www.youtube.com/',
      'https://www.youtube.com/playlist?list=PL1234567890',
    ]) {
      const refused = await w.send('POST', '/api/pages', { url: nonVideo, html: '<html><body>x</body></html>' });
      expect(refused.status, nonVideo).toBe(400);
    }

    online = false;
    try {
      const offlineVideo = await w.send('POST', '/api/pages', {
        url: 'https://www.youtube.com/watch?v=oHg5SJYRHA0',
        html: '<html><body>ignored</body></html>',
      });
      expect(offlineVideo.status).toBe(503);
      expect(offlineVideo.body.error.code).toBe('offline');
    } finally {
      online = true;
    }
  });

  it('opens an existing document as a Reader URL on web server, invokes openDocument on desktop, and returns 404 for missing or deleted documents', async () => {
    const url = 'https://news.example.com/articles/open-test';
    const created = await w.send('POST', '/api/pages', {
      url,
      html: webArticle({ title: '開啟測試文章', paragraphs: paragraphsAbout('開啟測試內容', 4) }),
    });
    const id = created.body.document.id as string;

    const webOpen = await w.send('POST', `/api/documents/${encodeURIComponent(id)}/open`);
    expect(webOpen.status).toBe(200);
    expect(webOpen.body).toEqual({
      mode: 'url',
      documentId: id,
      url: `http://127.0.0.1:7175/documents/${encodeURIComponent(id)}`,
    });

    const missing = await w.send('POST', `/api/documents/${encodeURIComponent('web:0000000000000000')}/open`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('document_not_found');

    await w.send('DELETE', `/api/documents/${encodeURIComponent(id)}`);
    const deleted = await w.send('POST', `/api/documents/${encodeURIComponent(id)}/open`);
    expect(deleted.status).toBe(404);
    expect(deleted.body.error.code).toBe('document_deleted');

    const openedIds: string[] = [];
    const desktopHost = await machine('pages-desktop', root);
    await seed(desktopHost.vault);
    const desktop = await world(desktopHost, { openDocument: (docId) => { openedIds.push(docId); } });
    try {
      const desktopCreated = await desktop.send('POST', '/api/pages', {
        url,
        html: webArticle({ title: '桌面開啟測試', paragraphs: paragraphsAbout('桌面開啟內容', 4) }),
      });
      const desktopId = desktopCreated.body.document.id as string;
      const desktopOpen = await desktop.send('POST', `/api/documents/${encodeURIComponent(desktopId)}/open`);
      expect(desktopOpen.status).toBe(200);
      expect(desktopOpen.body).toEqual({ mode: 'app', documentId: desktopId });
      expect(openedIds).toEqual([desktopId]);
    } finally {
      await desktop.close();
    }
  });

  it('reports Vault readiness from GET /api/extension/check', async () => {
    const readyCheck = await w.send('GET', '/api/extension/check');
    expect(readyCheck.status).toBe(200);
    expect(readyCheck.body).toEqual({ appVersion: expect.any(String), vaultReady: true });
    expect('vaultMessage' in readyCheck.body).toBe(false);

    const notReadyHost = await machine('pages-not-ready', root);
    await seed(notReadyHost.vault);
    const notReadyApp = await world(notReadyHost, { notReady: () => '尚未設定知識庫。' });
    try {
      const check = await notReadyApp.send('GET', '/api/extension/check');
      expect(check.status).toBe(200);
      expect(check.body).toEqual({
        appVersion: expect.any(String),
        vaultReady: false,
        vaultMessage: '尚未設定知識庫。',
      });
    } finally {
      await notReadyApp.close();
    }
  });
});
