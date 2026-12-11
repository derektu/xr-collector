import type { API_ROUTES } from '../../shared/api/api-routes.js';
import type { ExtensionConnection, ExtensionKeyPrefix } from '../../shared/api/device-types.js';
import { deadline } from './deadline.js';

export type CheckResult = 'connected' | 'invalid' | 'not_running';

const KEY_PREFIX: ExtensionKeyPrefix = 'xr-extension-';
const CHECK_TIMEOUT_MS = 5000;
const CHECK_PATH: typeof API_ROUTES.extensionCheck.path = '/api/extension/check';

export function parseConnection(text: string): ExtensionConnection | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const { url, token } = value as Record<string, unknown>;
  if (typeof url !== 'string' || typeof token !== 'string' || !token.startsWith(KEY_PREFIX) || token.length === KEY_PREFIX.length) return null;
  let address: URL;
  try { address = new URL(url); } catch { return null; }
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port || address.pathname !== '/' || address.search) return null;
  return { url: address.origin, token: token as ExtensionConnection['token'] };
}

export async function checkConnection(connection: ExtensionConnection, send: typeof fetch = fetch): Promise<CheckResult> {
  let response: Response;
  try {
    response = await send(`${connection.url}${CHECK_PATH}`, { headers: { authorization: `Bearer ${connection.token}` }, cache: 'no-store',
      signal: deadline(CHECK_TIMEOUT_MS) });
  } catch {
    return 'not_running';
  }
  if (response.ok) return 'connected';
  return response.status === 401 ? 'invalid' : 'not_running';
}
