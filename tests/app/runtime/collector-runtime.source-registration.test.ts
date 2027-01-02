// Broken, a runtime runs jobs its Vault and HTTP API do not know, or two runtimes in one process answer from each other's source types.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourcePlugin } from '../../../src/shared/sources/source-contract.js';
import type { SourceRegistry } from '../../../src/shared/sources/source-registry.js';
import { sourceRegistry } from '../../../src/app/plugins/index.js';
import { startCollectorServer, type CollectorServer, type CollectorServerOptions } from '../../../src/transport/server/collector-server.js';
import { UnavailableTranscriptSearch } from '../../../src/domain/search/managed-transcript-search.js';
import { createFakePlugin, FAKE, FakeSource } from '../../support/fake-source-plugin.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { paragraphsAbout, rss2, SyntheticFeeds, webArticle } from '../../support/synthetic-feeds.js';
import { eventually } from '../../support/wait.js';
import { fetchFeed, rssPlugin } from '../../../src/domain/sources/rss/server.js';
import { fetchPage, webPlugin } from '../../../src/domain/sources/web/server.js';
import { productPlugins, youtubePlugins } from '../../support/youtube-sources.js';
import { recordingLog } from '../../support/log.js';
import { UNUSED_EXTENSION } from '../../support/extension.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temp(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-registration-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function options(sources: SourceRegistry, plugins: readonly SourcePlugin[]): Promise<CollectorServerOptions> {
  const root = await temp();
  return {
    profilePath: path.join(root, 'profile'), log: recordingLog(), sources, explicitVaultPath: path.join(root, 'vault'),
    workspace: {
      plugins, searchLexicon: 'unused', searchData: path.join(root, 'search'), catalogData: path.join(root, 'catalog'),
      exportFolder: path.join(root, 'exports'), backupFolder: path.join(root, 'backups'),
      createSearch: async () => ({ search: new UnavailableTranscriptSearch('test'), ready: async () => undefined, close: async () => undefined }),
    },
    agentSettingsFile: path.join(root, 'agent-settings.json'), skillPath: path.resolve('skills/xr-collector-agent'), ...UNUSED_EXTENSION, uiPort: 0,
  };
}

async function start(sources: SourceRegistry, plugins: readonly SourcePlugin[]): Promise<CollectorServer> {
  const runtime = await startCollectorServer(await options(sources, plugins));
  cleanups.push(() => runtime.close());
  return runtime;
}

describe('a runtime and its source types', () => {
  it('does not start with plugins other than its types, in their order, and opens nothing', async () => {
    const missing = await options(PRODUCT_SOURCES, youtubePlugins());
    await expect(startCollectorServer(missing)).rejects.toThrow('The plugins (youtube) are not the registered source types (youtube, note, file, x, threads, facebook, web, rss)');
    expect(await readdir(path.dirname(missing.profilePath))).toEqual([]);
    const reordered = await options(PRODUCT_SOURCES, [...productPlugins()].reverse());
    await expect(startCollectorServer(reordered)).rejects.toThrow('The plugins (rss, web, facebook, threads, x, file, note, youtube) are not the registered source types (youtube, note, file, x, threads, facebook, web, rss)');
  });

  it('runs beside a runtime of other types in the same process, each with its own', async () => {
    const product = await start(PRODUCT_SOURCES, productPlugins());
    const fake = await start(sourceRegistry([FAKE]), [createFakePlugin(FAKE, new FakeSource('fake'))]);
    const get = (runtime: CollectorServer, route: string) => fetch(`${runtime.listeners.ui.url}${route}`);
    const post = (runtime: CollectorServer, route: string, body: unknown) => fetch(`${runtime.listeners.ui.url}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const types = async (runtime: CollectorServer) =>
      ((await (await get(runtime, '/api/source-types')).json()) as { sourceTypes: { id: string }[] }).sourceTypes.map((type) => type.id);

    expect(await types(product)).toEqual(['youtube', 'note', 'file', 'x', 'threads', 'facebook', 'web', 'rss']);
    expect(await types(fake)).toEqual(['fake']);
    const subscriptionTypes = async (runtime: CollectorServer) =>
      ((await (await get(runtime, '/api/subscriptions')).json()) as { types: { type: string }[] }).types.map((entry) => entry.type);
    expect(await subscriptionTypes(product)).toEqual(['youtube', 'rss']);
    expect(await subscriptionTypes(fake)).toEqual(['fake']);

    const item = 'https://fake.example/item/one-1';
    expect((await post(fake, '/api/items', { url: item })).status).toBe(202);
    const asPage = await post(product, '/api/items', { url: item });
    expect(asPage.status).toBe(202);
    expect((await asPage.json()).job.kind).toBe('web.page');
    await eventually(async () => {
      const page = await (await get(fake, '/api/documents?sourceType=fake')).json() as { documents: { id: string }[] };
      expect(page.documents.map((document) => document.id)).toEqual(['fake:one-1']);
    });
    expect((await get(product, '/api/documents?sourceType=fake')).status).toBe(400);
    expect((await get(fake, '/api/documents?sourceType=youtube')).status).toBe(400);
    expect((await (await get(product, '/api/documents')).json()).documents).toEqual([]);
  });

  it('wires real web and rss plugins through runtime recognition and itemPreviewer on shared routes', async () => {
    const feeds = await SyntheticFeeds.start();
    cleanups.push(() => feeds.close());
    feeds.set('/feed.xml', { body: rss2('【合成】部落格', [{ title: '文章一', guid: '1', link: '/post', publishedAt: new Date('2026-11-01T00:00:00Z'), summary: '摘要' }]) });
    feeds.set('/post', {
      body: webArticle({ title: '【合成】文章', canonical: '/post', feeds: [{ href: '/feed.xml' }], paragraphs: paragraphsAbout('測試', 4) }),
      contentType: 'text/html; charset=utf-8',
    });
    const plugins = productPlugins().map((plugin) => (
      plugin.id === 'web' ? webPlugin((url, context) => fetchPage(url, context.signal))
        : plugin.id === 'rss' ? rssPlugin((url, context) => fetchFeed(url, context.signal))
          : plugin
    ));
    const runtime = await start(PRODUCT_SOURCES, plugins);
    const recognize = async (url: string, intent: 'collect' | 'subscribe') => {
      const response = await fetch(`${runtime.listeners.ui.url}/api/url-recognitions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, intent }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { recognition: unknown }).recognition;
    };

    expect(await recognize(feeds.url('/post'), 'collect')).toMatchObject({
      status: 'ready', sourceType: 'web', kind: 'page',
      target: { title: '【合成】文章', url: feeds.url('/post') },
      alternative: { intent: 'subscribe', sourceType: 'rss', kind: 'feed' },
    });
    expect(await recognize(feeds.url('/post'), 'subscribe')).toMatchObject({
      status: 'ready', sourceType: 'rss', kind: 'feed',
      target: { title: '【合成】部落格', url: feeds.url('/feed.xml') },
    });
  });
});
