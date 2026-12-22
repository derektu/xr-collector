// Broken, a write lands in the Vault while an import applies, or a route answers before a Vault is ready instead of saying it is not ready.
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { VaultOperationLock } from '../../../src/domain/vault/operation-lock.js';
import type { VaultOperations } from '../../../src/domain/vault/vault-operations.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { apiRoutes, appWithEveryRoute, createTestHttpApp, permissiveService, type ApiRoute } from '../../support/api-routes.js';

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

describe('Vault access declared by routes', () => {
  it('refuses Vault writes during an import while reads and device routes stay available, so the import never applies over a write', async () => {
    const lock = new VaultOperationLock({
      hold: async () => () => undefined,
      idle: async () => undefined,
      suspend: () => undefined,
    });
    const transfer = {
      enterWrite: () => lock.enterWrite(),
      status: () => ({ ...lock.status(), vaultPath: '/vault', relocationUnavailable: null }),
    } as unknown as VaultOperations;
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        transfer,
        documents: {
          listDocuments: async () => ({ documents: [], total: 0, nextOffset: null }),
          count: async () => 0,
          rescan: async () => undefined,
        } as never,
        search: {
          search: async () => ({ documents: [], total: 0, nextOffset: null }),
          status: () => ({ state: 'ready', indexedDocuments: 0 }),
          rebuild: async () => undefined,
        } as never,
        jobs: { list: () => ({ jobs: [], nextCursor: null }) } as never,
        activity: {
          query: async () => ({ events: [], nextCursor: null }),
          summary: async () => ({ entries: [], nextCursor: null }),
          group: async () => ({ group: { groupId: 'locked-group', count: 1 }, checks: [], nextCursor: null }),
          health: () => ({ state: 'ready' }),
        } as never,
      },
      device: {
        loginStartup: {
          status: async () => ({ supported: true, enabled: false, state: 'disabled', message: 'off' }),
          update: async (enabled) => ({ supported: true, enabled, state: enabled ? 'enabled' : 'disabled', message: 'ok' }),
        },
        agentConnection: {
          status: () => ({ state: 'available', activeUrl: 'http://127.0.0.1:7222', activePort: 7222, configured: { mode: 'auto' }, restartRequired: false, message: 'ok' }),
          connection: () => ({ url: 'http://127.0.0.1:7222', token: 'device-key' }),
          configure: async () => ({ state: 'available', activeUrl: 'http://127.0.0.1:7222', activePort: 7222, configured: { mode: 'auto' }, restartRequired: false, message: 'ok' }),
          resetKey: async () => ({ url: 'http://127.0.0.1:7222', token: 'next-key' }),
          download: async () => Buffer.from('zip'), authorize: () => true,
        },
      },
    });
    apps.push(app);
    const headers = {};
    let release!: () => void;
    let entered!: () => void;
    const bodyEntered = new Promise<void>((resolve) => { entered = resolve; });
    const work = lock.start({
      operation: 'preview',
      body: async () => {
        entered();
        await new Promise<void>((resolve) => { release = resolve; });
        return { value: undefined, message: 'done' };
      },
      failed: () => ({ message: 'failed' }),
    });
    await bodyEntered;

    for (const url of ['/api/documents', '/api/search', '/api/jobs', '/api/activity', '/api/activity?view=summary', '/api/activity/groups/locked-group', '/api/vault/status', '/api/health', '/api/device/login-startup',
      '/api/device/agent', '/api/device/agent/connection', '/api/device/agent/skill']) {
      expect((await app.inject({ method: 'GET', url, headers })).statusCode, url).toBe(200);
    }
    const loginStartup = await app.inject({ method: 'PUT', url: '/api/device/login-startup', headers, payload: { enabled: true } });
    expect(loginStartup.statusCode).toBe(200);
    expect(loginStartup.json()).toMatchObject({ loginStartup: { enabled: true } });
    expect((await app.inject({ method: 'PUT', url: '/api/device/agent/port', headers, payload: { mode: 'auto' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/device/agent/key/reset', headers })).statusCode).toBe(200);
    const rebuild = await app.inject({ method: 'POST', url: '/api/search/rebuild', headers });
    expect(rebuild.statusCode).toBe(409);
    expect(rebuild.json().error.code).toBe('vault_busy');

    release();
    await work;
    expect((await app.inject({ method: 'POST', url: '/api/search/rebuild', headers })).statusCode).toBe(200);
  });

  it('answers device routes before a Vault is ready and during an import, and refuses every other route until a Vault is ready', async () => {
    const lock = new VaultOperationLock({
      hold: async () => () => undefined,
      idle: async () => undefined,
      suspend: () => undefined,
    });
    let notReady: string | null = '尚未設定知識庫。';
    const app = await appWithEveryRoute({
      vault: {
        transfer: permissiveService({
          enterWrite: () => lock.enterWrite(),
          status: () => ({ ...lock.status(), vaultPath: '/vault', relocationUnavailable: null }),
        }),
      },
      device: { notReady: () => notReady },
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const send = async (route: ApiRoute): Promise<{ status: number; code: string | null }> => {
      const controller = new AbortController();
      const response = await fetch(`${base}${route.url.replace(/:(\w+)/gu, 'x')}`, {
        method: route.method,
        signal: controller.signal,
        ...(['POST', 'PUT', 'PATCH'].includes(route.method) ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      });
      if (response.headers.get('content-type')?.startsWith('application/json')) {
        const body = await response.json() as { error?: { code?: string } };
        return { status: response.status, code: body.error?.code ?? null };
      }
      controller.abort();
      return { status: response.status, code: null };
    };
    const routes = apiRoutes(app);
    const device = routes.filter((route) => DEVICE_ROUTES.includes(`${route.method} ${route.url}`));
    expect(device.map((route) => `${route.method} ${route.url}`).sort()).toEqual([...DEVICE_ROUTES].sort());

    for (const route of routes) {
      const answer = await send(route);
      const name = `${route.method} ${route.url}`;
      if (device.includes(route)) expect(answer.code, name).not.toBe('vault_not_ready');
      else expect(answer, name).toEqual({ status: 503, code: 'vault_not_ready' });
    }

    notReady = null;
    let release!: () => void;
    let entered!: () => void;
    const bodyEntered = new Promise<void>((resolve) => { entered = resolve; });
    const work = lock.start({
      operation: 'preview',
      body: async () => {
        entered();
        await new Promise<void>((resolve) => { release = resolve; });
        return { value: undefined, message: 'done' };
      },
      failed: () => ({ message: 'failed' }),
    });
    await bodyEntered;
    expect(await send({ method: 'POST', url: '/api/search/rebuild' })).toEqual({ status: 409, code: 'vault_busy' });
    for (const route of device) expect((await send(route)).code, `${route.method} ${route.url}`).not.toBe('vault_busy');
    release();
    await work;
  });

  it('releases each Vault write lock at most once across onSend, onResponse and onError', async () => {
    const releaseCounts: number[] = [];
    const transfer = {
      enterWrite: () => {
        const index = releaseCounts.push(0) - 1;
        return () => { releaseCounts[index] = releaseCounts[index]! + 1; };
      },
      status: () => ({ state: 'idle', vaultPath: '/vault', relocationUnavailable: null }),
    } as unknown as VaultOperations;
    let shouldFail = false;
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        transfer,
        search: {
          status: () => ({ state: 'ready', indexedDocuments: 0, lastRebuiltAt: null }),
          rebuild: async () => { if (shouldFail) throw new Error('rebuild boom'); },
        } as never,
      },
    });
    apps.push(app);

    expect((await app.inject({ method: 'POST', url: '/api/search/rebuild' })).statusCode).toBe(200);
    shouldFail = true;
    expect((await app.inject({ method: 'POST', url: '/api/search/rebuild' })).statusCode).toBe(500);
    expect(releaseCounts).toEqual([1, 1]);
  });
});

const DEVICE_ROUTES: readonly string[] = [
  'GET /api/events', 'GET /api/changes', 'GET /api/health', 'GET /api/pacing',
  'GET /api/vault/setup', 'POST /api/vault/setup', 'POST /api/vault/inspect', 'POST /api/vault/new/check',
  'POST /api/vault/package/describe', 'GET /api/vault/status',
  'GET /api/device/build-info', 'GET /api/device/notifications', 'PUT /api/device/notifications',
  'GET /api/device/updates', 'POST /api/device/updates/check', 'POST /api/device/updates/download',
  'POST /api/device/updates/apply', 'POST /api/device/updates/cancel',
  'GET /api/device/login-startup', 'PUT /api/device/login-startup',
  'GET /api/device/agent', 'GET /api/device/agent/connection', 'PUT /api/device/agent/port',
  'POST /api/device/agent/key/reset', 'GET /api/device/agent/skill', 'GET /api/device/logs', 'POST /api/device/log',
  'GET /api/device/extension', 'GET /api/device/extension/connection', 'POST /api/device/extension/key/reset',
  'GET /api/extension/check',
  'GET /api/jobs', 'GET /api/jobs/summary', 'GET /api/jobs/overview', 'GET /api/jobs/:id',
  'GET /api/activity', 'GET /api/activity/groups/:groupId',
];
