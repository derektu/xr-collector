// Broken, a page or feed in another charset is saved as garbled text.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { fetchText } from '../../../src/domain/content/index.js';
import { SyntheticFeeds } from '../../support/synthetic-feeds.js';

let site: SyntheticFeeds;
beforeEach(async () => { site = await SyntheticFeeds.start(); });
afterEach(async () => { await site.close(); });

const read = async (pathname: string) => (await fetchText(site.url(pathname), {
  userAgent: 'test', accept: '*/*', refused: () => new CollectorError('refused', 'refused'),
})).text;

describe('reading text over HTTP', () => {
  it('decodes the charset the response or the document declares, and UTF-8 when neither does', async () => {
    const big5 = new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5]);
    site.set('/header', { body: big5, contentType: 'application/rss+xml; charset=big5' });
    site.set('/declared', { body: new Uint8Array([...new TextEncoder().encode('<?xml version="1.0" encoding="big5"?>'), ...big5]), contentType: 'application/xml' });
    site.set('/meta', { body: new Uint8Array([...new TextEncoder().encode('<html><head><meta charset="big5"></head>'), ...big5]), contentType: 'text/html' });
    site.set('/plain', { body: '中文', contentType: 'text/plain' });
    expect(await read('/header')).toBe('中文');
    expect(await read('/declared')).toContain('中文');
    expect(await read('/meta')).toContain('中文');
    expect(await read('/plain')).toBe('中文');
  });
});
