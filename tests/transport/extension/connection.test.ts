// Broken, the extension keeps an Agent key or an address off this computer, or shows the wrong next step
// when the App is closed or the key was reset.
import { describe, expect, it } from 'vitest';
import { checkConnection, parseConnection } from '../../../src/transport/extension/connection.js';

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

describe('the connection check', () => {
  const connection = { url: 'http://127.0.0.1:7222', token: KEY } as const;
  const answering = (status: number): typeof fetch => async () => new Response('{}', { status });

  it.each([
    ['the App answers', answering(200), 'connected'],
    ['the key was reset', answering(401), 'invalid'],
    ['something else holds the port', answering(404), 'not_running'],
    ['nothing listens', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, 'not_running'],
    ['no answer before the timeout', (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch, 'not_running'],
  ] as const)('reads %s', async (_case, send, expected) => {
    expect(await checkConnection(connection, send)).toBe(expected);
  });

  it('sends the key to the connection check on the pasted address and gives up after a timeout', async () => {
    const sent: { url: string; authorization: string | null; timed: boolean }[] = [];
    await checkConnection(connection, async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), timed: init?.signal instanceof AbortSignal });
      return new Response('{}');
    });
    expect(sent).toEqual([{ url: 'http://127.0.0.1:7222/api/extension/check', authorization: `Bearer ${KEY}`, timed: true }]);
  });
});
