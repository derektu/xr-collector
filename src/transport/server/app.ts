import type { ChangeFeed, AgentConnectionAccess, ExtensionConnectionAccess } from '../../app/runtime/index.js';
import type { DocumentService, VaultOperations } from '../../domain/vault/index.js';
import type { Pacing } from '../../domain/pacing/index.js';
import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { maskSecrets, redact } from '../../shared/lib/redact.js';
import type { LoginStartupAccess } from '../../shared/api/login-startup.js';
import { loadBuildInfo, type UpdateAccess } from '../../domain/updates/index.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import { sourceTypeDeclarations, type ItemPreviewer, type ProvidedFileCapturer, type ProvidedHtmlCapturer } from '../../domain/sources/index.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { CollectorRuntimeStatus, NotificationAccess } from '../../shared/api/device-types.js';
import type { ActivityAccess } from '../../shared/activity/activity-types.js';
import type { VaultSetup } from '../../shared/vault/vault-types.js';
import type { BuildInfo } from '../../shared/api/update-types.js';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import type { LogReader, LogWriter } from '../../shared/log/log-types.js';
import { errorStatus, requestErrorMessage, requestErrorStatus } from './error-status.js';
import { registerActivityRoutes } from './routes/activity.js';
import { registerAgentRoutes } from './routes/agent.js';
import { registerChangeRoutes } from './routes/changes.js';
import { registerDeviceRoutes } from './routes/device.js';
import { registerDocumentRoutes, registerSearchRoutes } from './routes/documents.js';
import { registerExtensionRoutes } from './routes/extension.js';
import { registerFileRoutes } from './routes/files.js';
import { isApiRequest } from './api-route.js';
import { sentByOwnPageOrTool } from './own-page.js';
import { registerJobRoutes, type CollectionJobs } from './routes/jobs.js';
import { registerLogRoutes, registerPageLogRoute } from './routes/logs.js';
import { networkGuard, type ConnectivityAccess } from './routes/network.js';
import { registerPageRoutes } from './routes/pages.js';
import { registerScheduleRoutes, type ScheduleManagement } from './routes/schedule.js';
import { registerSubscriptionRoutes, type SubscriptionRegistry } from './routes/subscriptions.js';
import { registerVaultSetupRoutes } from './routes/vault-setup.js';
import { registerVaultTransferRoutes } from './routes/vault-transfer.js';

export type AgentCaller = 'agent' | 'extension';

export interface HttpVaultServices {
  documents: DocumentService;
  jobs: CollectionJobs;
  previewItem: ItemPreviewer;
  providedFile: ProvidedFileCapturer | null;
  providedHtml: ProvidedHtmlCapturer;
  transfer: VaultOperations;
  subscriptions: SubscriptionRegistry;
  schedule: ScheduleManagement;
  search: TranscriptSearch;
  pacing: readonly Pacing[];
  activity: ActivityAccess;
}

export interface HttpDeviceServicesBase {
  log: LogWriter & LogReader;
  changes: ChangeFeed;
  connectivity: ConnectivityAccess;
  notifications: NotificationAccess;
  runtimeStatus: () => CollectorRuntimeStatus;
  notReady: () => string | null;
  vaultSetup: VaultSetup;
  loginStartup?: LoginStartupAccess;
  updates?: UpdateAccess;
}

export interface HttpDeviceServices extends HttpDeviceServicesBase {
  pageLog?: LogWriter;
  agentConnection?: AgentConnectionAccess;
  extensionConnection?: ExtensionConnectionAccess;
}

export interface AgentListenerOptions {
  buildInfo?: BuildInfo;
  openDocument?: (documentId: string) => void;
  uiUrl?: () => string | null;
}

export interface ServerListenerOptions extends AgentListenerOptions {
  webRoot?: string;
  agentAuthorize?: (header: string | undefined) => AgentCaller | null;
}

export interface HttpListenerOptions extends ServerListenerOptions {
  allowedHosts?: string[];
}

export interface HttpAppBaseOptions {
  sources: SourceRegistry;
  vault: HttpVaultServices | null;
  device: HttpDeviceServices;
}

export interface HttpAppOptions extends HttpAppBaseOptions {
  listener?: HttpListenerOptions;
}

export async function createHttpApp(options: HttpAppOptions): Promise<FastifyInstance> {
  const { sources, vault, device } = options;
  const listener = options.listener ?? {};
  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 });
  const closing = closeInOrder(app);
  // External: Fastify hands every payload to onSend after serialization, including a string it sends as
  // text/plain without calling a serializer and the answers of the not-found and error handlers.
  // https://github.com/fastify/fastify/blob/v5.12.7/lib/reply.js (Reply.prototype.send)
  // https://fastify.dev/docs/v5.12.x/Reference/Hooks/#onsend
  app.addHook('onSend', async (request, reply, payload) => {
    if (typeof payload !== 'string') return payload;
    const handsOutSecret = request.routeOptions.config.revealsSecret === true && reply.statusCode < 400;
    return handsOutSecret ? payload : maskSecrets(payload);
  });
  const buildInfo = Object.freeze({ ...listener.buildInfo ?? await loadBuildInfo() });
  const network = networkGuard(device.connectivity);

  if (listener.allowedHosts) {
    // External: Any page this computer opens can reach a server on the loopback interface, and a page
    // on another site that rebinds its own name to 127.0.0.1 still sends that name in Host.
    // https://en.wikipedia.org/wiki/DNS_rebinding
    const names = listener.allowedHosts;
    app.addHook('onRequest', async (request, reply) => {
      const address = app.server.address();
      const port = address && typeof address !== 'string' ? address.port : null;
      const host = (request.headers.host ?? '').toLowerCase();
      if (port === null || !names.some((name) => host === `${name}:${port}`)) {
        return reply.code(403).send({ error: { code: 'forbidden_host', message: '請以 127.0.0.1 或 localhost 加上服務的埠號連線。' } });
      }
    });
  }

  if (listener.agentAuthorize) {
    const agentAuthorize = listener.agentAuthorize;
    app.addHook('onRequest', async (request, reply) => {
      const caller = agentAuthorize(request.headers.authorization);
      if (caller === 'agent' || (caller === 'extension' && request.routeOptions.config.extension === true)) return;
      return reply.code(401).header('WWW-Authenticate', 'Bearer').send({
        error: { code: 'unauthorized', message: '請使用目前的 Agent 連線金鑰。' },
      });
    });
  } else {
    app.addHook('onRequest', async (request, reply) => {
      if (!isApiRequest(request) || sentByOwnPageOrTool(request.headers)) return;
      return reply.code(403).send({ error: { code: 'forbidden_origin', message: '只接受 XR Collector 自己畫面的請求。' } });
    });
  }

  app.addHook('onRequest', async (request, reply) => {
    const access = request.routeOptions.config.vaultAccess;
    if (!isApiRequest(request) || access === 'device-data') return;
    const message = device.notReady();
    if (message) {
      return reply.code(503).send({ error: { code: 'vault_not_ready', message } });
    }
  });

  registerChangeRoutes(app, device.changes);
  registerVaultSetupRoutes(app, device.vaultSetup);

  if (vault !== null) {
    const transfer = vault.transfer;
    const writes = new WeakMap<object, () => void>();
    const release = (request: object): void => {
      const leave = writes.get(request);
      if (!leave) return;
      writes.delete(request);
      leave();
    };
    app.addHook('preHandler', async (request) => {
      if (!isApiRequest(request) || request.routeOptions.config.vaultAccess) return;
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
      writes.set(request, transfer.enterWrite());
    });
    app.addHook('onResponse', async (request) => { release(request); });
    app.addHook('onSend', async (request, _reply, payload) => { release(request); return payload; });
    app.addHook('onError', async (request) => { release(request); });
    registerVaultTransferRoutes(app, transfer);
  }

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'");
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof CollectorError) {
      if (error.retryAt) {
        const seconds = Math.max(1, Math.ceil((new Date(error.retryAt).getTime() - Date.now()) / 1000));
        void reply.header('Retry-After', String(seconds));
      }
      void reply.status(errorStatus(sources, error.code)).send({
        error: { code: error.code, message: redact(error.message), ...(error.retryAt ? { retryAt: error.retryAt } : {}) },
      });
      return;
    }
    const requestStatus = requestErrorStatus(error);
    if (requestStatus !== null) {
      void reply.status(requestStatus).send({ error: { code: 'invalid_request', message: requestErrorMessage(requestStatus, error) } });
      return;
    }
    device.log.write({ level: 'error', source: 'server', message: `Unexpected error answering ${request.method} ${request.url}`, error });
    void reply.status(500).send({
      error: { code: 'internal_error', message: '發生未預期的錯誤。' },
    });
  });

  registerDeviceRoutes(app, {
    sources,
    buildInfo,
    network,
    runtimeStatus: device.runtimeStatus,
    notifications: device.notifications,
    ...(vault ? { activityHealth: () => vault.activity.health(), pacing: vault.pacing } : {}),
    ...(device.updates ? { updates: device.updates } : {}),
    ...(device.loginStartup ? { loginStartup: device.loginStartup } : {}),
  });
  if (device.agentConnection) registerAgentRoutes(app, device.agentConnection);
  if (device.extensionConnection) registerExtensionRoutes(app, device.extensionConnection, buildInfo, device.notReady, device.vaultSetup);
  registerLogRoutes(app, device.log);
  if (device.pageLog) registerPageLogRoute(app, device.pageLog);

  if (vault !== null) {
    const recognizers = sourceTypeDeclarations(sources);
    registerSearchRoutes(app, { sources, documents: vault.documents, search: vault.search });
    registerDocumentRoutes(app, {
      sources,
      documents: vault.documents,
      subscriptions: vault.subscriptions,
      ...(listener.openDocument ? { openDocument: listener.openDocument } : {}),
      ...(listener.uiUrl ? { uiUrl: listener.uiUrl } : {}),
    });
    registerJobRoutes(app, { jobs: vault.jobs, sources, recognizers, network, subscriptions: vault.subscriptions });
    registerPageRoutes(app, { recognizers, network, documents: vault.documents, jobs: vault.jobs, providedHtml: vault.providedHtml });
    if (vault.providedFile) {
      await registerFileRoutes(app, { documents: vault.documents, providedFile: vault.providedFile, closing });
    }
    registerActivityRoutes(app, vault.activity);
    registerScheduleRoutes(app, vault.schedule, network);
    registerSubscriptionRoutes(app, {
      sources,
      subscriptions: vault.subscriptions,
      network,
      closing,
      recognizers,
      previewItem: vault.previewItem,
      schedule: vault.schedule,
      documents: vault.documents,
      activity: vault.activity,
    });
  }

  const webRoot = listener.webRoot && existsSync(listener.webRoot) ? listener.webRoot : null;
  if (webRoot) {
    await app.register(fastifyStatic, {
      root: path.resolve(webRoot),
      prefix: '/',
      wildcard: false,
    });
  }
  app.setNotFoundHandler((request, reply) => {
    if (webRoot && !isApiRequest(request)) {
      void reply.type('text/html').sendFile('index.html');
      return;
    }
    void reply.status(404).send({
      error: { code: 'not_found', message: '找不到這個 API。' },
    });
  });

  return app;
}

// External: Node's server.close, which Fastify's close calls, ends idle connections once. Two kinds of
// open connection outlive it (checked on Fastify 5.12.7, Node 22): one opened without a request yet,
// as a browser opens ahead of need, stays until Node's headersTimeout; a keep-alive one whose request
// is still being answered stays after its response until keepAliveTimeout, which Fastify sets to 72
// seconds. Node ends a connection once a response carrying `Connection: close` is sent.
// https://github.com/fastify/fastify/blob/v5.12.7/docs/Reference/Server.md#forcecloseconnections
// https://github.com/fastify/fastify/blob/v5.12.7/docs/Reference/Server.md#keepalivetimeout
// https://nodejs.org/docs/latest-v22.x/api/http.html#serverheaderstimeout
function closeInOrder(app: FastifyInstance): AbortSignal {
  const withoutRequest = new Set<Socket>();
  app.server.on('connection', (socket: Socket) => {
    withoutRequest.add(socket);
    socket.once('close', () => withoutRequest.delete(socket));
  });
  app.server.on('request', (request: { socket: Socket }) => withoutRequest.delete(request.socket));

  const handlers = new Set<Promise<unknown>>();
  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/')) return;
    const handler = route.handler;
    route.handler = function untilSettled(request, reply) {
      const running = Promise.resolve(handler.call(this, request, reply));
      const settled = running.then(() => undefined, () => undefined);
      handlers.add(settled);
      void settled.then(() => handlers.delete(settled));
      return running;
    };
  });

  const closing = new AbortController();
  app.addHook('preClose', async () => {
    closing.abort(new CollectorError('vault_busy', '服務正在停止。'));
    for (const socket of withoutRequest) socket.destroy();
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    if (closing.signal.aborted) void reply.header('connection', 'close');
    return payload;
  });
  app.addHook('onClose', async () => {
    while (handlers.size > 0) await Promise.all(handlers);
  });
  return closing.signal;
}
