// Broken, blank URL inputs resolve to the base page or disallowed protocols slip through feed and article parsers.
import { describe, expect, it } from 'vitest';
import { isHttpUrl, resolveUrl } from '../../../src/shared/lib/url.js';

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
});
