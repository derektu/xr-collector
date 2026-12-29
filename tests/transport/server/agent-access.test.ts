// Broken, a caller without the Agent key reaches the data, an Agent loses its key or port across restarts,
// Agent route validation or Skill download breaks, or an Agent listener failure takes the UI API down.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollectionJobs } from '../../../src/transport/server/routes/jobs.js';
import type { ScheduleManagement } from '../../../src/transport/server/routes/schedule.js';
import { createTestHttpApp, serviceStub } from '../../support/api-routes.js';
import { acceptsBearer, startAgentAccess } from '../../support/agent-access.js';
import { zipEntries } from '../../support/package-fixtures.js';
import { portBelowEphemeralRange } from '../../support/ports.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function tempDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-agent-test-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

describe('Agent authenticated HTTP access', () => {
  it('requires Bearer credentials on every route and permits authorized business calls', async () => {
    const search = {
      status: () => ({ state: 'ready' as const, indexedDocuments: 3, lastRebuiltAt: null }),
      search: vi.fn(async () => ({ hits: [], total: 0, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 })),
      index: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      rebuild: vi.fn(async () => undefined),
    };
    const updateSchedule = vi.fn(async (value: { enabled: boolean }) => (
      value.enabled
        ? { enabled: true as const, lastCheck: null, nextCheck: null }
        : { enabled: false as const, lastCheck: null }
    ));
    const schedule = serviceStub<ScheduleManagement>({
      getSchedule: vi.fn(async () => ({ enabled: false as const, lastCheck: null })),
      updateSchedule,
    });
    const jobs = serviceStub<CollectionJobs>({
      list: vi.fn(() => ({ jobs: [], nextCursor: null })),
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { jobs, search, schedule },
      listener: { agentAuthorize: acceptsBearer('test-secret') },
    });
    cleanup.push(() => app.close());

    for (const url of ['/api/health', '/api/documents', '/api/search', '/api/search/status', '/api/documents/youtube:aaaaaaaaaaa', '/api/jobs', '/']) {
      for (const authorization of ['', 'Bearer wrong', 'Bearer test-secreX']) {
        const response = await app.inject({ url, headers: { authorization } });
        expect(response.statusCode, `${url} (${authorization})`).toBe(401);
        expect(response.json().error.code).toBe('unauthorized');
      }
    }
    expect((await app.inject({ method: 'POST', url: '/api/submissions', payload: { url: '@agent' } })).statusCode).toBe(401);

    const headers = { authorization: 'Bearer test-secret' };
    expect((await app.inject({ method: 'POST', url: '/api/search/rebuild', headers })).statusCode).toBe(200);
    expect(search.rebuild).toHaveBeenCalledOnce();
    expect((await app.inject({ method: 'PUT', url: '/api/schedule', headers, payload: { enabled: true } })).statusCode).toBe(200);
    expect(updateSchedule).toHaveBeenCalledWith({ enabled: true });
    expect((await app.inject({ method: 'POST', url: '/api/items', headers, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/jobs', headers })).json()).toEqual({ jobs: [], nextCursor: null });
    expect((await app.inject({ url: '/api/agent/connection', headers })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/health', headers })).statusCode).toBe(200);
  });

  it('falls back to the next free port, validates port settings, rotates keys, and serves the Skill zip', async () => {
    const root = await tempDir();
    const settingsFile = path.join(root, 'agent-settings.json');
    const taken = await portBelowEphemeralRange();
    const blocker = await listenOn(taken);
    cleanup.push(() => new Promise((resolve) => blocker.close(resolve)));
    const options = {
      sources: PRODUCT_SOURCES,
      vault: null,
      settingsFile,
      preferredPort: taken,
      skillPath: path.resolve('skills/xr-collector-agent'),
    };

    const moved = await startAgentAccess(options);
    const movedUrl = new URL(moved.connection().url);
    expect(movedUrl.hostname).toBe('127.0.0.1');
    const movedPort = Number(movedUrl.port);
    expect(movedPort).toBeGreaterThan(taken);
    expect(movedPort).toBeLessThan(taken + 10);
    const originalToken = moved.connection().token;

    for (const payload of [
      { mode: 'fixed', port: 0 }, { mode: 'fixed', port: 65_536 }, { mode: 'fixed', port: '8080' },
      null, 'auto', [], {}, { mode: 'auto', '': 1 }, { '': 1, bogus: 2 },
    ]) {
      const invalid = await fetch(`${moved.connection().url}/api/device/agent/port`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${originalToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(invalid.status, JSON.stringify(payload)).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }

    expect(moved.status()).toMatchObject({ configured: { mode: 'auto' }, restartRequired: false });
    const configured = await fetch(`${moved.connection().url}/api/device/agent/port`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${originalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'fixed', port: taken }),
    });
    expect(configured.status).toBe(200);
    expect((await configured.json()).agent).toMatchObject({
      activePort: movedPort, configured: { mode: 'fixed', port: taken }, restartRequired: true,
    });
    const movedBase = moved.connection().url;
    await moved.close();
    await expect(fetch(`${movedBase}/api/health`)).rejects.toThrow();

    await new Promise((resolve) => blocker.close(resolve));
    const preferred = await startAgentAccess(options);
    cleanup.push(() => preferred.close());
    const config = preferred.connection();
    expect(new URL(config.url).port).toBe(String(taken));
    expect(config.token).toBe(originalToken);
    expect(preferred.status()).toMatchObject({ configured: { mode: 'fixed', port: taken }, restartRequired: false });
    expect((await fetch(`${config.url}/api/health`, { headers: { authorization: `Bearer ${config.token}` } })).status).toBe(200);

    const reset = await fetch(`${config.url}/api/device/agent/key/reset`, {
      method: 'POST', headers: { authorization: `Bearer ${originalToken}` },
    });
    expect(reset.status).toBe(200);
    const rotated = (await reset.json()).connection as { url: string; token: string };
    expect(rotated.token).not.toBe(originalToken);
    expect((await fetch(`${config.url}/api/health`, { headers: { authorization: `Bearer ${originalToken}` } })).status).toBe(401);
    expect((await fetch(`${config.url}/api/health`, { headers: { authorization: `Bearer ${rotated.token}` } })).status).toBe(200);

    const skillResponse = await fetch(`${config.url}/api/device/agent/skill`, {
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(skillResponse.status).toBe(200);
    expect(skillResponse.headers.get('content-type')).toContain('application/zip');
    expect(skillResponse.headers.get('content-disposition')).toBe('attachment; filename="xr-collector-agent.zip"');
    const files = await zipEntries(Buffer.from(await skillResponse.arrayBuffer()));
    expect([...files.keys()]).toEqual(['xr-collector-agent/SKILL.md', 'xr-collector-agent/connection.json']);
    const bundled = JSON.parse(files.get('xr-collector-agent/connection.json')!.toString());
    expect(bundled).toEqual({ schemaVersion: 1, ...rotated });
    expect(JSON.stringify(bundled)).not.toContain(root);
    expect(bundled).not.toHaveProperty('runtimeId');
    const skill = files.get('xr-collector-agent/SKILL.md')!.toString();
    expect(skill).toContain('同一資料夾內的 `connection.json`');
    expect(skill).not.toContain('agent-connection.json');
  });

  it('keeps the app usable when its configured fixed port cannot bind', async () => {
    const root = await tempDir();
    const blocker = await listenOn(0);
    cleanup.push(() => new Promise((resolve) => blocker.close(resolve)));
    const fixed = (blocker.address() as { port: number }).port;
    const settingsFile = path.join(root, 'agent-settings.json');
    await writeFile(settingsFile, JSON.stringify({ schemaVersion: 1, token: 'persistent-test-key', port: { mode: 'fixed', port: fixed } }));

    const access = await startAgentAccess({
      sources: PRODUCT_SOURCES,
      vault: null,
      settingsFile,
      preferredPort: await freePort(),
      skillPath: path.resolve('skills/xr-collector-agent'),
    });
    cleanup.push(() => access.close());
    const unavailable = access.status();
    expect(unavailable).toMatchObject({ state: 'unavailable', configured: { mode: 'fixed', port: fixed } });
    expect('activeUrl' in unavailable).toBe(false);
    expect('activePort' in unavailable).toBe(false);
    expect(() => access.connection()).toThrow('無法使用');
    await expect(access.resetKey()).rejects.toThrow('無法使用');
    expect(JSON.parse(await readFile(settingsFile, 'utf8')).token).toBe('persistent-test-key');
    await access.configure({ mode: 'auto' });
    expect(access.status()).toMatchObject({ state: 'unavailable', configured: { mode: 'auto' }, restartRequired: true });
  });

  it('keeps the UI API usable when the first private key cannot be saved', async () => {
    const root = await tempDir();
    const missingParent = path.join(root, 'missing-settings-parent');
    const settingsPathInsideMissingFolder = `${missingParent}${path.sep}`;
    const access = await startAgentAccess({
      sources: PRODUCT_SOURCES,
      vault: null,
      settingsFile: settingsPathInsideMissingFolder,
      preferredPort: await freePort(),
      skillPath: path.resolve('skills/xr-collector-agent'),
    });
    cleanup.push(() => access.close());
    const ui = await createTestHttpApp({ sources: PRODUCT_SOURCES, device: { agentConnection: access } });
    cleanup.push(() => ui.close());

    expect((await ui.inject('/api/health')).statusCode).toBe(200);
    const status = await ui.inject('/api/device/agent');
    expect(status.statusCode).toBe(200);
    const agentStatus = status.json().agent;
    expect(agentStatus).toMatchObject({ state: 'unavailable', message: expect.stringContaining('無法讀取或保存') });
    expect('activeUrl' in agentStatus).toBe(false);
    expect('activePort' in agentStatus).toBe(false);
    expect((await ui.inject('/api/device/agent/connection')).statusCode).toBe(409);
    expect(existsSync(missingParent)).toBe(false);
  });
});

function listenOn(port: number): Promise<Server> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => resolve(server));
  });
}

async function freePort(): Promise<number> {
  const server = await listenOn(0);
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}
