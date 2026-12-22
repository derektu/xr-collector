// Broken, blank URL inputs resolve to the base page, disallowed protocols slip through feed and article parsers, or
// a credential in a URL's query or user info reaches stored diagnostics.
import { describe, expect, it } from 'vitest';
import { isHttpUrl, resolveUrl, trimUrlsToPath } from '../../../src/shared/lib/url.js';

describe('url helpers', () => {
  it('recognizes only http and https URLs', () => {
    expect(isHttpUrl(new URL('https://example.com'))).toBe(true);
    expect(isHttpUrl(new URL('http://example.com'))).toBe(true);
    expect(isHttpUrl(new URL('mailto:a@example.com'))).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });

  it('rejects whitespace-only inputs and enforces allowed protocols when resolving relative URLs', () => {
    expect(resolveUrl('   ', 'https://example.com/feed.xml', ['http:', 'https:'])).toBeNull();
    expect(resolveUrl('', 'https://example.com/feed.xml')).toBeNull();
    expect(resolveUrl(123, 'https://example.com/feed.xml')).toBeNull();
    expect(resolveUrl(' /posts/1 ', 'https://example.com/feed.xml', ['http:', 'https:'])).toBe('https://example.com/posts/1');
    expect(resolveUrl('javascript:alert(1)', 'https://example.com/', ['http:', 'https:'])).toBeNull();
    expect(resolveUrl('mailto:hi@example.com', 'https://example.com/', ['http:', 'https:', 'mailto:'])).toBe('mailto:hi@example.com');
  });

  it.each([
    ['drops the query and fragment', 'GET https://cdn.example.test/v/1.mp4?id=1&sig=s3cr3t#t=5 failed', 'GET https://cdn.example.test/v/1.mp4 failed'],
    ['drops user info and keeps the port', 'see http://user:pass@feeds.example.test:8080/private.xml?key=abc', 'see http://feeds.example.test:8080/private.xml'],
    ['stops at a quote or bracket', '"https://example.test/a?b=c" <https://example.test/d?e=f>', '"https://example.test/a" <https://example.test/d>'],
    ['trims every URL on every line', 'one https://a.test/?x=1\ntwo https://b.test/p?y=2', 'one https://a.test/\ntwo https://b.test/p'],
    ['keeps text without a URL', 'Authorization: Bearer abc ?key=value', 'Authorization: Bearer abc ?key=value'],
    ['leaves trailing punctuation and parentheses in the text', '(see https://a.test/p?x=1).', '(see https://a.test/p).'],
    ['keeps a closing parenthesis inside the path', 'https://a.test/wiki/Foo_(bar)?x=1', 'https://a.test/wiki/Foo_(bar)'],
    ['stops at full-width punctuation and text', '（https://a.test/p?x=1）下載失敗。https://b.test/?y=2。', '（https://a.test/p）下載失敗。https://b.test/。'],
    ['matches the scheme in any case', 'HTTPS://user@A.TEST/P?X=1', 'HTTPS://A.TEST/P'],
    ['keeps a long run of trailing punctuation as text', `https://a.test/p?x=1${'.'.repeat(50_000)}`, `https://a.test/p${'.'.repeat(50_000)}`],
  ])('trimUrlsToPath %s', (_case, text, expected) => {
    expect(trimUrlsToPath(text)).toBe(expected);
  });
});
