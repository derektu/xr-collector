// Broken, the extension keeps an Agent key or an address off this computer, sends unsupported URLs, or
// shows the wrong next step when the App is closed, the Vault is unavailable, the key was reset, or a page fails.
import { describe, expect, it } from 'vitest';
import { checkConnection, isSupportedPageUrl, openDocument, parseConnection, submitPage } from '../../../src/transport/extension/connection.js';

const KEY: `xr-extension-${string}` = `xr-extension-${'a'.repeat(64)}`;

describe('pasted connection data', () => {
  it.each([
    ['the copied JSON', JSON.stringify({ url: 'http://127.0.0.1:7222', token: KEY }), { url: 'http://127.0.0.1:7222', token: KEY }],
    ['a trailing slash on the address', JSON.stringify({ url: 'http://127.0.0.1:7222/', token: KEY }), { url: 'http://127.0.0.1:7222', token: KEY }],
    ['an Agent key, which would hand the extension every route', JSON.stringify({ url: 'http://127.0.0.1:7222', token: 'a'.repeat(64) }), null],
    ['the prefix alone', JSON.stringify({ url: 'http://127.0.0.1:7222', token: 'xr-extension-' }), null],
    ['localhost, which the server does not listen on', JSON.stringify({ url: 'http://localhost:7222', token: KEY }), null],
    ['another computer', JSON.stringify({ url: 'http://192.168.1.2:7222', token: KEY }), null],
    ['https', JSON.stringify({ url: 'https://127.0.0.1:7222', token: KEY }), null],
    ['no port', JSON.stringify({ url: 'http://127.0.0.1', token: KEY }), null],
    ['a path', JSON.stringify({ url: 'http://127.0.0.1:7222/api', token: KEY }), null],
    ['text that is not JSON', 'hello', null],
    ['JSON without fields', '{}', null],
  ])('%s', (_case, text, expected) => {
    expect(parseConnection(text)).toEqual(expected);
  });
});

describe('supported page URLs', () => {
  it.each([
    ['https page', 'https://news.example.com/story', true],
    ['http page', 'http://127.0.0.1:8080/article', true],
    ['chrome internal page', 'chrome://extensions', false],
    ['edge internal page', 'edge://settings', false],
    ['about page', 'about:blank', false],
    ['extension page', 'chrome-extension://idbkhhmpekinoomhidobcjhcfcaihmaf/popup.html', false],
    ['file URL', 'file:///Users/test/doc.html', false],
    ['missing URL', undefined, false],
    ['invalid URL', 'not a url', false],
  ])('%s', (_case, url, expected) => {
    expect(isSupportedPageUrl(url)).toBe(expected);
  });
});

describe('the connection check', () => {
  const connection = { url: 'http://127.0.0.1:7222', token: KEY } as const;
  const answering = (status: number, body: unknown = { appVersion: '0.1.0', vaultReady: true }): typeof fetch =>
    async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it.each([
    ['the App answers with a ready Vault', answering(200, { appVersion: '0.1.0', vaultReady: true }), { state: 'connected' }],
    ['the Vault is not ready', answering(200, { appVersion: '0.1.0', vaultReady: false, vaultMessage: '尚未設定知識庫。' }), { state: 'vault_unavailable', message: '尚未設定知識庫。' }],
    ['the Vault is not ready without a message', answering(200, { appVersion: '0.1.0', vaultReady: false, vaultMessage: '   ' }), { state: 'vault_unavailable', message: '知識庫目前無法使用。' }],
    ['the key was reset', answering(401), { state: 'invalid' }],
    ['something else holds the port', answering(404), { state: 'not_running' }],
    ['something else returns unrelated JSON', answering(200, { hello: 'world' }), { state: 'not_running' }],
    ['nothing listens', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, { state: 'not_running' }],
    ['no answer before the timeout', (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch, { state: 'not_running' }],
  ] as const)('reads %s', async (_case, send, expected) => {
    expect(await checkConnection(connection, send)).toEqual(expected);
  });

  it('sends the key to the connection check on the pasted address and gives up after a timeout', async () => {
    const sent: { url: string; authorization: string | null; timed: boolean }[] = [];
    await checkConnection(connection, async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), timed: init?.signal instanceof AbortSignal });
      return new Response(JSON.stringify({ appVersion: '0.1.0', vaultReady: true }));
    });
    expect(sent).toEqual([{ url: 'http://127.0.0.1:7222/api/extension/check', authorization: `Bearer ${KEY}`, timed: true }]);
  });
});

describe('submitting pages and opening documents', () => {
  const connection = { url: 'http://127.0.0.1:7222', token: KEY } as const;
  const page = { url: 'https://news.example/story', html: '<html><body>text</body></html>', title: '標題', status: 'draft' as const };
  const answering = (status: number, body: unknown): typeof fetch =>
    async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('posts the page payload with Bearer auth and returns the parsed outcome', async () => {
    const sent: { url: string; method: string | undefined; authorization: string | null; body: unknown }[] = [];
    const result = await submitPage(connection, page, async (url, init) => {
      sent.push({
        url: String(url),
        method: init?.method,
        authorization: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({ outcome: 'queued', job: { id: 'j1' }, deduplicated: false }), { status: 200 });
    });
    expect(sent).toEqual([{ url: 'http://127.0.0.1:7222/api/pages', method: 'POST', authorization: `Bearer ${KEY}`, body: page }]);
    expect(result).toEqual({ kind: 'ok', data: { outcome: 'queued', job: { id: 'j1' }, deduplicated: false } });
  });

  it.each([
    ['401 unauthorized', answering(401, { error: { code: 'unauthorized', message: 'bad key' } }), { kind: 'invalid' }],
    ['503 vault_not_ready', answering(503, { error: { code: 'vault_not_ready', message: '尚未設定知識庫。' } }), { kind: 'vault_unavailable', message: '尚未設定知識庫。' }],
    ['409 vault_busy', answering(409, { error: { code: 'vault_busy', message: '正在匯入。' } }), { kind: 'vault_unavailable', message: '正在匯入。' }],
    ['413 payload too large', answering(413, { error: { code: 'invalid_request', message: '請求內容過大。' } }), { kind: 'failed', message: '請求內容過大。' }],
    ['422 no_content', answering(422, { error: { code: 'no_content', message: '這個網頁找不到正文。' } }), { kind: 'failed', message: '這個網頁找不到正文。' }],
    ['network failure', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, { kind: 'not_running' }],
  ] as const)('maps %s from POST /api/pages', async (_case, send, expected) => {
    expect(await submitPage(connection, page, send)).toEqual(expected);
  });

  it('URL-encodes the document ID when calling POST /api/documents/:id/open without a JSON body', async () => {
    const sent: { url: string; method: string | undefined; contentType: string | null; body: unknown }[] = [];
    const result = await openDocument(connection, 'web:0123456789abcdef', async (url, init) => {
      sent.push({
        url: String(url),
        method: init?.method,
        contentType: new Headers(init?.headers).get('content-type'),
        body: init?.body,
      });
      return new Response(JSON.stringify({ mode: 'url', documentId: 'web:0123456789abcdef', url: 'http://127.0.0.1:7175/documents/web%3A0123456789abcdef' }), { status: 200 });
    });
    expect(sent).toEqual([{
      url: 'http://127.0.0.1:7222/api/documents/web%3A0123456789abcdef/open',
      method: 'POST',
      contentType: null,
      body: undefined,
    }]);
    expect(result).toEqual({
      kind: 'ok',
      data: { mode: 'url', documentId: 'web:0123456789abcdef', url: 'http://127.0.0.1:7175/documents/web%3A0123456789abcdef' },
    });
  });
});
