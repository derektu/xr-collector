import type { FastifyInstance } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import type { BuildInfo } from '../../../shared/api/update-types.js';
import type { VaultSetup } from '../../../shared/vault/vault-types.js';
import type { ExtensionConnectionAccess } from '../../../app/runtime/index.js';
import { serve } from '../api-route.js';

function extensionVaultMessage(notReadyMessage: string, vaultSetup?: VaultSetup): string {
  if (!vaultSetup) return notReadyMessage;
  const status = vaultSetup.status();
  return (status.state === 'not_ready' ? status.failure?.reason : undefined) ?? '尚未設定知識庫。';
}

export function registerExtensionRoutes(
  app: FastifyInstance,
  extension: ExtensionConnectionAccess,
  buildInfo: BuildInfo,
  notReady?: () => string | null,
  vaultSetup?: VaultSetup,
): void {
  serve(app, API_ROUTES.extension, async () => ({ extension: extension.status() }));
  serve(app, API_ROUTES.extensionConnection, async () => ({ connection: extension.connection() }));
  serve(app, API_ROUTES.resetExtensionKey, async () => ({ connection: await extension.resetKey(), extension: extension.status() }));
  serve(app, API_ROUTES.extensionCheck, async () => {
    const rawMessage = notReady?.() ?? null;
    if (rawMessage === null) return { appVersion: buildInfo.version, vaultReady: true };
    return { appVersion: buildInfo.version, vaultReady: false, vaultMessage: extensionVaultMessage(rawMessage, vaultSetup) };
  });
}
