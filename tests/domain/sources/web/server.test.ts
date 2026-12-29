// Broken, the same article added twice with different tracking parameters is stored twice, or a page that
// declares another site's address as its canonical one takes over that site's saved article.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FetchedText } from '../../../../src/domain/content/index.js';
import { fetchPage, webDefinition, webPlugin } from '../../../../src/domain/sources/web/server.js';
import { navigationPage, paragraphsAbout, rss2, SyntheticFeeds, webArticle } from '../../../support/synthetic-feeds.js';

const key = (url: string) => webDefinition.urlCollection.parseItem(url).key;

describe('the key of a web page address', () => {
  it.each([
    ['tracking parameters', 'https://news.example/a?id=7&utm_source=x&utm_medium=social&fbclid=abc&gclid=def', 'https://news.example/a?id=7'],
    ['the fragment', 'https://news.example/a?id=7#comments', 'https://news.example/a?id=7'],
    ['the case of the host', 'https://NEWS.Example/a?id=7', 'https://news.example/a?id=7'],
    ['a default port written out', 'https://news.example:443/a?id=7', 'https://news.example/a?id=7'],
  ])('is the same when the addresses differ only in %s', (_difference, left, right) => {
    expect(key(left)).toBe(key(right));
  });

  it.each([
    ['the value of another parameter', 'https://news.example/a?id=7', 'https://news.example/a?id=8'],
    ['the path', 'https://news.example/a', 'https://news.example/b'],
    ['www., which stays part of the host', 'https://www.news.example/a', 'https://news.example/a'],
    ['the scheme', 'http://news.example/a', 'https://news.example/a'],
    ['a trailing slash, which a server may answer differently', 'https://news.example/a/', 'https://news.example/a'],
    ['the order of the other parameters, which a server may read differently', 'https://news.example/a?b=2&id=7', 'https://news.example/a?id=7&b=2'],
  ])('differs when the addresses differ in %s', (_difference, left, right) => {
    expect(key(left)).not.toBe(key(right));
  });

  it('is 16 hex characters and refuses an address that is not http or https', () => {
    expect(key('https://news.example/a')).toMatch(/^[0-9a-f]{16}$/u);
    expect(() => webDefinition.urlCollection.parseItem('ftp://news.example/a')).toThrow(expect.objectContaining({ code: 'unsupported_url' }));
    expect(() => webDefinition.urlCollection.parseItem('not an address')).toThrow(expect.objectContaining({ code: 'invalid_url' }));
  });
});

describe('the canonical address a page declares', () => {
  const FETCHED = 'https://www.news.example/story?id=7&ref=home';
  const pageDeclaring = (canonical: string) => webPlugin(async (url): Promise<FetchedText> => ({
    url, mediaType: 'text/html', text: webArticle({ title: '標題', canonical, paragraphs: paragraphsAbout('正文', 4) }),
  }));

  it.each([
    ['the same host', 'https://www.news.example/story?id=7', 'https://www.news.example/story?id=7'],
    ['the host without www.', 'https://news.example/story?id=7', 'https://news.example/story?id=7'],
    ['a relative address', '/story?id=7', 'https://www.news.example/story?id=7'],
    ['another host, which is not trusted', 'https://other.example/story?id=7', 'https://www.news.example/story?id=7&ref=home'],
    ['a subdomain of the host, which is not trusted', 'https://evil.news.example/story', 'https://www.news.example/story?id=7&ref=home'],
    ['a scheme other than http or https, which is not trusted', 'ftp://www.news.example/story', 'https://www.news.example/story?id=7&ref=home'],
    ['the site root for a page that is not the root, which is not trusted', 'https://www.news.example/', 'https://www.news.example/story?id=7&ref=home'],
  ])('settles the collected address for a canonical on %s', async (_case, canonical, expected) => {
    const plugin = pageDeclaring(canonical);
    const ref = webDefinition.urlCollection.parseItem(FETCHED);
    const preview = await plugin.urlCollection.previewItem!(ref, {});
    expect(preview).toMatchObject({ kind: 'item', ref: { url: expected, key: key(expected) } });
    expect((await plugin.urlCollection.captureItem(ref, {})).sourceUrl).toBe(expected);
  });

  it('normalizes a redirected fetched address without canonical so tracking parameters are stripped', async () => {
    const body = paragraphsAbout('轉址後的文章', 4);
    const plugin = webPlugin(async (): Promise<FetchedText> => ({
      url: 'https://news.example/redirected?id=7&utm_source=newsletter&fbclid=xyz#top',
      mediaType: 'text/html',
      text: webArticle({ title: '標題', paragraphs: body }),
    }));
    const ref = webDefinition.urlCollection.parseItem('https://news.example/short');
    expect((await plugin.urlCollection.captureItem(ref, {})).sourceUrl).toBe('https://news.example/redirected?id=7');
  });
});

describe('classifying web page failures', () => {
  let feeds: SyntheticFeeds;
  beforeAll(async () => { feeds = await SyntheticFeeds.start(); });
  afterAll(async () => { await feeds.close(); });

  it('classifies a 503 server error as network_error so the job manager retries it', async () => {
    feeds.set('/busy', { status: 503, body: 'busy' });
    const plugin = webPlugin((url, context) => fetchPage(url, context.signal));
    const ref = webDefinition.urlCollection.parseItem(feeds.url('/busy'));
    await expect(plugin.urlCollection.captureItem(ref, {})).rejects.toMatchObject({ code: 'network_error' });
    expect(webDefinition.urlCollection.classifyFailure({ code: 'network_error' })).toBe('retry_now');
    expect(webDefinition.failureLabels).toHaveProperty('network_error');
  });

  it.each([
    ['/missing', null, 'page_not_found'],
    ['/private', { status: 403, body: '<html><body>請登入</body></html>', contentType: 'text/html' }, 'page_refused'],
    ['/report.pdf', { body: '%PDF-1.4 合成', contentType: 'application/pdf' }, 'not_web_page'],
    ['/menu', { body: navigationPage('分類'), contentType: 'text/html' }, 'no_content'],
  ] as const)('classifies %s as %s with a failure label', async (pathname, route, expectedCode) => {
    if (route) feeds.set(pathname, route);
    const plugin = webPlugin((url, context) => fetchPage(url, context.signal));
    const ref = webDefinition.urlCollection.parseItem(feeds.url(pathname));
    await expect(plugin.urlCollection.captureItem(ref, {})).rejects.toMatchObject({ code: expectedCode });
    expect(webDefinition.failureLabels).toHaveProperty(expectedCode);
  });

  it('extracts title, publisher, publishedAt and body from an article page and treats an RSS feed URL as a subscription in previewItem', async () => {
    const publishedAt = new Date('2026-11-20T08:00:00.000Z');
    const story = paragraphsAbout('颱風', 4);
    feeds.set('/news/1', {
      body: webArticle({
        title: '【合成】颱風過境',
        siteName: '合成新聞',
        publishedAt,
        canonical: '/news/1',
        paragraphs: story,
      }),
      contentType: 'text/html; charset=utf-8',
    });
    feeds.set('/feed.xml', {
      body: rss2('【合成】合成新聞', [{ title: '文章一', guid: 'r1', link: '/news/1', publishedAt, summary: '摘要' }]),
      contentType: 'application/rss+xml; charset=utf-8',
    });
    const plugin = webPlugin((url, context) => fetchPage(url, context.signal));

    const articleRef = webDefinition.urlCollection.parseItem(feeds.url('/news/1'));
    const captured = await plugin.urlCollection.captureItem(articleRef, {});
    expect(captured).toMatchObject({
      key: articleRef.key,
      sourceUrl: feeds.url('/news/1'),
      title: '【合成】颱風過境',
      publisher: { id: '127.0.0.1', name: '合成新聞' },
      publishedAt: publishedAt.toISOString(),
      contentExtent: 'full',
      details: null,
    });
    expect(captured.bodyMarkdown.split('\n\n')).toEqual(expect.arrayContaining(story));

    const feedRef = webDefinition.urlCollection.parseItem(feeds.url('/feed.xml'));
    expect(await plugin.urlCollection.previewItem!(feedRef, {})).toEqual({ kind: 'subscription' });
  });
});

describe('capturing client-provided HTML', () => {
  const plugin = webPlugin(async () => { throw new Error('must not fetch'); });

  it('extracts provided HTML without fetching, uses canonical key and falls back to sanitized submitted title', async () => {
    const body = paragraphsAbout('登入後才能閱讀的專題文章內容', 4);
    const html = `<!doctype html><html><head><link rel="canonical" href="https://news.example/story"></head><body><article><script>alert(1)</script>${body.map((p) => `<p>${p}</p>`).join('')}</article></body></html>`;
    const captured = await plugin.urlCollection.captureProvidedHtml!({
      url: 'https://www.news.example/story?utm_source=x&ref=member#top',
      html,
      title: '會員限定\n---\r\n專題\t報導',
    });
    expect(captured.sourceUrl).toBe('https://news.example/story');
    expect(captured.key).toBe(key('https://news.example/story'));
    expect(captured.title).toBe('會員限定 --- 專題 報導');
    expect(captured.bodyMarkdown).not.toContain('alert(1)');
    expect(captured.bodyMarkdown).toContain('登入後才能閱讀的專題文章內容');
  });

  it('rejects untrusted cross-host or root canonicals and falls back to the normalized submitted URL', async () => {
    const body = paragraphsAbout('不被偽造頂替的文章', 4);
    const crossHost = webArticle({ title: '標題', canonical: 'https://victim.example/article', paragraphs: body });
    const capturedCross = await plugin.urlCollection.captureProvidedHtml!({
      url: 'https://attacker.example/fake?utm_source=ad',
      html: crossHost,
    });
    expect(capturedCross.sourceUrl).toBe('https://attacker.example/fake');
    expect(capturedCross.key).toBe(key('https://attacker.example/fake'));

    const siteRoot = webArticle({ title: '標題', canonical: 'https://news.example/', paragraphs: body });
    const capturedRoot = await plugin.urlCollection.captureProvidedHtml!({
      url: 'https://news.example/deep/article',
      html: siteRoot,
    });
    expect(capturedRoot.sourceUrl).toBe('https://news.example/deep/article');
    expect(capturedRoot.key).toBe(key('https://news.example/deep/article'));
  });

  it('rejects RSS XML and pages without article content', async () => {
    await expect(plugin.urlCollection.captureProvidedHtml!({
      url: 'https://news.example/feed',
      html: '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title></channel></rss>',
    })).rejects.toMatchObject({ code: 'not_web_page' });

    await expect(plugin.urlCollection.captureProvidedHtml!({
      url: 'https://news.example/login',
      html: '<!doctype html><html><head><title>登入</title></head><body><form><input name="user"></form></body></html>',
    })).rejects.toMatchObject({ code: 'no_content' });
  });
});
