import type { ChangeFeed, AgentConnectionAccess, ExtensionConnectionAccess } from '../../app/runtime/index.js';
import type { Pacing } from '../../domain/pacing/index.js';
import type { ItemPreviewer, ProvidedFileCapturer, ProvidedHtmlCapturer } from '../../domain/sources/index.js';
import type { FastifyInstance } from 'fastify';
import type {
  ActivityAccess, AgentCaller, ConnectivityAccess, ScheduleManagement, SubscriptionCollection, CollectionJobs, VaultSetup, NotificationAccess,
} from './app.js';
import type { Collector, VaultOperations } from '../../domain/vault/index.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type { BuildInfo } from '../../shared/api/update-types.js';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import type { CollectorRuntimeStatus } from '../../shared/api/device-types.js';
import { createHttpApp } from './app.js';
import type { UpdateAccess } from '../../domain/updates/index.js';
import type { LogReader, LogWriter } from '../../shared/log/log-types.js';

export interface StartServerOptions {
  sources: SourceRegistry;
  log?: LogWriter & LogReader;
  pageLog?: LogWriter;
  buildInfo?: BuildInfo;
  changes?: ChangeFeed;
  collector?: Collector;
  jobs?: CollectionJobs;
  previewItem?: ItemPreviewer;
  providedFile?: ProvidedFileCapturer;
  providedHtml?: ProvidedHtmlCapturer;
  openDocument?: (documentId: string) => void;
  uiUrl?: () => string | null;
  activity?: ActivityAccess;
  transfer?: VaultOperations;
  subscriptions?: readonly SubscriptionCollection[];
  schedule?: ScheduleManagement;
  search?: TranscriptSearch;
  pacing?: readonly Pacing[];
  connectivity?: ConnectivityAccess;
  port: number;
  webRoot?: string;
  agentAuthorize?: (header: string | undefined) => AgentCaller | null;
  agentConnection?: AgentConnectionAccess;
  extensionConnection?: ExtensionConnectionAccess;
  runtimeStatus?: () => CollectorRuntimeStatus;
  notReady?: () => string | null;
  vaultSetup?: VaultSetup;
  loginStartup?: import('../../shared/api/login-startup.js').LoginStartupAccess;
  updates?: UpdateAccess;
  notifications?: NotificationAccess;
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const app = await createHttpApp({
    sources: options.sources,
    ...(options.log ? { log: options.log } : {}),
    ...(options.pageLog ? { pageLog: options.pageLog } : {}),
    ...(options.buildInfo ? { buildInfo: options.buildInfo } : {}),
    ...(options.changes ? { changes: options.changes } : {}),
    ...(options.collector ? { collector: options.collector } : {}),
    ...(options.jobs ? { jobs: options.jobs } : {}),
    ...(options.previewItem ? { previewItem: options.previewItem } : {}),
    ...(options.providedFile ? { providedFile: options.providedFile } : {}),
    ...(options.providedHtml ? { providedHtml: options.providedHtml } : {}),
    ...(options.openDocument ? { openDocument: options.openDocument } : {}),
    ...(options.uiUrl ? { uiUrl: options.uiUrl } : {}),
    ...(options.activity ? { activity: options.activity } : {}),
    ...(options.transfer ? { transfer: options.transfer } : {}),
    ...(options.subscriptions ? { subscriptions: options.subscriptions } : {}),
    ...(options.pacing ? { pacing: options.pacing } : {}),
    ...(options.connectivity ? { connectivity: options.connectivity } : {}),
    ...(options.schedule ? { schedule: options.schedule } : {}),
    ...(options.search ? { search: options.search } : {}),
    ...(options.webRoot ? { webRoot: options.webRoot } : {}),
    ...(options.agentAuthorize ? { agentAuthorize: options.agentAuthorize } : {}),
    ...(options.agentConnection ? { agentConnection: options.agentConnection } : {}),
    ...(options.extensionConnection ? { extensionConnection: options.extensionConnection } : {}),
    ...(options.runtimeStatus ? { runtimeStatus: options.runtimeStatus } : {}),
    ...(options.notReady ? { notReady: options.notReady } : {}),
    ...(options.vaultSetup ? { vaultSetup: options.vaultSetup } : {}),
    ...(options.loginStartup ? { loginStartup: options.loginStartup } : {}),
    ...(options.updates ? { updates: options.updates } : {}),
    ...(options.notifications ? { notifications: options.notifications } : {}),
    allowedHosts: ['127.0.0.1', 'localhost'],
  });
  const host = '127.0.0.1';
  try {
    await app.listen({ host, port: options.port });
  } catch (error) {
    await app.close();
    throw error;
  }
  const address = app.addresses()[0];
  if (!address) throw new Error('HTTP server did not expose a listening address');
  return {
    app,
    url: `http://${host}:${address.port}`,
    port: address.port,
    close: () => app.close(),
  };
}
