// Broken, the add dialog or an Agent hands a web address to the wrong type, a collected page is saved in
// the wrong format, twice, or with no reason when it fails, or a Vault with web pages does not move to
// another computer intact.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { fetchFeed, rssPlugin, subscriptionId } from '../../../../src/domain/sources/rss/server.js';
import { fetchPage, webDefinition, webPlugin } from '../../../../src/domain/sources/web/server.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { SourcePlugin } from '../../../../src/shared/sources/source-contract.js';
import type { UrlRecognition } from '../../../../src/shared/sources/source-info-types.js';
import { createHttpApp } from '../../../../src/transport/server/app.js';
import { itemPreviewer } from '../../../../src/domain/sources/item-preview.js';
import { addMismatch } from '../../../../src/transport/web/adding/add-menu.js';
import { cleanUp, importFile, machine, open, seed, temp, type Machine } from '../../../support/exchange-fixtures.js';
import { PRODUCT_DECLARATIONS, PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { navigationPage, paragraphsAbout, rss2, SyntheticFeeds, webArticle } from '../../../support/synthetic-feeds.js';
import { youtubePlugins } from '../../../support/youtube-sources.js';
import { eventually } from '../../../support/wait.js';

let feeds: SyntheticFeeds;

const PUBLISHED = new Date('2026-11-20T08:00:00Z');
const STORY = paragraphsAbout('颱風', 4);

function servePages(): void {
  const story = (canonical: string) => webArticle({
    title: '【合成】颱風過境', siteName: '合成新聞', publishedAt: PUBLISHED, canonical, feeds: [{ href: '/feed.xml' }], paragraphs: STORY,
  });
  feeds.set('/news/1', { body: story('/news/1'), contentType: 'text/html; charset=utf-8' });
  feeds.set('/amp/news/1', { body: story('/news/1'), contentType: 'text/html; charset=utf-8' });
  feeds.set('/feed.xml', { body: rss2('【合成】合成新聞', [{ title: '【合成】RSS 文章', guid: 'r1', link: '/news/2', publishedAt: new Date(Date.now() - 3_600_000), content: '<p>RSS 全文</p>' }]) });
  feeds.set('/private', { status: 403, body: '<html><body>請登入</body></html>', contentType: 'text/html' });
  feeds.set('/report.pdf', { body: '%PDF-1.4 合成', contentType: 'application/pdf' });
  feeds.set('/menu', { body: navigationPage('分類'), contentType: 'text/html' });
  feeds.set('/busy', { status: 503, body: 'busy', contentType: 'text/html' });
}

async function world(at: Machine) {
  const plugins: SourcePlugin[] = [
    ...youtubePlugins(),
    webPlugin((url, context) => fetchPage(url, context.signal)),
    rssPlugin((url, context) => fetchFeed(url, context.signal)) as unknown as SourcePlugin,
  ];
  const workspace = await open(at, { plugins, jobRetry: { delaysMs: [0, 0] } });
  const app = await createHttpApp({
    sources: PRODUCT_SOURCES, collector: workspace.collector, jobs: workspace.jobs, previewItem: itemPreviewer(plugins), subscriptions: workspace.subscriptions.all(), schedule: workspace.schedule,
  });
  const send = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() };
  };
  const recognize = async (url: string, intent?: 'collect' | 'subscribe') =>
    (await send('POST', '/api/url-recognitions', { url, ...(intent ? { intent } : {}) })).body.recognition;
  const settled = async (id: string) => eventually(async () => {
    const { job } = (await send('GET', `/api/jobs/${id}`)).body;
    expect(job.state).toMatch(/^(completed|failed)$/u);
    return job;
  });
  const collect = async (url: string) => settled((await send('POST', '/api/items', { url })).body.job.id);
  return { workspace, send, recognize, settled, collect, close: () => app.close() };
}

const pathOf = (key: string) => `documents/web/${key}.md`;

async function frontmatter(vault: string, key: string): Promise<Record<string, unknown>> {
  const text = await readFile(path.join(vault, pathOf(key)), 'utf8');
  return parseYaml(text.split('---\n')[1]!) as Record<string, unknown>;
}

describe('adding a web page (#86)', () => {
  let root: string;
  let a: Machine;
  let w: Awaited<ReturnType<typeof world>>;
  let canonical: string;
  let key: string;
  let page: UrlRecognition;
  const pageReads = () => feeds.requests.get('/news/1') ?? 0;

  beforeAll(async () => {
    feeds = await SyntheticFeeds.start();
    servePages();
    root = await temp();
    a = await machine('A', root);
    await seed(a.vault);
    w = await world(a);
    canonical = feeds.url('/news/1');
    key = webDefinition.urlCollection.parseItem(canonical).key;
  });

  afterAll(async () => {
    await w.close();
    await cleanUp();
    await feeds.close();
  });

  it('hands an address to the type of the intent: the page to the web type when adding once, its feed to RSS when subscribing', async () => {
    page = await w.recognize(feeds.url('/news/1?utm_source=newsletter#top'), 'collect');
    expect(page).toMatchObject({
      status: 'ready', sourceType: 'web', kind: 'page', url: canonical,
      target: { id: key, title: '【合成】颱風過境', url: canonical },
      actions: [{ id: 'collect', primary: true, request: { method: 'POST', path: '/api/items', body: { url: canonical } } }],
      alternative: { intent: 'subscribe', sourceType: 'rss', kind: 'feed' },
    });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', page)).toBeNull();
    expect(await w.recognize(feeds.url('/news/1'))).toMatchObject({ sourceType: 'web', target: { id: key } });

    const feed = await w.recognize(feeds.url('/feed.xml'), 'collect');
    expect(feed).toMatchObject({ status: 'ready', sourceType: 'rss', kind: 'feed', target: { id: subscriptionId(feeds.url('/feed.xml')) } });
    expect(addMismatch(PRODUCT_DECLARATIONS, 'url', feed)).toMatchObject({ switchTo: 'rss-feed' });

    expect(await w.recognize('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'collect'))
      .toMatchObject({ status: 'ready', sourceType: 'youtube', kind: 'video', alternative: null });
    expect(await w.recognize(canonical, 'subscribe'))
      .toMatchObject({ status: 'ready', sourceType: 'rss', kind: 'feed', target: { url: feeds.url('/feed.xml') }, actions: [{ id: 'subscribe' }] });
  });

  it('saves the recognized page as documents/web/<key>.md with its metadata, reading it once', async () => {
    const readsBeforeCollect = pageReads();
    const collected = await w.collect(String(page.actions[0]!.request.body.url));
    expect(collected).toMatchObject({ kind: 'web.page', state: 'completed', result: { outcome: 'created', documentId: `web:${key}` } });
    expect(pageReads()).toBe(readsBeforeCollect + 1);
    expect(await frontmatter(a.vault, key)).toMatchObject({
      type: 'Article', title: '【合成】颱風過境', resource: canonical, status: 'published',
      collector: {
        id: `web:${key}`, source: 'web', source_id: key, publisher: '合成新聞', publisher_id: '127.0.0.1',
        published_at: PUBLISHED.toISOString(), content_extent: 'full',
      },
    });
    const document = (await w.send('GET', `/api/documents/${encodeURIComponent(`web:${key}`)}`)).body.document;
    expect(document.bodyMarkdown.split('\n\n')).toEqual(expect.arrayContaining(STORY));
  });

  it('answers the same page with tracking parameters or another address of the same canonical with the existing document, without reading it', async () => {
    const readsAfterCollect = pageReads();
    expect(await w.collect(feeds.url('/news/1?utm_source=x&fbclid=y&gclid=z#comments'))).toMatchObject({ state: 'completed', result: { outcome: 'existing', documentId: `web:${key}` } });
    const amp = await w.recognize(feeds.url('/amp/news/1'), 'collect');
    expect(amp).toMatchObject({ target: { id: key, url: canonical } });
    expect(await w.collect(amp.actions[0].request.body.url)).toMatchObject({ state: 'completed', result: { outcome: 'existing', documentId: `web:${key}` } });
    expect(pageReads()).toBe(readsAfterCollect);
  });

  it('collects a deleted page again when it is added explicitly', async () => {
    expect((await w.send('DELETE', `/api/documents/${encodeURIComponent(`web:${key}`)}`)).status).toBe(200);
    expect(await w.collect(canonical)).toMatchObject({ state: 'completed', result: { outcome: 'created', documentId: `web:${key}` } });
    expect((await w.send('GET', '/api/trash')).body.documents).toEqual([]);
  });

  it('fails each unreadable page with its own reason on the jobs page, retrying only a server error, and saves nothing', async () => {
    const failures = {
      '/missing': 'page_not_found', '/private': 'page_refused', '/report.pdf': 'not_web_page', '/menu': 'no_content', '/busy': 'network_error',
    };
    const failed = await Promise.all(Object.keys(failures).map((pathname) => w.collect(feeds.url(pathname))));
    expect(failed.map((job) => [job.state, job.error.code])).toEqual(Object.values(failures).map((code) => ['failed', code]));
    expect(feeds.requests.get('/busy')).toBe(3);
    const overview = (await w.send('GET', '/api/jobs/overview')).body.overview;
    expect(Object.fromEntries(overview.failed.map((entry: { url: string; error: { code: string } }) => [new URL(entry.url).pathname, entry.error.code])))
      .toEqual(failures);
    for (const code of Object.values(failures)) expect(webDefinition.failureLabels).toHaveProperty(code);
    const webDocuments = (await w.send('GET', '/api/documents?sourceType=web')).body.documents;
    expect(webDocuments.map((entry: { id: string }) => entry.id)).toEqual([`web:${key}`]);
  });

  it('moves a Vault with YouTube, RSS and web documents to another computer, the web document intact', async () => {
    const rss = (await w.send('POST', '/api/subscriptions', { url: feeds.url('/feed.xml') })).body.job;
    await w.settled((await w.settled(rss.id)).result.followUpJobId);
    await mkdir(a.exports, { recursive: true });
    const file = (await w.workspace.operations.exportTo(path.join(a.exports, 'three.zip'))).result!.exportPath!;
    const b = await machine('B', root);
    const other = await open(b);
    const { preview } = await importFile(other, file);
    expect(preview).toMatchObject({ merge: { documents: { added: 3 } } });
    const types = async (vault: string) => (await everyDocument(memoryCatalogVault(new VaultFileWriter(vault, PRODUCT_SOURCES)))).map((entry) => entry.sourceType).sort();
    expect(await types(b.vault)).toEqual(['rss', 'web', 'youtube']);
    expect(await readFile(path.join(b.vault, pathOf(key)), 'utf8')).toBe(await readFile(path.join(a.vault, pathOf(key)), 'utf8'));
  });
});
