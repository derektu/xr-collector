// Broken, a collected web page saves its navigation instead of the article, saves an empty document,
// or loses its title, site or publish time.
import { describe, expect, it } from 'vitest';
import { readArticle, readPageInfo } from '../../../src/domain/content/index.js';
import { jsonLdArticle, navigationPage, paragraphsAbout, webArticle } from '../../support/synthetic-feeds.js';

const URL = 'https://news.example/2026/11/story';

describe('reading the article of a web page', () => {
  it('takes the article body and its metadata from an ordinary page, leaving out navigation, aside and footer', async () => {
    const html = webArticle({
      title: '颱風過境', siteName: '合成新聞', publishedAt: new Date('2026-11-20T08:00:00Z'),
      canonical: '/2026/11/story', feeds: [{ href: '/feed.xml' }], paragraphs: paragraphsAbout('颱風', 4),
    });
    const article = await readArticle(html, URL);
    expect(article).toMatchObject({
      title: '颱風過境', siteName: '合成新聞', publishedAt: '2026-11-20T08:00:00.000Z',
      canonical: 'https://news.example/2026/11/story', feeds: ['https://news.example/feed.xml'],
    });
    expect(article.markdown.split('\n\n')).toEqual(expect.arrayContaining(paragraphsAbout('颱風', 4)));
    expect(article.markdown).not.toMatch(/首頁|熱門文章|合成網站/u);
  });

  it('keeps a long site name the page declares, and leaves it out of the title and the body', async () => {
    const html = webArticle({ title: '颱風過境', siteName: '自由時報電子報', paragraphs: paragraphsAbout('颱風', 4) });
    const article = await readArticle(html, URL);
    expect(article).toMatchObject({ title: '颱風過境', siteName: '自由時報電子報' });
    expect(article.markdown.split('\n\n')).toEqual(paragraphsAbout('颱風', 4));
  });

  it('finds a body split into nested divs, and takes the metadata from JSON-LD when the page has no meta tags', async () => {
    const html = jsonLdArticle({ headline: '只有 JSON-LD', publisher: '結構化日報', publishedAt: new Date('2026-11-21T01:00:00Z'), paragraphs: paragraphsAbout('結構', 4) });
    const article = await readArticle(html, URL);
    expect(article).toMatchObject({ title: '只有 JSON-LD', siteName: '結構化日報', publishedAt: '2026-11-21T01:00:00.000Z', canonical: null, feeds: [] });
    expect(article.markdown.split('\n\n')).toEqual(paragraphsAbout('結構', 4));
  });

  it('reports a page of navigation only, or with less text than an article, as having no article', async () => {
    await expect(readArticle(navigationPage('分類'), URL)).rejects.toMatchObject({ code: 'no_content' });
    const short = webArticle({ title: '短訊', paragraphs: ['只有一句話。'] });
    await expect(readArticle(short, URL)).rejects.toMatchObject({ code: 'no_content' });
  });

  it('reads a page that puts elements between </head> and <body> the way a browser does, as part of the body', async () => {
    const story = paragraphsAbout('夾層', 4).map((paragraph) => `<p>${paragraph}</p>`).join('');
    const html = '<!doctype html><html><head><meta charset="utf-8"><title>夾在中間</title></head>'
      + `<div class="ad">廣告</div><article>${story}</article><body><nav><a href="/">首頁</a></nav><footer>© 合成網站</footer></body></html>`;
    const article = await readArticle(html, URL);
    expect(article.markdown.split('\n\n')).toEqual(expect.arrayContaining(paragraphsAbout('夾層', 4)));
  });

  it('falls back to the JSON-LD articleBody when the readable body is empty, keeping its paragraphs', async () => {
    const data = { '@context': 'https://schema.org', '@graph': [
      { '@type': 'WebPage', name: '頁面' },
      { '@type': 'NewsArticle', headline: '腳本載入的文章', publisher: { '@type': 'Organization', name: '腳本日報' },
        datePublished: '2026-11-22T03:00:00Z', articleBody: paragraphsAbout('腳本', 4).join('\n') },
    ] };
    const html = '<!doctype html><html><head><title>載入中</title>'
      + `<script type="application/ld+json">${JSON.stringify(data)}</script></head>`
      + '<body><div id="app"></div></body></html>';
    const article = await readArticle(html, URL);
    expect(article).toMatchObject({ siteName: '腳本日報', publishedAt: '2026-11-22T03:00:00.000Z' });
    expect(article.markdown.split('\n\n')).toEqual(paragraphsAbout('腳本', 4));
  });

  it('reports no article when neither the readable body nor the JSON-LD articleBody is long enough', async () => {
    const data = { '@type': 'Article', headline: '短', articleBody: '只有一句。' };
    const html = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(data)}</script></head><body><div></div></body></html>`;
    await expect(readArticle(html, URL)).rejects.toMatchObject({ code: 'no_content' });
  });

  it('reports a page too deeply nested to read, in its markup or its JSON-LD, as having no article instead of failing the server', async () => {
    const nested = `<!doctype html><html><head><title>深</title></head><body>${'<div>'.repeat(20_000)}字${'</div>'.repeat(20_000)}</body></html>`;
    await expect(readArticle(nested, URL)).rejects.toMatchObject({ code: 'no_content' });
    await expect(readPageInfo(nested, URL)).rejects.toMatchObject({ code: 'no_content' });
    const data = `${'['.repeat(20_000)}{"@type":"Article"}${']'.repeat(20_000)}`;
    const linked = `<!doctype html><html><head><script type="application/ld+json">${data}</script></head><body><div></div></body></html>`;
    await expect(readPageInfo(linked, URL)).rejects.toMatchObject({ code: 'no_content' });
  });

  it.each([
    ['颱風過境 | 合成新聞', '合成新聞', '颱風過境'],
    ['颱風過境｜合成新聞', '合成新聞', '颱風過境'],
    ['颱風過境–合成新聞', '合成新聞', '颱風過境'],
    ['颱風過境 - News', 'News', '颱風過境'],
    ['News / 颱風過境', 'News', '颱風過境'],
    ['Taiwan Breaking-News', 'News', 'Taiwan Breaking-News'],
    ['Breaking/News', 'News', 'Breaking/News'],
  ])('reads the title %j of site %j as %j: ASCII - and / separate the site name only with spaces around them', async (pageTitle, site, title) => {
    const html = `<!doctype html><html><head><meta property="og:title" content="${pageTitle}"><meta property="og:site_name" content="${site}"></head><body><p>字</p></body></html>`;
    expect((await readPageInfo(html, URL)).title).toBe(title);
  });

  it('keeps a plain-text JSON-LD articleBody as written, including a < that is not a tag, and reads an HTML one as text', async () => {
    const lines = paragraphsAbout('比較', 4).map((line, index) => index === 0 ? `當 a<b 時，${line}` : line);
    const data = { '@type': 'Article', headline: '比較', articleBody: lines.join('\n') };
    const html = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(data)}</script></head><body><div></div></body></html>`;
    expect((await readArticle(html, URL)).markdown.split('\n\n')).toEqual(lines);
    const tagged = { '@type': 'Article', headline: '比較', articleBody: paragraphsAbout('比較', 4).map((line) => `<p>${line}</p>`).join('') };
    const fromHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(tagged)}</script></head><body><div></div></body></html>`;
    expect((await readArticle(fromHtml, URL)).markdown).not.toContain('<p>');
  });

  it('reads the title, canonical address and feeds of a page without requiring a body', async () => {
    expect(await readPageInfo(navigationPage('分類'), URL)).toMatchObject({ title: '分類', canonical: null, feeds: [] });
  });
});
