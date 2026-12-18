// Broken, a page or feed in another charset is saved as garbled text.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it.each([
    [429, 'rate_limited'],
    [503, 'network_error'],
  ] as const)('cancels the response body before throwing on HTTP %i', async (status, code) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('retry later'));
      },
    });
    const cancelSpy = vi.spyOn(body, 'cancel');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'text/plain' } })));

    await expect(fetchText('https://example.test/feed', {
      userAgent: 'test',
      accept: '*/*',
      refused: () => new CollectorError('refused', 'refused'),
    })).rejects.toMatchObject({ code });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('releases the stream reader lock and cancels cleanly when the response exceeds the byte limit', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent >= 8) controller.close();
      },
    });
    const cancelResults: Array<'resolved' | 'rejected'> = [];
    const originalCancel = body.cancel.bind(body);
    vi.spyOn(body, 'cancel').mockImplementation(async (reason) => {
      try {
        await originalCancel(reason);
        cancelResults.push('resolved');
      } catch (error) {
        cancelResults.push('rejected');
        throw error;
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } })));

    const refusedReasons: string[] = [];
    await expect(fetchText('https://example.test/large', {
      userAgent: 'test',
      accept: '*/*',
      refused: (refusal) => {
        refusedReasons.push(refusal.reason);
        return new CollectorError('too_large', 'too large');
      },
    })).rejects.toMatchObject({ code: 'too_large' });

    expect(refusedReasons).toEqual(['too_large']);
    expect(body.locked).toBe(false);
    expect(cancelResults).toEqual(['resolved']);
  });
});
