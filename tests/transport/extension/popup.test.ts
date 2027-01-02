// Broken, the extension popup stops tracking connection and submission states, sends the wrong page when
// the active tab navigates during HTML capture, takes in a whole social page with other people's replies instead of its post, or leaves the UI stuck with unhandled rejections on storage or tab errors.
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SavedDocument } from '../../../src/shared/documents/document-types.js';
import { mountPopup, type PopupChrome } from '../../../src/transport/extension/popup.js';
import type { PageReader } from '../../../src/transport/extension/social/page-reader.js';
import type { PostReading } from '../../../src/transport/extension/social/post.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';

const KEY: `xr-extension-${string}` = `xr-extension-${'a'.repeat(64)}`;
const CONNECTION = { url: 'http://127.0.0.1:7222', token: KEY } as const;
const CONNECTION_JSON = JSON.stringify(CONNECTION);

interface TabPageFixture {
  id?: number;
  url?: string;
  title?: string;
  supported?: boolean;
  html?: string;
  scriptUrl?: string;
  scriptTitle?: string;
}

interface HarnessOptions {
  stored?: Record<string, unknown>;
  tab?: TabPageFixture | null;
  dark?: boolean;
  send?: typeof fetch;
  storageGet?: PopupChrome['storage']['local']['get'];
  storageSet?: PopupChrome['storage']['local']['set'];
  tabsQuery?: PopupChrome['tabs']['query'];
  tabsCreate?: PopupChrome['tabs']['create'];
  executeScript?: PopupChrome['scripting']['executeScript'];
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sampleDocument(overrides: Partial<SavedDocument> = {}): SavedDocument {
  return {
    id: 'web:doc-1',
    type: 'web_page',
    sourceType: 'web',
    sourceId: 'doc-1',
    title: '半導體封裝分析',
    publisher: { id: 'news.example', name: 'News Example' },
    publishedAt: '2026-10-01T00:00:00.000Z',
    collectedAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
    sourceUrl: 'https://news.example/article-1',
    status: 'published',
    contentExtent: 'full',
    details: null,
    revision: 'rev-1',
    bodyMarkdown: '# 內容',
    ...overrides,
  };
}

function createHarness(options: HarnessOptions = {}) {
  const dom = parseHTML('<!doctype html><html><body><main id="popup" data-state="checking"></main></body></html>');
  const root = dom.document.getElementById('popup') as HTMLElement;
  const storage = new Map<string, unknown>(Object.entries(options.stored ?? {}));
  let currentTab: TabPageFixture | null = options.tab === undefined
    ? { id: 42, url: 'https://news.example/article-1', title: '原始文章', supported: true, html: '<html><body><article>A</article></body></html>' }
    : options.tab;

  const createdTabs: Array<{ url: string }> = [];
  const requests: Array<{ url: string; method: string; body: unknown }> = [];

  const defaultSend: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (url.endsWith('/api/extension/check')) {
      return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
    }
    if (url.endsWith('/api/pages')) {
      return jsonResponse({ outcome: 'created', document: sampleDocument(), indexed: true });
    }
    if (url.endsWith('/open')) {
      return jsonResponse({ mode: 'app', documentId: 'web:doc-1' });
    }
    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
  };

  const chrome: PopupChrome = {
    storage: {
      local: {
        get: options.storageGet ?? (async (key) => (storage.has(key) ? { [key]: storage.get(key) } : {})),
        set: options.storageSet ?? (async (items) => {
          for (const [key, value] of Object.entries(items)) storage.set(key, value);
        }),
      },
    },
    tabs: {
      query: options.tabsQuery ?? (async () => (
        currentTab
          ? [{
            ...(currentTab.id !== undefined ? { id: currentTab.id } : {}),
            ...(currentTab.url !== undefined ? { url: currentTab.url } : {}),
            ...(currentTab.title !== undefined ? { title: currentTab.title } : {}),
          }]
          : []
      )),
      create: options.tabsCreate ?? (async ({ url }) => {
        createdTabs.push({ url });
        return { id: 100, url };
      }),
    },
    scripting: {
      executeScript: options.executeScript ?? (async <T,>(injection: { target: { tabId: number } }) => {
        if (!currentTab || currentTab.id !== injection.target.tabId) return [];
        const url = currentTab.scriptUrl ?? currentTab.url ?? '';
        const title = currentTab.scriptTitle ?? currentTab.title ?? '';
        return [{
          result: {
            supported: currentTab.supported ?? true,
            html: currentTab.html ?? '<html><body>empty</body></html>',
            title,
            url,
          } as T,
        }];
      }),
    },
  };

  const send: typeof fetch = options.send
    ? async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });
      return options.send!(input, init);
    }
    : defaultSend;

  return {
    dom,
    root,
    storage,
    createdTabs,
    requests,
    setTab(next: TabPageFixture | null) {
      currentTab = next;
    },
    mount() {
      return mountPopup({
        root,
        chrome,
        send,
        matchMedia: () => ({ matches: options.dark ?? false }),
      });
    },
    click(selector: string) {
      const target = root.querySelector(selector) as HTMLButtonElement | null;
      if (!target) throw new Error(`Missing clickable element: ${selector}`);
      target.click();
    },
    fill(selector: string, value: string) {
      const target = root.querySelector(selector) as HTMLTextAreaElement | null;
      if (!target) throw new Error(`Missing input element: ${selector}`);
      target.value = value;
    },
    state() {
      return root.dataset.state;
    },
    async waitForState(expected: string) {
      await eventually(() => {
        expect(root.dataset.state).toBe(expected);
      });
    },
    alertText() {
      return root.querySelector('[role="alert"]')?.textContent ?? null;
    },
  };
}

describe('extension popup theme and connection flow', () => {
  it('sets duskblue for dark color scheme and silverblue for light', async () => {
    const dark = createHarness({ dark: true });
    await dark.mount();
    expect(dark.dom.document.documentElement.dataset.theme).toBe('duskblue');

    const light = createHarness({ dark: false });
    await light.mount();
    expect(light.dom.document.documentElement.dataset.theme).toBe('silverblue');
  });

  it('starts in unset, rejects invalid input, saves a valid connection, and supports settings cancel', async () => {
    const h = createHarness();
    await h.mount();
    expect(h.state()).toBe('unset');
    expect(h.root.querySelector('[data-action="cancel"]')).toBeNull();

    h.fill('#connection', JSON.stringify({ url: 'http://127.0.0.1:7222', token: 'not-extension-key' }));
    h.click('[data-action="connect"]');
    await eventually(() => {
      expect(h.state()).toBe('unset');
      expect(h.alertText()).not.toBeNull();
    });
    expect(h.storage.has('connection')).toBe(false);

    h.fill('#connection', `  ${CONNECTION_JSON}  `);
    h.click('[data-action="connect"]');
    await h.waitForState('ready');
    expect(h.storage.get('connection')).toBe(CONNECTION_JSON);

    h.click('[data-action="settings"]');
    expect(h.state()).toBe('settings');
    expect(h.root.querySelector('[data-action="cancel"]')).not.toBeNull();

    h.click('[data-action="cancel"]');
    await h.waitForState('ready');
  });

  it('shows unsupported when tabs.query or executeScript fails or no active tab exists', async () => {
    for (const config of [
      { stored: { connection: CONNECTION_JSON }, tab: null },
      { stored: { connection: CONNECTION_JSON }, tabsQuery: async () => { throw new Error('tabs query failed'); } },
      { stored: { connection: CONNECTION_JSON }, executeScript: async () => { throw new Error('cannot access tab'); } },
    ] satisfies HarnessOptions[]) {
      const h = createHarness(config);
      await h.mount();
      expect(h.state()).toBe('unsupported');
    }
  });

  it('shows not_running when the app is unreachable on startup and recovers on retry', async () => {
    let unreachable = true;
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      send: async (url) => {
        if (unreachable) throw new TypeError('Failed to fetch');
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
      },
    });
    await h.mount();
    expect(h.state()).toBe('not_running');

    unreachable = false;
    h.click('[data-action="retry"]');
    await h.waitForState('ready');
  });
});

describe('extension popup submission and open-in-app states', () => {
  it('disables controls while submitting and displays indexMessage for unindexed saved documents', async () => {
    const pendingSubmit = deferred<Response>();
    const h = createHarness({
      stored: { connection: CONNECTION_JSON, documentStatus: 'draft' },
      send: async (url) => {
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        return pendingSubmit.promise;
      },
    });
    await h.mount();

    h.click('[data-action="add"]');
    await h.waitForState('submitting');
    expect((h.root.querySelector('[data-action="add"]') as HTMLButtonElement).disabled).toBe(true);
    expect((h.root.querySelector('[data-action="settings"]') as HTMLButtonElement).disabled).toBe(true);
    expect((h.root.querySelector('[data-status="published"]') as HTMLButtonElement).disabled).toBe(true);

    pendingSubmit.resolve(jsonResponse({
      outcome: 'created',
      document: sampleDocument({ id: 'web:draft-1', status: 'draft' }),
      indexed: false,
      indexMessage: '搜尋索引稍後更新。',
    }));
    await h.waitForState('saved');
    expect(h.root.dataset.documentId).toBe('web:draft-1');
    expect(h.root.dataset.documentStatus).toBe('draft');
    expect(h.root.textContent).toContain('搜尋索引稍後更新。');
  });

  it('retries normal API submission failures directly against the same page', async () => {
    let attempts = 0;
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      send: async (url) => {
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        attempts += 1;
        if (attempts === 1) return jsonResponse({ error: { code: 'no_content', message: '這個網頁找不到正文。' } }, 422);
        return jsonResponse({ outcome: 'created', document: sampleDocument(), indexed: true });
      },
    });
    await h.mount();
    h.click('[data-action="add"]');
    await h.waitForState('failed');
    expect(h.alertText()).toBe('這個網頁找不到正文。');

    h.click('[data-action="retry-add"]');
    await h.waitForState('saved');
    expect(attempts).toBe(2);
  });

  it('handles openInApp in desktop (app) mode without opening a browser tab and surfaces open API errors', async () => {
    let openResponse: () => Promise<Response> = async () => jsonResponse({ mode: 'app', documentId: 'web:doc-1' });
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      send: async (url) => {
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        if (String(url).endsWith('/api/pages')) return jsonResponse({ outcome: 'created', document: sampleDocument(), indexed: true });
        return openResponse();
      },
    });
    await h.mount();
    h.click('[data-action="add"]');
    await h.waitForState('saved');

    h.click('[data-action="open"]');
    await eventually(() => {
      expect((h.root.querySelector('[data-action="open"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(h.createdTabs).toEqual([]);

    openResponse = async () => jsonResponse({ error: { code: 'not_found', message: '找不到文件。' } }, 404);
    h.click('[data-action="open"]');
    await eventually(() => {
      expect(h.alertText()).toBe('找不到文件。');
      expect((h.root.querySelector('[data-action="open"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(h.state()).toBe('saved');
  });
});

describe('extension popup same-tab navigation race protection', () => {
  it('aborts submission without calling /api/pages when the active tab URL changes before HTML capture, and retry re-inspects the new page', async () => {
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      tab: {
        id: 42,
        url: 'https://news.example/article-1',
        title: '第一篇',
        html: '<html><body><article>First</article></body></html>',
      },
    });
    await h.mount();
    expect(h.state()).toBe('ready');

    h.setTab({
      id: 42,
      url: 'https://news.example/article-2',
      title: '第二篇',
      html: '<html><body><article>Second</article></body></html>',
    });

    h.click('[data-action="add"]');
    await h.waitForState('failed');
    expect(h.requests.filter((entry) => entry.url.endsWith('/api/pages'))).toEqual([]);
    expect(h.alertText()).not.toBeNull();

    h.click('[data-action="retry-add"]');
    await h.waitForState('ready');
    expect(h.root.querySelector('.popup-page-url')?.textContent).toBe('https://news.example/article-2');
    expect(h.root.querySelector('.popup-page-title')?.textContent).toBe('第二篇');

    h.click('[data-action="add"]');
    await h.waitForState('saved');
    const pagePosts = h.requests.filter((entry) => entry.url.endsWith('/api/pages'));
    expect(pagePosts).toHaveLength(1);
    expect(pagePosts[0]?.body).toEqual({
      url: 'https://news.example/article-2',
      html: '<html><body><article>Second</article></body></html>',
      title: '第二篇',
      status: 'published',
    });
  });

  it('ignores #fragment-only URL changes during HTML capture and submits the page normally', async () => {
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      tab: {
        id: 42,
        url: 'https://news.example/article-1#intro',
        title: '錨點文章',
        html: '<html><body><article>Body</article></body></html>',
      },
    });
    await h.mount();
    expect(h.state()).toBe('ready');

    h.setTab({
      id: 42,
      url: 'https://news.example/article-1#section-2',
      title: '錨點文章',
      html: '<html><body><article>Body</article></body></html>',
    });

    h.click('[data-action="add"]');
    await h.waitForState('saved');
    expect(h.requests.filter((entry) => entry.url.endsWith('/api/pages'))).toHaveLength(1);
  });

  it('re-inspects the active tab on retry when readTabHtml fails because the tab became unreadable', async () => {
    let allowRead = true;
    let activeTab: TabPageFixture = {
      id: 42,
      url: 'https://news.example/article-1',
      title: '第一篇',
      html: '<html><body><article>First</article></body></html>',
    };
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      tabsQuery: async () => [{ id: activeTab.id!, url: activeTab.url!, title: activeTab.title! }],
      executeScript: async <T,>(injection: { target: { tabId: number } }) => {
        if (!allowRead) throw new Error('cannot access chrome:// page');
        if (injection.target.tabId !== activeTab.id) return [];
        return [{
          result: {
            supported: activeTab.supported ?? true,
            html: activeTab.html ?? '',
            title: activeTab.title ?? '',
            url: activeTab.url ?? '',
          } as T,
        }];
      },
    });
    await h.mount();
    expect(h.state()).toBe('ready');

    allowRead = false;
    activeTab = { id: 42, url: 'chrome://settings', title: 'Settings' };
    h.click('[data-action="add"]');
    await h.waitForState('failed');
    expect(h.requests.filter((entry) => entry.url.endsWith('/api/pages'))).toEqual([]);

    h.click('[data-action="retry-add"]');
    await h.waitForState('unsupported');
  });

  it('uses the URL and title captured atomically during inspectActiveTab when the tab navigates right after tabs.query', async () => {
    const redirected = createHarness({
      stored: { connection: CONNECTION_JSON },
      tab: {
        id: 42,
        url: 'https://news.example/old-slug',
        title: '舊標題',
        scriptUrl: 'https://news.example/new-slug',
        scriptTitle: '',
        supported: true,
      },
    });
    await redirected.mount();
    expect(redirected.state()).toBe('ready');
    expect(redirected.root.querySelector('.popup-page-url')?.textContent).toBe('https://news.example/new-slug');
    expect(redirected.root.querySelector('.popup-page-title')?.textContent).toBe('https://news.example/new-slug');

    const toUnsupported = createHarness({
      stored: { connection: CONNECTION_JSON },
      tab: {
        id: 42,
        url: 'https://news.example/old-slug',
        title: '舊標題',
        scriptUrl: 'about:blank',
        scriptTitle: '',
        supported: true,
      },
    });
    await toUnsupported.mount();
    expect(toUnsupported.state()).toBe('unsupported');
  });
});

describe('extension popup async error handling', () => {
  it('handles chrome.storage.local.get rejection for connection without leaving the popup stuck and recovers on retry', async () => {
    let failRead = true;
    const h = createHarness({
      storageGet: async (key) => {
        if (failRead) throw new Error('storage read error');
        return key === 'connection' ? { connection: CONNECTION_JSON } : {};
      },
    });
    await expect(h.mount()).resolves.toBeUndefined();
    expect(h.state()).toBe('storage_error');
    expect(h.alertText()).not.toBeNull();

    failRead = false;
    h.click('[data-action="retry"]');
    await h.waitForState('ready');
  });

  it('falls back to published status when chrome.storage.local.get rejects for documentStatus', async () => {
    const h = createHarness({
      storageGet: async (key) => {
        if (key === 'connection') return { connection: CONNECTION_JSON };
        throw new Error('status read error');
      },
    });
    await expect(h.mount()).resolves.toBeUndefined();
    expect(h.state()).toBe('ready');
    expect(h.root.querySelector('[data-status="published"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('handles chrome.storage.local.set rejection during submitConnection, preserves pasted draft, and allows retry', async () => {
    let failWrite = true;
    const saved: Record<string, unknown> = {};
    const h = createHarness({
      storageSet: async (items) => {
        if (failWrite) throw new Error('quota exceeded');
        Object.assign(saved, items);
      },
    });
    await h.mount();
    expect(h.state()).toBe('unset');

    h.fill('#connection', CONNECTION_JSON);
    h.click('[data-action="connect"]');
    await eventually(() => {
      expect(h.state()).toBe('unset');
      expect(h.alertText()).not.toBeNull();
    });
    expect((h.root.querySelector('#connection') as HTMLTextAreaElement).value).toBe(CONNECTION_JSON);

    failWrite = false;
    h.click('[data-action="connect"]');
    await h.waitForState('ready');
    expect(saved.connection).toBe(CONNECTION_JSON);
  });

  it('ignores chrome.storage.local.set rejection in selectStatus without unhandled rejection and submits with the chosen status', async () => {
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      storageSet: async () => { throw new Error('status write error'); },
      send: async (url) => {
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        return jsonResponse({ outcome: 'created', document: sampleDocument({ status: 'draft' }), indexed: true });
      },
    });
    await h.mount();
    expect(h.state()).toBe('ready');

    h.click('[data-status="draft"]');
    await flushMicrotasks();
    expect(h.state()).toBe('ready');
    expect(h.root.querySelector('[data-status="draft"]')?.getAttribute('aria-checked')).toBe('true');

    h.click('[data-action="add"]');
    await h.waitForState('saved');
    const post = h.requests.find((entry) => entry.url.endsWith('/api/pages'));
    expect((post?.body as { status: string }).status).toBe('draft');
  });

  it('handles chrome.tabs.create rejection in openInApp, re-enables the button, and lets the user retry', async () => {
    let failCreate = true;
    const createSpy = vi.fn(async ({ url }: { url: string }) => {
      if (failCreate) throw new Error('tab creation blocked');
      return { id: 201, url };
    });
    const h = createHarness({
      stored: { connection: CONNECTION_JSON },
      tabsCreate: createSpy,
      send: async (url) => {
        if (String(url).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
        if (String(url).endsWith('/api/pages')) return jsonResponse({ outcome: 'created', document: sampleDocument(), indexed: true });
        return jsonResponse({ mode: 'url', documentId: 'web:doc-1', url: 'http://127.0.0.1:7175/documents/web%3Adoc-1' });
      },
    });
    await h.mount();
    h.click('[data-action="add"]');
    await h.waitForState('saved');

    h.click('[data-action="open"]');
    await eventually(() => {
      expect(h.alertText()).not.toBeNull();
      expect((h.root.querySelector('[data-action="open"]') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(h.state()).toBe('saved');

    failCreate = false;
    h.click('[data-action="open"]');
    await eventually(() => {
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(h.alertText()).toBeNull();
      expect((h.root.querySelector('[data-action="open"]') as HTMLButtonElement).disabled).toBe(false);
    });
  });
});

const POST_URL = 'https://x.com/lantern/status/2136990444549046272';
const SUMMARY = { id: '2136990444549046272', author: '燈籠魚筆記', opening: '第一則', imageCount: 2 };
const READ: PostReading = {
  outcome: 'read',
  post: {
    platform: 'x', id: SUMMARY.id, url: POST_URL, author: { name: SUMMARY.author, handle: 'lantern' }, publishedAt: null, title: null,
    parts: [{ text: '第一則' }], quote: null, replyTo: null, complete: false,
  },
};

interface SocialTab {
  url?: string;
  reader?: Partial<PageReader>;
  document?: Partial<SavedDocument>;
}

function socialHarness({ url = POST_URL, reader = {}, document = {} }: SocialTab) {
  const injectedFiles: string[] = [];
  vi.stubGlobal('document', { contentType: 'text/html', title: '頁面標題', querySelector: () => null, documentElement: { outerHTML: '<html>整頁</html>' } });
  vi.stubGlobal('location', { href: url });
  const harness = createHarness({
    stored: { connection: CONNECTION_JSON },
    tab: { id: 42, url },
    executeScript: async (injection) => {
      if ('files' in injection) {
        injectedFiles.push(...injection.files);
        vi.stubGlobal('xrCollectorPosts', { posts: async () => ({ posts: [SUMMARY], openedId: SUMMARY.id }), read: async () => READ, ...reader });
        return [];
      }
      return [{ result: await (injection.func as (...args: unknown[]) => Promise<never>)(...injection.args ?? []) }];
    },
    send: async (address) => {
      if (String(address).endsWith('/api/extension/check')) return jsonResponse({ appVersion: '0.1.0', vaultReady: true });
      return jsonResponse({ outcome: 'created', document: sampleDocument(document), indexed: true });
    },
  });
  const submissions = () => harness.requests.filter(({ method }) => method === 'POST').map(({ url: address, body }) => ({ path: new URL(address).pathname, body }));
  return { ...harness, injectedFiles, submissions };
}

describe('extension popup on a social site', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('shows the opened post, sends only what was read of it, and says when the text is incomplete', async () => {
    const h = socialHarness({ document: { id: 'x:1', contentExtent: 'partial' } });
    await h.mount();
    expect(h.state()).toBe('ready');
    expect(h.root.querySelector('.popup-page')?.textContent).toBe('燈籠魚筆記第一則2 張圖片');

    h.click('[data-status="draft"]');
    h.click('[data-action="add"]');
    await h.waitForState('saved');
    expect(h.submissions()).toEqual([{ path: '/api/posts', body: { ...READ.post, status: 'draft' } }]);
    expect(h.root.textContent).toContain('內文不完整');
  });

  it('says so when the page shows no opened post, without offering the whole page', async () => {
    const h = socialHarness({ url: 'https://www.threads.com/', reader: { posts: async () => ({ posts: [SUMMARY], openedId: null }) } });
    await h.mount();
    expect(h.state()).toBe('no_post');
    expect(h.root.querySelector('[data-action="add"]')).toBeNull();
  });

  it('sends nothing when the page moves to another post or goes away while being read', async () => {
    const gone = async () => { throw new Error('The tab was navigated.'); };
    for (const read of [async () => ({ outcome: 'moved' as const }), async () => ({ outcome: 'unreadable' as const }), gone]) {
      const h = socialHarness({ reader: { read } });
      await h.mount();
      h.click('[data-action="add"]');
      await h.waitForState('failed');
      expect(h.submissions()).toEqual([]);
      expect(h.alertText()).not.toBeNull();
      h.click('[data-action="retry-add"]');
      await h.waitForState('ready');
    }
  });

  it('stops waiting for the opened post when the page never answers', async () => {
    const limits: AbortController[] = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    const asked = deferred<void>();
    const h = socialHarness({ reader: { posts: () => { asked.resolve(); return new Promise(() => undefined); } } });
    const mounted = h.mount();
    await asked.promise;
    expect(h.state()).toBe('checking');
    for (const limit of limits) limit.abort();
    await mounted;
    expect(h.state()).toBe('no_post');
  });

  it('keeps sending the whole page on other hosts of the same companies and on sites without support', async () => {
    for (const url of ['https://help.x.com/rules', 'https://www.facebook.com/story']) {
      const h = socialHarness({ url });
      await h.mount();
      h.click('[data-action="add"]');
      await h.waitForState('saved');
      expect(h.injectedFiles).toEqual([]);
      expect(h.submissions()).toEqual([{ path: '/api/pages', body: { url, html: '<html>整頁</html>', title: '頁面標題', status: 'published' } }]);
    }
  });
});
