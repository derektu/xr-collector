import type { FastifyInstance } from 'fastify';
import { createHttpApp, type HttpAppBaseOptions, type ServerListenerOptions } from './app.js';

export interface StartServerOptions extends HttpAppBaseOptions {
  port: number;
  listener?: ServerListenerOptions;
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const { port, listener, ...appOptions } = options;
  const app = await createHttpApp({
    ...appOptions,
    listener: { ...listener, allowedHosts: ['127.0.0.1', 'localhost'] },
  });
  const host = '127.0.0.1';
  try {
    await app.listen({ host, port });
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
