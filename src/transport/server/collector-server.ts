import {
  CollectorRuntime, type CollectorRuntimeOptions, type RuntimeListeners, type RuntimeServices,
} from '../../app/runtime/index.js';
import { startAgentListener } from './agent-access.js';
import { startServer, type RunningServer } from './start.js';

export interface HttpListeners extends RuntimeListeners {
  ui: RunningServer;
  agent: RunningServer | null;
}

export interface CollectorServerOptions extends CollectorRuntimeOptions {
  uiPort: number;
  webRoot?: string;
  openDocument?: (documentId: string) => void;
}

/** A runtime serving its services over the UI and Agent HTTP listeners. */
export type CollectorServer = CollectorRuntime<HttpListeners>;

/** Starts the runtime of a process with its UI and Agent HTTP listeners. */
export function startCollectorServer(options: CollectorServerOptions): Promise<CollectorServer> {
  const { uiPort, webRoot, openDocument, ...runtime } = options;
  return CollectorRuntime.start(runtime, (services) => startHttpListeners(services, {
    port: uiPort, ...(webRoot ? { webRoot } : {}), ...(openDocument ? { openDocument } : {}),
  }));
}

async function startHttpListeners(
  services: RuntimeServices,
  ui: { port: number; webRoot?: string; openDocument?: (documentId: string) => void },
): Promise<HttpListeners> {
  const { agentConnection, extensionConnection, ...shared } = services;
  const { access } = agentConnection;
  let server: RunningServer | null = null;
  const openHost = ui.openDocument
    ? { openDocument: ui.openDocument }
    : { uiUrl: () => server?.url ?? null };
  const agent = await startAgentListener(agentConnection, extensionConnection, { ...shared, ...openHost });
  try {
    server = await startServer({ ...shared, ...openHost, port: ui.port, ...(ui.webRoot ? { webRoot: ui.webRoot } : {}), agentConnection: access, extensionConnection, pageLog: shared.log });
  } catch (error) {
    await access.close().catch(() => undefined);
    throw error;
  }
  const uiServer = server;
  return {
    ui: uiServer,
    agent,
    close: async () => {
      const closed = await Promise.allSettled([uiServer.close(), access.close()]);
      const failed = closed.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
