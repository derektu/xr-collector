import {
  CollectorRuntime, type CollectorRuntimeOptions, type RuntimeListeners, type RuntimeServices,
} from '../../app/runtime/index.js';
import { throwFirstRejection } from '../../shared/lib/serial.js';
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
  const { agentConnection, extensionConnection } = services;
  const { access } = agentConnection;
  let server: RunningServer | null = null;
  const sharedDevice = {
    log: services.log,
    changes: services.changes,
    connectivity: services.connectivity,
    notifications: services.notifications,
    runtimeStatus: services.runtimeStatus,
    notReady: services.notReady,
    vaultSetup: services.vaultSetup,
    ...(services.loginStartup ? { loginStartup: services.loginStartup } : {}),
    ...(services.updates ? { updates: services.updates } : {}),
  };
  const sharedListener = {
    buildInfo: services.buildInfo,
    ...(ui.openDocument ? { openDocument: ui.openDocument } : { uiUrl: () => server?.url ?? null }),
  };
  const agent = await startAgentListener(agentConnection, extensionConnection, {
    sources: services.sources,
    vault: services.vault,
    device: sharedDevice,
    listener: sharedListener,
  });
  try {
    server = await startServer({
      sources: services.sources,
      vault: services.vault,
      device: { ...sharedDevice, agentConnection: access, extensionConnection, pageLog: services.log },
      listener: { ...sharedListener, ...(ui.webRoot ? { webRoot: ui.webRoot } : {}) },
      port: ui.port,
    });
  } catch (error) {
    await access.close().catch(() => undefined);
    throw error;
  }
  const uiServer = server;
  return {
    ui: uiServer,
    agent,
    close: async () => {
      throwFirstRejection(await Promise.allSettled([uiServer.close(), access.close()]));
    },
  };
}
