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

export interface HttpAppOptions {
  sources: SourceRegistry;
  log?: LogWriter & LogReader;
  pageLog?: LogWriter;
  buildInfo?: BuildInfo;
  changes?: ChangeFeed;
  documents?: DocumentService;
  jobs?: CollectionJobs;
  previewItem?: ItemPreviewer;
  providedFile?: ProvidedFileCapturer;
  providedHtml?: ProvidedHtmlCapturer;
  openDocument?: (documentId: string) => void;
  uiUrl?: () => string | null;
  activity?: ActivityAccess;
  transfer?: VaultOperations;
  subscriptions?: SubscriptionRegistry;
  schedule?: ScheduleManagement;
  search?: TranscriptSearch;
  pacing?: readonly Pacing[];
  connectivity?: ConnectivityAccess;
  webRoot?: string;
  agentAuthorize?: (header: string | undefined) => AgentCaller | null;
  agentConnection?: AgentConnectionAccess;
  extensionConnection?: ExtensionConnectionAccess;
  runtimeStatus?: () => CollectorRuntimeStatus;
  notReady?: () => string | null;
  vaultSetup?: VaultSetup;
  loginStartup?: LoginStartupAccess;
  updates?: UpdateAccess;
  notifications?: NotificationAccess;
  allowedHosts?: string[];
}

export async function createHttpApp(options: HttpAppOptions): Promise<FastifyInstance> {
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
  const buildInfo = Object.freeze({ ...options.buildInfo ?? await loadBuildInfo() });
  const network = networkGuard(options.connectivity);

  if (options.allowedHosts) {
    // External: Any page this computer opens can reach a server on the loopback interface, and a page
    // on another site that rebinds its own name to 127.0.0.1 still sends that name in Host.
    // https://en.wikipedia.org/wiki/DNS_rebinding
    const names = options.allowedHosts;
    app.addHook('onRequest', async (request, reply) => {
      const address = app.server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      const host = (request.headers.host ?? '').toLowerCase();
      if (port === null || !names.some((name) => host === `${name}:${port}`)) {
        return reply.code(403).send({ error: { code: 'forbidden_host', message: '請以 127.0.0.1 或 localhost 加上服務的埠號連線。' } });
      }
    });
  }

  if (options.agentAuthorize) {
    const agentAuthorize = options.agentAuthorize;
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

  if (options.notReady) {
    const notReady = options.notReady;
    app.addHook('onRequest', async (request, reply) => {
      const access = request.routeOptions.config.vaultAccess;
      if (!isApiRequest(request) || access === 'device-data') return;
      const message = notReady();
      if (message) {
        return reply.code(503).send({ error: { code: 'vault_not_ready', message } });
      }
    });
  }

  if (options.changes) registerChangeRoutes(app, options.changes);

  if (options.vaultSetup) registerVaultSetupRoutes(app, options.vaultSetup);

  if (options.transfer) {
    const transfer = options.transfer;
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
      void reply.status(errorStatus(options.sources, error.code)).send({
        error: { code: error.code, message: redact(error.message), ...(error.retryAt ? { retryAt: error.retryAt } : {}) },
      });
      return;
    }
    const requestStatus = requestErrorStatus(error);
    if (requestStatus !== null) {
      void reply.status(requestStatus).send({ error: { code: 'invalid_request', message: requestErrorMessage(requestStatus, error) } });
      return;
    }
    options.log?.write({ level: 'error', source: 'server', message: `Unexpected error answering ${request.method} ${request.url}`, error });
    void reply.status(500).send({
      error: { code: 'internal_error', message: '發生未預期的錯誤。' },
    });
  });

  const activity = options.activity;
  registerDeviceRoutes(app, {
    sources: options.sources, buildInfo, network,
    ...(options.runtimeStatus ? { runtimeStatus: options.runtimeStatus } : {}),
    ...(activity ? { activityHealth: () => activity.health() } : {}),
    ...(options.notifications ? { notifications: options.notifications } : {}),
    ...(options.updates ? { updates: options.updates } : {}),
    ...(options.loginStartup ? { loginStartup: options.loginStartup } : {}),
    ...(options.pacing ? { pacing: options.pacing } : {}),
  });
  if (options.agentConnection) registerAgentRoutes(app, options.agentConnection);
  if (options.extensionConnection) registerExtensionRoutes(app, options.extensionConnection, buildInfo, options.notReady, options.vaultSetup);
  if (options.log) registerLogRoutes(app, options.log);
  if (options.pageLog) registerPageLogRoute(app, options.pageLog);
  registerSearchRoutes(app, {
    sources: options.sources,
    ...(options.documents ? { documents: options.documents } : {}),
    ...(options.search ? { search: options.search } : {}),
  });
  if (options.documents) {
    registerDocumentRoutes(app, {
      sources: options.sources,
      documents: options.documents,
      ...(options.subscriptions ? { subscriptions: options.subscriptions } : {}),
      ...(options.openDocument ? { openDocument: options.openDocument } : {}),
      ...(options.uiUrl ? { uiUrl: options.uiUrl } : {}),
    });
  }
  const recognizers = sourceTypeDeclarations(options.sources);
  if (options.jobs) {
    registerJobRoutes(app, {
      jobs: options.jobs,
      sources: options.sources,
      recognizers,
      network,
      ...(options.subscriptions ? { subscriptions: options.subscriptions } : {}),
    });
  }
  if (options.documents && options.jobs) {
    registerPageRoutes(app, {
      recognizers,
      network,
      documents: options.documents,
      jobs: options.jobs,
      ...(options.providedHtml ? { providedHtml: options.providedHtml } : {}),
    });
  }
  if (options.documents && options.providedFile) {
    await registerFileRoutes(app, { documents: options.documents, providedFile: options.providedFile, closing });
  }
  if (activity) registerActivityRoutes(app, activity);
  if (options.schedule) registerScheduleRoutes(app, options.schedule, network);
  registerSubscriptionRoutes(app, {
    sources: options.sources,
    ...(options.subscriptions ? { subscriptions: options.subscriptions } : {}),
    network, closing,
    recognizers,
    ...(options.previewItem ? { previewItem: options.previewItem } : {}),
    ...(options.schedule ? { schedule: options.schedule } : {}),
    ...(options.documents ? { documents: options.documents } : {}),
    ...(activity ? { activity } : {}),
  });

  const webRoot = options.webRoot && existsSync(options.webRoot) ? options.webRoot : null;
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
