// Broken, another browser extension or web page reads and writes the UI listener without a key, or the
// App's own page (packaged, or behind the Vite dev proxy) is refused.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestHttpApp, type TestHttpAppOverrides } from '../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { acceptsBearer } from '../../support/agent-access.js';

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function listening(options: TestHttpAppOverrides) {
  const app = await createTestHttpApp({ ...options, listener: { ...options.listener, allowedHosts: ['127.0.0.1'] } });
  apps.push(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as { port: number };
  return { app, host: `127.0.0.1:${port}` };
}

describe('the UI listener answers /api/ only for the App\'s own page and for tools outside a browser', () => {
  it.each([
    ['the packaged page, GET', { 'sec-fetch-site': 'same-origin' }, 200],
    ['the packaged page, POST', { 'sec-fetch-site': 'same-origin', origin: 'http://HOST' }, 200],
    ['the page behind the Vite dev proxy, whose Origin names the proxy', { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:7176' }, 200],
    ['a tool that sends neither header', {}, 200],
    ['a tool that sends its own origin', { origin: 'http://HOST' }, 200],
    ['a browser extension, GET', { 'sec-fetch-site': 'none' }, 403],
    ['a browser extension, POST', { 'sec-fetch-site': 'none', origin: 'chrome-extension://idbkhhmpekinoomhidobcjhcfcaihmaf' }, 403],
    ['another site', { 'sec-fetch-site': 'cross-site', origin: 'https://example.com' }, 403],
    ['another port of this computer', { 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:1' }, 403],
    ['an Origin without fetch metadata from elsewhere', { origin: 'chrome-extension://idbkhhmpekinoomhidobcjhcfcaihmaf' }, 403],
    ['a sandboxed page', { origin: 'null' }, 403],
  ])('%s', async (_case, headers, status) => {
    const { app, host } = await listening({ sources: PRODUCT_SOURCES });
    const sent = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value.replace('HOST', host)]));
    const response = await app.inject({ url: '/api/health', headers: { host, ...sent } });
    expect(response.statusCode).toBe(status);
    if (status === 403) expect(response.json().error.code).toBe('forbidden_origin');
  });

  it('refuses another page that percent-encodes the path, as the router decodes it before matching', async () => {
    const { app, host } = await listening({ sources: PRODUCT_SOURCES });
    const response = await app.inject({ url: '/%61pi/health', headers: { host, 'sec-fetch-site': 'cross-site', origin: 'https://example.com' } });
    expect(response.statusCode).toBe(403);
  });

  it('leaves the Agent listener to its key, so an extension holding the key gets through', async () => {
    const { app, host } = await listening({ sources: PRODUCT_SOURCES, listener: { agentAuthorize: acceptsBearer('secret') } });
    const response = await app.inject({ url: '/api/health', headers: { host, 'sec-fetch-site': 'none', authorization: 'Bearer secret' } });
    expect(response.statusCode).toBe(200);
  });
});
