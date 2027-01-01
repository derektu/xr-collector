// Broken, unexpected errors leak request queries into the log, empty or invalid JSON bodies return 500,
// security headers drop off responses, the server answers another host, vault: null exposes Vault routes,
// or jobs/items/submissions routes mis-map request validation and status codes.
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { CollectionJobs } from '../../../src/transport/server/routes/jobs.js';
import { createTestHttpApp, serviceStub, startTestServer } from '../../support/api-routes.js';
import { recordingLog, type RecordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { subscriptionCollection, subscriptionRegistry } from '../../support/subscription-collection.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubJob = (id: string, kind = 'youtube.video'): JobView => ({
  id, kind, state: 'queued', phase: null, vaultPath: '/vault', vaultId: 'vault-id', parentId: null,
  source: { type: 'youtube', id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: null, publisher: null },
  createdAt: '2026-09-17T00:00:00.000Z', startedAt: null, finishedAt: null, updatedAt: '2026-09-17T00:00:00.000Z',
  progress: null, scope: null, publishedNotBefore: null, documentStatus: null, items: null, result: null, error: null,
  retry: null, wait: null, recovery: null, retryOf: null, dismissedAt: null, retriedBy: null,
});

describe('HTTP app', () => {
  it.each<[string, (log: RecordingLog) => Promise<FastifyInstance>, string, string]>([
    ['a matched route, by its pattern', async (log) => {
      const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, device: { log } });
      app.get('/api/test/:id', async () => { throw new Error('disk failure'); });
      return app;
    }, '/api/test/abc?key=s3cr3t', 'Unexpected error answering GET /api/test/:id'],
    ['a request no route matched, by its path', (log) => createTestHttpApp({
      sources: PRODUCT_SOURCES, device: { log, notReady: () => { throw new Error('disk failure'); } },
    }), '/api/no-such-route?key=s3cr3t', 'Unexpected error answering GET /api/no-such-route'],
  ])('records an unexpected error on %s without the query, and answers 500 internal_error', async (_case, start, url, message) => {
    const log = recordingLog();
    const app = await start(log);
    cleanups.push(() => app.close());

    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe('internal_error');
    expect(log.records).toEqual([expect.objectContaining({
      level: 'error', source: 'server', message, error: expect.objectContaining({ message: 'disk failure' }),
    })]);
  });

  it('answers 400 invalid_request to an empty or unparsable JSON body across routes', async () => {
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        schedule: serviceStub({ runNow: async () => { throw new Error('disk failure'); } }),
      },
    });
    cleanups.push(() => app.close());
    const send = async (method: 'POST' | 'PUT', url: string, payload: string) => {
      const response = await app.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });
      return [response.statusCode, response.json().error];
    };

    for (const [method, url] of [['POST', '/api/items'], ['POST', '/api/subscriptions'], ['PUT', '/api/schedule']] as const) {
      expect(await send(method, url, ''), `${method} ${url} empty`).toEqual([
        400, { code: 'invalid_request', message: '請求宣告為 JSON，但內容是空的。' },
      ]);
      expect(await send(method, url, '{"enabled":'), `${method} ${url} invalid`).toEqual([
        400, { code: 'invalid_request', message: '請求內容不是有效的 JSON。' },
      ]);
    }
    expect(await send('POST', '/api/subscription-checks', '{}')).toEqual([
      500, { code: 'internal_error', message: '發生未預期的錯誤。' },
    ]);
  });

  it('omits Vault business routes when vault services are null while keeping device routes available', async () => {
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: null });
    cleanups.push(() => app.close());

    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    for (const response of [
      await app.inject({ method: 'GET', url: '/api/documents' }),
      await app.inject({ method: 'GET', url: '/api/trash' }),
      await app.inject({ method: 'GET', url: '/api/jobs' }),
      await app.inject({ method: 'GET', url: '/api/search/status' }),
      await app.inject({ method: 'POST', url: '/api/pages', payload: { url: 'https://example.com/a', html: '<p>x</p>' } }),
    ]) {
      expect([response.statusCode, response.json().error.code]).toEqual([404, 'not_found']);
    }
  });

  it('maps /api/items, /api/submissions and /api/jobs requests to 202, 400, 404 and 500 without starting work on malformed input', async () => {
    const submitItem = vi.fn(async (_type: string, url: string) => {
      if (url.includes('writefail01')) throw new CollectorError('jobs_write_failed', '寫入失敗。');
      if (url === '@channel') throw new CollectorError('invalid_url', '請貼上單支影片網址。');
      return { job: stubJob('job-item'), deduplicated: false };
    });
    const addSubscription = vi.fn(async () => ({ job: stubJob('job-sub', 'youtube.channel-add'), deduplicated: false }));
    const list = vi.fn(() => ({ jobs: [stubJob('job-item')], nextCursor: null }));
    const get = vi.fn((id: string) => {
      if (id === 'job-item') return stubJob('job-item');
      throw new CollectorError('job_not_found', '找不到工作。');
    });
    const jobs = serviceStub<CollectionJobs>({ submitItem, list, get });
    const subscriptions = subscriptionRegistry([subscriptionCollection('youtube', { add: addSubscription })]);
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { jobs, subscriptions } });
    cleanups.push(() => app.close());

    const acceptedItem = await app.inject({ method: 'POST', url: '/api/items', payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
    expect(acceptedItem.statusCode).toBe(202);
    expect(acceptedItem.json()).toMatchObject({ deduplicated: false, job: { id: 'job-item' } });

    const submittedChannel = await app.inject({ method: 'POST', url: '/api/submissions', payload: { url: '@http-channel' } });
    expect(submittedChannel.statusCode).toBe(202);
    expect(submittedChannel.json()).toMatchObject({ job: { id: 'job-sub', kind: 'youtube.channel-add' } });

    const listed = await app.inject({ method: 'GET', url: '/api/jobs?state=all&limit=5' });
    expect(listed.statusCode).toBe(200);
    expect(list).toHaveBeenCalledWith({ state: 'all', limit: 5 });

    const listedActive = await app.inject({ method: 'GET', url: '/api/jobs?state=active' });
    expect(listedActive.statusCode).toBe(200);
    expect(list).toHaveBeenLastCalledWith({ state: 'active', limit: 20 });

    const fetched = await app.inject({ method: 'GET', url: '/api/jobs/job-item' });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().job.id).toBe('job-item');

    const missing = await app.inject({ method: 'GET', url: '/api/jobs/unknown' });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'job_not_found']);

    const writeFailed = await app.inject({ method: 'POST', url: '/api/items', payload: { url: 'https://www.youtube.com/watch?v=writefail01' } });
    expect([writeFailed.statusCode, writeFailed.json().error.code]).toEqual([500, 'jobs_write_failed']);

    const channelAsVideo = await app.inject({ method: 'POST', url: '/api/items', payload: { url: '@channel' } });
    expect([channelAsVideo.statusCode, channelAsVideo.json().error.code]).toEqual([400, 'invalid_url']);

    const callsBeforeInvalid = submitItem.mock.calls.length + addSubscription.mock.calls.length;
    const empty = await app.inject({ method: 'POST', url: '/api/items', payload: {} });
    expect([empty.statusCode, empty.json().error.code]).toEqual([400, 'invalid_request']);
    const notAUrl = await app.inject({ method: 'POST', url: '/api/items', payload: { url: 'not a url' } });
    expect([notAUrl.statusCode, notAUrl.json().error.code]).toEqual([400, 'invalid_url']);
    const playlist = await app.inject({ method: 'POST', url: '/api/submissions', payload: { url: 'https://www.youtube.com/playlist?list=PL123' } });
    expect([playlist.statusCode, playlist.json().error.code]).toEqual([400, 'unsupported_url']);
    for (const query of ['state=done', 'cursor=', `cursor=${'a'.repeat(501)}`, 'cursor=a&cursor=b', 'unknown=1', '=1', 'state=all&offset=1']) {
      const response = await app.inject({ method: 'GET', url: `/api/jobs?${query}` });
      expect([response.statusCode, response.json().error.code], query).toEqual([400, 'invalid_request']);
    }
    expect(submitItem.mock.calls.length + addSubscription.mock.calls.length).toBe(callsBeforeInvalid);
  });
});

describe('Host header', () => {
  it('answers only requests addressed to the server by its loopback name and port', async () => {
    const server = await startTestServer({ sources: PRODUCT_SOURCES, port: 0 });
    cleanups.push(() => server.close());

    const get = (host: string) => server.app.inject({ method: 'GET', url: '/api/health', headers: { host } });
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `LOCALHOST:${server.port}`]) {
      expect((await get(host)).statusCode, host).toBe(200);
    }
    for (const host of [`evil.example:${server.port}`, '127.0.0.1:1', '127.0.0.1', `127.0.0.1.evil.example:${server.port}`]) {
      const response = await get(host);
      expect(response.statusCode, host).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'forbidden_host' } });
    }
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
  });
});

describe('Security headers', () => {
  const EXPECTED_CSP = "default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'";

  it('sets Cache-Control, X-Content-Type-Options, and Content-Security-Policy on both success and error responses', async () => {
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, device: { log: recordingLog() } });
    app.get('/api/test/boom', async () => { throw new Error('boom'); });
    cleanups.push(() => app.close());

    const responses = [
      await app.inject({ method: 'GET', url: '/api/health' }),
      await app.inject({ method: 'GET', url: '/api/no-such-route' }),
      await app.inject({ method: 'GET', url: '/api/search?q=x&publishedFrom=invalid' }),
      await app.inject({ method: 'GET', url: '/api/test/boom' }),
    ];
    expect(responses.map((res) => res.statusCode)).toEqual([200, 404, 400, 500]);
    for (const response of responses) {
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-security-policy']).toBe(EXPECTED_CSP);
    }
  });
});
