// Broken, a page or feed in another charset is saved as garbled text.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { fetchText } from '../../../src/domain/content/index.js';
import { SyntheticFeeds } from '../../support/synthetic-feeds.js';

let site: SyntheticFeeds;
const servers: Server[] = [];
beforeEach(async () => { site = await SyntheticFeeds.start(); });
afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await site.close();
});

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

  it('falls back to UTF-8 when Content-Type or document markup declares an unrecognized charset', async () => {
    site.set('/unknown-header', {
      body: '中文測試',
      contentType: 'text/html; charset=bogus-charset-xyz',
    });
    site.set('/unknown-xml', {
      body: '<?xml version="1.0" encoding="bogus-charset-xyz"?><root>中文測試</root>',
      contentType: 'application/xml',
    });
    site.set('/unknown-meta', {
      body: '<html><head><meta charset="bogus-charset-xyz"></head><body>中文測試</body></html>',
      contentType: 'text/html',
    });

    expect(await read('/unknown-header')).toBe('中文測試');
    expect(await read('/unknown-xml')).toContain('中文測試');
    expect(await read('/unknown-meta')).toContain('中文測試');
  });

  it('aborts an in-flight HTTP request before headers arrive, rethrows the abort reason, and closes the server request', async () => {
    let resolveRequestReceived!: () => void;
    const requestReceived = new Promise<void>((resolve) => { resolveRequestReceived = resolve; });
    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>((resolve) => { resolveServerClosed = resolve; });

    const server = createServer((req, res) => {
      resolveRequestReceived();
      req.once('close', () => {
        if (!res.writableEnded) res.end();
        resolveServerClosed();
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const controller = new AbortController();
    const abortReason = new Error('user aborted request');
    const pending = fetchText(`http://127.0.0.1:${port}/pending`, {
      userAgent: 'test',
      accept: '*/*',
      signal: controller.signal,
      refused: () => new CollectorError('refused', 'refused'),
    });

    await requestReceived;
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
    await serverClosed;
  });

  it('releases the stream reader lock and rethrows the abort reason when a ReadableStream aborts mid-read', async () => {
    let resolveSecondPull!: () => void;
    const secondPull = new Promise<void>((resolve) => { resolveSecondPull = resolve; });
    let pulls = 0;
    let body!: ReadableStream<Uint8Array>;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const fetchSignal = init?.signal;
      body = new ReadableStream<Uint8Array>({
        pull(streamController) {
          pulls += 1;
          if (pulls === 1) {
            streamController.enqueue(new TextEncoder().encode('part-1'));
            return;
          }
          resolveSecondPull();
          fetchSignal?.addEventListener('abort', () => {
            streamController.error(fetchSignal.reason);
          }, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }));

    const controller = new AbortController();
    const abortReason = new Error('stream aborted mid-body');
    const pending = fetchText('https://example.test/chunked', {
      userAgent: 'test',
      accept: '*/*',
      signal: controller.signal,
      refused: () => new CollectorError('refused', 'refused'),
    });

    await secondPull;
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
    expect(body.locked).toBe(false);
  });
});
