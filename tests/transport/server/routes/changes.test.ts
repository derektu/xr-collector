// Broken, HTTP responses drop XR-Revision, long-polling or SSE streams break or leak revisions on 401/403,
// or excess concurrent SSE streams exhaust server connections instead of returning too_many_streams.
import { request as httpRequest } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ChangeFeed } from '../../../../src/app/runtime/change-feed.js';
import { parseCursor, type Change } from '../../../../src/shared/api/changes.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { errorStatus } from '../../../../src/transport/server/error-status.js';
import { MAX_STREAMS, registerChangeRoutes } from '../../../../src/transport/server/routes/changes.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { createTestHttpApp, serviceStub, startTestServer } from '../../../support/api-routes.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { timersAfter } from '../../../support/timers.js';
import { eventually } from '../../../support/wait.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface StreamEvent { event: string; data: { revision: string; changes?: Change[] } }

async function openEvents(base: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events`, { headers, signal: controller.signal });
  const events: StreamEvent[] = [];
  if (response.ok) {
    void (async () => {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const field = (name: string) => block.split('\n').find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? null;
            const event = field('event');
            if (event) events.push({ event, data: JSON.parse(field('data')!) });
          }
        }
      } catch {}
    })();
  }
  const changes = () => events.filter((event) => event.event === 'change').flatMap((event) => event.data.changes!);
  return {
    response,
    next: (match: (event: StreamEvent) => boolean, label: string) => eventually(() => {
      const found = events.find(match);
      if (!found) throw new Error(`no event: ${label}`);
      return found;
    }),
    change: (match: (change: Change) => boolean, label: string) => eventually(() => {
      const found = changes().find(match);
      if (!found) throw new Error(`no change: ${label}`);
      return found;
    }),
    close: () => controller.abort(),
  };
}

const revisionNumber = (revision: string | null) => parseCursor(revision)!.number;

describe('change events HTTP contract', () => {
  it('names on every API response a revision its data is at least as new as', async () => {
    const changes = new ChangeFeed({ log: recordingLog() });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: { changes },
      vault: {
        schedule: serviceStub({
          getSchedule: async () => ({ enabled: true as const, lastCheck: null, nextCheck: null }),
          updateSchedule: async (input) => {
            changes.note({ kind: 'schedule' });
            return input.enabled
              ? { enabled: true as const, lastCheck: null, nextCheck: null }
              : { enabled: false as const, lastCheck: null };
          },
        }),
      },
    });
    cleanups.push(() => app.close());

    const before = changes.revision;
    const read = await app.inject({ method: 'GET', url: '/api/schedule' });
    expect(read.headers['xr-revision']).toBe(before);

    const write = await app.inject({ method: 'PUT', url: '/api/schedule', payload: { enabled: false } });
    expect(revisionNumber(String(write.headers['xr-revision']))).toBeGreaterThan(revisionNumber(before));
    expect(write.headers['xr-revision']).toBe(changes.revision);
    expect((await app.inject({ method: 'GET', url: '/api/schedule' })).headers['xr-revision']).toBe(changes.revision);
  });

  it('answers a waiting read with the next matching changes, or nothing once the wait ends', async () => {
    const timers: Array<{ ms: number; run: () => void }> = [];
    const changes = new ChangeFeed({ log: recordingLog() });
    const app = Fastify({ logger: false });
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof CollectorError) {
        void reply.status(errorStatus(PRODUCT_SOURCES, error.code)).send({ error: { code: error.code, message: error.message } });
        return;
      }
      throw error;
    });
    cleanups.push(() => app.close());
    registerChangeRoutes(app, changes, timersAfter((ms, run) => {
      const entry = { ms, run };
      timers.push(entry);
      return () => {
        const index = timers.indexOf(entry);
        if (index >= 0) timers.splice(index, 1);
      };
    }));

    const start0 = (await app.inject({ method: 'GET', url: '/api/changes' })).json();
    expect(start0).toEqual({ revision: expect.any(String), reset: false, batches: [] });
    const waiting = app.inject({ method: 'GET', url: `/api/changes?after=${start0.revision}&kind=schedule&wait=10` }).then((response) => response.json());
    await eventually(() => expect(timers).toHaveLength(1));
    expect(timers[0]!.ms).toBe(10_000);
    changes.note({ kind: 'schedule' });
    changes.flush();
    const answer = await waiting;
    expect(answer.reset).toBe(false);
    expect(answer.batches).toEqual([expect.objectContaining({ changes: [{ kind: 'schedule' }] })]);
    expect(timers).toHaveLength(0);

    const emptyRequest = app.inject({ method: 'GET', url: `/api/changes?after=${answer.revision}&kind=update&wait=1` }).then((response) => response.json());
    await eventually(() => expect(timers).toHaveLength(1));
    expect(timers[0]!.ms).toBe(1_000);
    timers[0]!.run();
    const empty = await emptyRequest;
    expect(empty).toMatchObject({ reset: false, batches: [] });

    expect((await app.inject({ method: 'GET', url: '/api/changes?after=nope' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/changes?after=${answer.revision}&kind=nope` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/changes?after=${answer.revision}&wait=0` })).statusCode).toBe(200);
    for (const invalidWait of ['wait=', 'wait=%20', 'wait=1.5', 'wait=-1', 'wait=61', 'wait=abc', 'wait=5&wait=5']) {
      const response = await app.inject({ method: 'GET', url: `/api/changes?after=${answer.revision}&${invalidWait}` });
      expect([response.statusCode, response.json().error.code], invalidWait).toEqual([400, 'invalid_request']);
    }
    expect((await app.inject({ method: 'GET', url: '/api/changes?after=ffffffff:1' })).json()).toMatchObject({ reset: true, batches: [] });
  });

  it('serves the SSE stream to an authorized Agent while not ready and withholds XR-Revision on 401 and 403', async () => {
    const changes = new ChangeFeed({ log: recordingLog() });
    const notReady = () => '尚未設定知識庫。';
    const agentServer = await startTestServer({
      sources: PRODUCT_SOURCES,
      vault: null,
      device: { changes, notReady },
      listener: { agentAuthorize: acceptsBearer('secret') },
      port: 0,
    });
    const uiServer = await startTestServer({
      sources: PRODUCT_SOURCES,
      vault: null,
      device: { changes, notReady },
      port: 0,
    });
    cleanups.push(() => agentServer.close(), () => uiServer.close());

    const refused = (await openEvents(agentServer.url)).response;
    expect([refused.status, refused.headers.get('XR-Revision')]).toEqual([401, null]);
    const refusedWrite = await fetch(`${agentServer.url}/api/subscriptions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect([refusedWrite.status, refusedWrite.headers.get('XR-Revision')]).toEqual([401, null]);

    const rebound = await new Promise<{ status: number; revision: unknown }>((resolve, reject) => {
      const request = httpRequest(`${uiServer.url}/api/events`, { headers: { host: `rebound.example:${uiServer.port}` } }, (response) => {
        resolve({ status: response.statusCode ?? 0, revision: response.headers['xr-revision'] ?? null });
        response.resume();
      });
      request.on('error', reject);
      request.end();
    });
    expect(rebound).toEqual({ status: 403, revision: null });

    const stream = await openEvents(agentServer.url, { authorization: 'Bearer secret' });
    cleanups.push(async () => { stream.close(); });
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    const hello = await stream.next((event) => event.event === 'hello', 'agent hello');
    expect(parseCursor(hello.data.revision)?.epoch).toBe(changes.epoch);

    changes.note({ kind: 'vault', scope: 'contents' });
    changes.flush();
    await stream.change((change) => change.kind === 'vault' && change.scope === 'contents', 'vault set up');
  });

  it('rejects a 17th concurrent SSE stream with too_many_streams and accepts a new one after a stream closes', async () => {
    const changes = new ChangeFeed({ log: recordingLog() });
    const app = Fastify({ logger: false });
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof CollectorError) {
        void reply.status(errorStatus(PRODUCT_SOURCES, error.code)).send({ error: { code: error.code, message: error.message } });
        return;
      }
      throw error;
    });
    registerChangeRoutes(app, changes);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const opened: Array<Awaited<ReturnType<typeof openEvents>>> = [];
    try {
      for (let index = 0; index < MAX_STREAMS; index += 1) {
        const stream = await openEvents(address);
        expect(stream.response.status).toBe(200);
        opened.push(stream);
        await stream.next((event) => event.event === 'hello', `hello ${index}`);
      }

      const overflow = await fetch(`${address}/api/events`);
      expect(overflow.status).toBe(503);
      expect(await overflow.json()).toMatchObject({ error: { code: 'too_many_streams' } });

      opened.pop()!.close();

      const replacement = await eventually(async () => {
        const candidate = await openEvents(address);
        if (candidate.response.status !== 200) {
          throw new Error(`expected 200 after closing a stream, got ${candidate.response.status}`);
        }
        return candidate;
      });
      opened.push(replacement);
      await replacement.next((event) => event.event === 'hello', 'replacement hello');

      const overflowAgain = await fetch(`${address}/api/events`);
      expect(overflowAgain.status).toBe(503);
      expect(await overflowAgain.json()).toMatchObject({ error: { code: 'too_many_streams' } });
    } finally {
      for (const stream of opened) stream.close();
      await app.close();
    }
  });
});
