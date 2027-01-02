// Broken, the browser extension's key reaches business data it was never meant to, an old Extension key keeps
// working after a reset, or the Agent key loses a route.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openAgentConnection } from '../../../src/app/runtime/agent-connection.js';
import { openExtensionConnection } from '../../../src/app/runtime/extension-connection.js';
import { startAgentListener } from '../../../src/transport/server/agent-access.js';
import { API_ROUTES, routePath } from '../../../src/shared/api/api-routes.js';
import { permissiveService, testAgentServerOptions } from '../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { recordingLog } from '../../support/log.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function listener() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-agent-access-extension-key-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const agent = await openAgentConnection({ settingsFile: path.join(root, 'agent-settings.json'), skillPath: path.resolve('skills/xr-collector-agent'), preferredPort: 0 });
  cleanup.push(() => agent.access.close());
  const extension = await openExtensionConnection({ settingsFile: path.join(root, 'extension-settings.json'), packageFolder: path.join(root, 'package'),
    folder: path.join(root, 'extension'), agent: agent.access });
  await startAgentListener(agent, extension, testAgentServerOptions({
    sources: PRODUCT_SOURCES,
    vault: {
      documents: permissiveService({ trash: permissiveService() }),
      jobs: permissiveService(),
      search: permissiveService(),
      schedule: permissiveService(),
      activity: permissiveService(),
    },
    device: { log: permissiveService(), vaultSetup: permissiveService(), notifications: permissiveService() },
  }));
  const { url } = agent.access.connection();
  const send = (route: { method: string; path: string }, token: string) => fetch(`${url}${routePath(route, { id: 'x', type: 'x', groupId: 'x' } as never)}`, {
    method: route.method, headers: { authorization: `Bearer ${token}`, ...(route.method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(route.method === 'GET' ? {} : { body: '{}' }),
  });
  return { agent: agent.access, extension, send };
}

const EXTENSION_ROUTES = Object.values(API_ROUTES).filter((route) => 'extension' in route && route.extension);
const OTHER_ROUTES = Object.values(API_ROUTES).filter((route) => !('extension' in route && route.extension) && route.path !== API_ROUTES.events.path);

describe('the Extension key on the Agent listener', () => {
  it('names only the extension routes for the extension', () => {
    expect(EXTENSION_ROUTES.map((route) => route.path)).toEqual([
      API_ROUTES.extensionCheck.path,
      API_ROUTES.openDocument.path,
      API_ROUTES.submitPage.path,
      API_ROUTES.submitPost.path,
    ]);
  });

  it('calls the routes marked for the extension and gets 401 on every other route, while the Agent key keeps them all', async () => {
    const { agent, extension, send } = await listener();
    const extensionKey = extension.connection().token;
    const agentKey = agent.connection().token;
    const allowed = await Promise.all(EXTENSION_ROUTES.map(async (route) => [route.path, (await send(route, extensionKey)).status] as const));
    expect(allowed.filter(([, status]) => status === 401)).toEqual([]);
    const refused = await Promise.all(OTHER_ROUTES.map(async (route) => [route.path, (await send(route, extensionKey)).status] as const));
    expect(refused.filter(([, status]) => status !== 401)).toEqual([]);
    const keepsAgentKey = [...OTHER_ROUTES, ...EXTENSION_ROUTES].filter((route) => route !== API_ROUTES.resetAgentKey);
    const agentAnswers = await Promise.all(keepsAgentKey.map(async (route) => [route.path, (await send(route, agentKey)).status] as const));
    expect(agentAnswers.filter(([, status]) => status === 401)).toEqual([]);
  });

  it('refuses the old Extension key everywhere once it is reset', async () => {
    const { agent, extension, send } = await listener();
    const old = extension.connection().token;
    const renewed = (await extension.resetKey()).token;
    for (const route of EXTENSION_ROUTES) {
      expect((await send(route, old)).status, route.path).toBe(401);
      expect((await send(route, renewed)).status, route.path).not.toBe(401);
    }
    expect((await send(API_ROUTES.health, agent.connection().token)).status).toBe(200);
  });
});
