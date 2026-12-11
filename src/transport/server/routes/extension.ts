import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES, type PathRequest } from '../../../shared/api/api-routes.js';
import type { BuildInfo } from '../../../shared/api/update-types.js';
import type { ExtensionConnectionAccess } from '../../../app/runtime/index.js';
import { serve } from '../api-route.js';

export function registerExtensionRoutes(app: FastifyInstance, extension: ExtensionConnectionAccess, buildInfo: BuildInfo): void {
  serve(app, API_ROUTES.extension, async () => ({ extension: extension.status() }));
  serve(app, API_ROUTES.extensionConnection, async () => ({ connection: extension.connection() }));
  serve(app, API_ROUTES.resetExtensionKey, async () => ({ connection: await extension.resetKey(), extension: extension.status() }));
  serve(app, API_ROUTES.installExtension, async (request: FastifyRequest<{ Body: PathRequest | undefined }>) =>
    ({ extension: await extension.install(request.body?.path) }));
  serve(app, API_ROUTES.extensionCheck, async () => ({ appVersion: buildInfo.version }));
}
