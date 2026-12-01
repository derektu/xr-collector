// Broken, the same article added twice with different tracking parameters is stored twice, or a page that
// declares another site's address as its canonical one takes over that site's saved article.
import { describe, expect, it } from 'vitest';
import type { FetchedText } from '../../../../src/domain/content/index.js';
import { webDefinition, webPlugin } from '../../../../src/domain/sources/web/server.js';
import { paragraphsAbout, webArticle } from '../../../support/synthetic-feeds.js';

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
});
