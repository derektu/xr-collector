// The API routes an HTTP app registers, and test helpers that assemble a valid HTTP app with defaults.
import type { FastifyInstance } from 'fastify';
import { ChangeFeed } from '../../src/app/runtime/change-feed.js';
import type { JobRecords } from '../../src/app/runtime/job-records.js';
import { UnavailableTranscriptSearch } from '../../src/domain/search/managed-transcript-search.js';
import type { ActivityAccess, ActivityLogHealth } from '../../src/shared/activity/activity-types.js';
import type { SourceRegistry } from '../../src/shared/sources/source-registry.js';
import {
  createHttpApp,
  type AgentListenerOptions,
  type HttpAppOptions,
  type HttpDeviceServices,
  type HttpDeviceServicesBase,
  type HttpListenerOptions,
  type HttpVaultServices,
  type ServerListenerOptions,
} from '../../src/transport/server/app.js';
import type { AgentServerOptions } from '../../src/transport/server/agent-access.js';
import type { ConnectivityAccess } from '../../src/transport/server/routes/network.js';
import { startServer, type RunningServer } from '../../src/transport/server/start.js';
import { PRODUCT_SOURCES } from './product-sources.js';
import { recordingLog } from './log.js';

export interface ApiRoute { method: string; url: string }

/** Each `/api` route of a Fastify route tree, as its full path and methods, e.g. "/api/jobs/:id (GET, HEAD)". */
export function apiRouteLines(tree: string): string[] {
  const prefixes: string[] = [];
  const routes: string[] = [];
  for (const line of tree.split('\n')) {
    const match = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([^)]+)\))?$/u.exec(line);
    if (!match) continue;
    const depth = match[1]!.length / 4;
    prefixes.length = depth;
    const full = `${prefixes.join('')}${match[2]}`;
    prefixes.push(match[2]!);
    if (match[3] && full.startsWith('/api/')) routes.push(`${full} (${match[3]})`);
  }
  return routes.sort();
}

/** Every `/api` method and path `app` registers, without the HEAD routes Fastify adds to each GET. */
export function apiRoutes(app: FastifyInstance): ApiRoute[] {
  return apiRouteLines(app.printRoutes({ commonPrefix: false })).flatMap((line) => {
    const [, url, methods] = /^(\S+) \((.+)\)$/u.exec(line)!;
    return methods!.split(', ').filter((method) => method !== 'HEAD').map((method) => ({ method, url: url! }));
  }).sort((a, b) => `${a.url} ${a.method}`.localeCompare(`${b.url} ${b.method}`));
}

/**
 * A typed service stub whose unconfigured methods throw explicitly instead of returning silent `{}`.
 * Not a thenable, so callers that await a returned service receive the stub itself.
 */
export function serviceStub<T extends object>(fields: Partial<NoInfer<T>> = {}): T {
  return new Proxy(fields, {
    get: (target, key) => {
      if (Object.hasOwn(target, key)) return target[key as keyof Partial<T>];
      if (key === 'then') return undefined;
      return () => {
        throw new Error(`Unexpected call to stubbed service method "${String(key)}"`);
      };
    },
  }) as T;
}

/**
 * A typed permissive stub for route-enumeration tests where every route handler must execute without
 * real backing services; overrides are still checked against `Partial<T>`.
 */
export function permissiveService<T extends object>(fields: Partial<NoInfer<T>> = {}): T {
  return new Proxy(fields, {
    get: (target, key) => {
      if (Object.hasOwn(target, key)) return target[key as keyof Partial<T>];
      if (key === 'then') return undefined;
      return () => Promise.resolve({});
    },
  }) as T;
}

const EMPTY_ACTIVITY_HEALTH: ActivityLogHealth = { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 };

const ONLINE_CONNECTIVITY: ConnectivityAccess = {
  status: () => ({ state: 'online', checkedAt: null }),
  check: async () => 'online',
  confirm: async () => 'online',
};

/** Adapts a test's `JobRecords` into the `ActivityAccess` interface scoped to `vaultPath`. */
export function activityOf(records: Pick<JobRecords, 'views'>, vaultPath: string): ActivityAccess {
  const scope = { vaultPath };
  return {
    query: (query) => records.views.query(query, scope),
    summary: (query) => records.views.summary(query, scope),
    group: (groupId, limit, cursor, severity) => records.views.group(groupId, scope, limit, cursor, severity),
    health: () => records.views.health(),
  };
}

function defaultActivity(): ActivityAccess {
  return {
    query: async () => ({ view: 'raw', events: [], nextCursor: null, retentionDays: 30, log: EMPTY_ACTIVITY_HEALTH }),
    summary: async () => ({ view: 'summary', entries: [], nextCursor: null, retentionDays: 30, log: EMPTY_ACTIVITY_HEALTH }),
    group: async () => { throw new Error('activity.group is not configured in this test'); },
    health: () => EMPTY_ACTIVITY_HEALTH,
  };
}

function defaultDeviceServices(overrides: Partial<HttpDeviceServices> = {}): HttpDeviceServices {
  const log = overrides.log ?? recordingLog();
  return {
    log,
    changes: new ChangeFeed({ log }),
    connectivity: ONLINE_CONNECTIVITY,
    notifications: serviceStub(),
    runtimeStatus: () => ({
      state: 'ready',
      instanceId: 'test-instance',
      profilePath: '/test-profile',
      vaultPath: '/test-vault',
      message: '服務已就緒。',
    }),
    notReady: () => null,
    vaultSetup: serviceStub({
      status: () => ({ state: 'ready', vaultPath: '/test-vault', newVault: { location: '/test', name: 'Vault' } }),
    }),
    ...overrides,
  };
}

function defaultVaultServices(overrides: Partial<HttpVaultServices> = {}): HttpVaultServices {
  return {
    documents: serviceStub({
      publishers: async () => [],
      publisherDocuments: async () => [],
      count: async () => 0,
      rescan: async () => undefined,
    }),
    jobs: serviceStub(),
    previewItem: async () => null,
    providedFile: null,
    providedHtml: async () => null,
    transfer: serviceStub({
      enterWrite: () => () => undefined,
      status: () => ({ state: 'idle', message: '', vaultPath: '/test-vault', relocationUnavailable: null }),
    }),
    subscriptions: { of: () => null, all: () => [], startChecks: async () => [] },
    schedule: serviceStub(),
    search: new UnavailableTranscriptSearch('搜尋服務尚未啟用。'),
    pacing: [],
    activity: defaultActivity(),
    ...overrides,
  };
}

export interface TestHttpAppOverrides {
  sources?: SourceRegistry;
  vault?: Partial<HttpVaultServices> | null;
  device?: Partial<HttpDeviceServices>;
  listener?: HttpListenerOptions;
}

export interface TestStartServerOverrides {
  sources?: SourceRegistry;
  vault?: Partial<HttpVaultServices> | null;
  device?: Partial<HttpDeviceServices>;
  listener?: ServerListenerOptions;
  port: number;
}

export interface TestAgentServerOverrides {
  sources?: SourceRegistry;
  vault?: Partial<HttpVaultServices> | null;
  device?: Partial<HttpDeviceServicesBase>;
  listener?: AgentListenerOptions;
}

/** Builds a complete `HttpAppOptions` for tests, filling unmentioned required services with safe defaults. */
export function testHttpAppOptions(overrides: TestHttpAppOverrides = {}): HttpAppOptions {
  return {
    sources: overrides.sources ?? PRODUCT_SOURCES,
    vault: overrides.vault === null ? null : defaultVaultServices(overrides.vault),
    device: defaultDeviceServices(overrides.device),
    ...(overrides.listener ? { listener: overrides.listener } : {}),
  };
}

/** Builds a complete `AgentServerOptions` for tests, filling unmentioned required services with safe defaults. */
export function testAgentServerOptions(overrides: TestAgentServerOverrides = {}): AgentServerOptions {
  return {
    sources: overrides.sources ?? PRODUCT_SOURCES,
    vault: overrides.vault === null ? null : defaultVaultServices(overrides.vault),
    device: defaultDeviceServices(overrides.device),
    ...(overrides.listener ? { listener: overrides.listener } : {}),
  };
}

/** Creates an HTTP app for tests with default stubs for any required service not specified in `overrides`. */
export function createTestHttpApp(overrides: TestHttpAppOverrides = {}): Promise<FastifyInstance> {
  return createHttpApp(testHttpAppOptions(overrides));
}

/** Starts an HTTP server for tests with default stubs for any required service not specified in `overrides`. */
export function startTestServer(overrides: TestStartServerOverrides): Promise<RunningServer> {
  const { port, listener, ...rest } = overrides;
  const options = testHttpAppOptions(rest);
  return startServer({
    sources: options.sources,
    vault: options.vault,
    device: options.device,
    ...(listener ? { listener } : {}),
    port,
  });
}

/** An app given every optional service, so it registers every route the product can serve. */
export function appWithEveryRoute(overrides: TestHttpAppOverrides = {}): Promise<FastifyInstance> {
  return createTestHttpApp({
    ...overrides,
    vault: overrides.vault === null ? null : {
      documents: permissiveService({
        publishers: async () => [],
        publisherDocuments: async () => [],
        count: async () => 0,
        rescan: async () => undefined,
        trash: permissiveService(),
      }),
      jobs: permissiveService(),
      providedFile: permissiveService(),
      transfer: permissiveService({
        enterWrite: () => () => undefined,
        status: () => ({ state: 'idle', message: '', vaultPath: '/test-vault', relocationUnavailable: null }),
      }),
      subscriptions: permissiveService({
        of: () => permissiveService({ type: 'youtube' }),
        all: () => [permissiveService({ type: 'youtube' })],
        startChecks: async () => [],
      }),
      schedule: permissiveService(),
      pacing: [permissiveService({ group: 'youtube' })],
      ...overrides.vault,
    },
    device: {
      notifications: permissiveService(),
      vaultSetup: permissiveService({
        status: () => ({ state: 'ready', vaultPath: '/test-vault', newVault: { location: '/test', name: 'Vault' } }),
      }),
      loginStartup: permissiveService(),
      updates: permissiveService(),
      pageLog: permissiveService(),
      agentConnection: permissiveService({ download: async () => Buffer.from('zip') }),
      extensionConnection: permissiveService(),
      ...overrides.device,
    },
  });
}
