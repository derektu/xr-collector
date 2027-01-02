import type {
  API_ROUTES,
  DocumentOpenResponse,
  PageDocumentStatus,
  PageSubmissionRequest,
  PageSubmissionResponse,
  PostSubmissionRequest,
  PostSubmissionResponse,
} from '../../shared/api/api-routes.js';
import type { ExtensionCheck, ExtensionConnection, ExtensionKeyPrefix } from '../../shared/api/device-types.js';
import { deadline } from './deadline.js';

export type { DocumentOpenResponse, PageDocumentStatus, PageSubmissionRequest, PageSubmissionResponse, PostSubmissionResponse };

export type CheckResult =
  | { state: 'connected' }
  | { state: 'vault_unavailable'; message: string }
  | { state: 'invalid' }
  | { state: 'not_running' };

export type ApiCallResult<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'invalid' }
  | { kind: 'not_running' }
  | { kind: 'vault_unavailable'; message: string }
  | { kind: 'failed'; message: string };

const KEY_PREFIX: ExtensionKeyPrefix = 'xr-extension-';
const CHECK_TIMEOUT_MS = 5000;
const SUBMIT_TIMEOUT_MS = 30_000;
const CHECK_PATH: typeof API_ROUTES.extensionCheck.path = '/api/extension/check';
const SUBMIT_PAGE_PATH: typeof API_ROUTES.submitPage.path = '/api/pages';
const SUBMIT_POST_PATH: typeof API_ROUTES.submitPost.path = '/api/posts';
const OPEN_DOCUMENT_PATH: typeof API_ROUTES.openDocument.path = '/api/documents/:id/open';
const DEFAULT_VAULT_UNAVAILABLE = '知識庫目前無法使用。';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseExtensionToken(value: unknown): ExtensionConnection['token'] | null {
  if (typeof value !== 'string' || !value.startsWith(KEY_PREFIX) || value.length === KEY_PREFIX.length) return null;
  return `${KEY_PREFIX}${value.slice(KEY_PREFIX.length)}`;
}

export function parseConnection(text: string): ExtensionConnection | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!isRecord(value)) return null;
  const { url, token: rawToken } = value;
  const token = parseExtensionToken(rawToken);
  if (typeof url !== 'string' || !token) return null;
  let address: URL;
  try { address = new URL(url); } catch { return null; }
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port || address.pathname !== '/' || address.search) return null;
  return { url: address.origin, token };
}

export function isSupportedPageUrl(url: string | undefined): url is string {
  if (!url) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

export async function checkConnection(connection: ExtensionConnection, send: typeof fetch = fetch): Promise<CheckResult> {
  let response: Response;
  try {
    response = await send(`${connection.url}${CHECK_PATH}`, {
      headers: { authorization: `Bearer ${connection.token}` },
      cache: 'no-store',
      signal: deadline(CHECK_TIMEOUT_MS),
    });
  } catch {
    return { state: 'not_running' };
  }
  if (response.status === 401) return { state: 'invalid' };
  if (!response.ok) return { state: 'not_running' };
  const check = parseExtensionCheck(await readJson(response));
  if (!check) return { state: 'not_running' };
  if (!check.vaultReady) return { state: 'vault_unavailable', message: check.vaultMessage };
  return { state: 'connected' };
}

export async function submitPage(
  connection: ExtensionConnection,
  page: PageSubmissionRequest,
  send: typeof fetch = fetch,
): Promise<ApiCallResult<PageSubmissionResponse>> {
  return submit<PageSubmissionResponse>(connection, SUBMIT_PAGE_PATH, page, '無法加入這個頁面。', send);
}

export async function submitPost(
  connection: ExtensionConnection,
  post: PostSubmissionRequest,
  send: typeof fetch = fetch,
): Promise<ApiCallResult<PostSubmissionResponse>> {
  return submit<PostSubmissionResponse>(connection, SUBMIT_POST_PATH, post, '無法加入這則貼文。', send);
}

function submit<T>(connection: ExtensionConnection, path: string, content: object, fallbackError: string, send: typeof fetch): Promise<ApiCallResult<T>> {
  return callApi<T>(
    () => send(`${connection.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(content),
      signal: deadline(SUBMIT_TIMEOUT_MS),
    }),
    fallbackError,
  );
}

export async function openDocument(
  connection: ExtensionConnection,
  id: string,
  send: typeof fetch = fetch,
): Promise<ApiCallResult<DocumentOpenResponse>> {
  const path = OPEN_DOCUMENT_PATH.replace(':id', encodeURIComponent(id));
  return callApi<DocumentOpenResponse>(
    () => send(`${connection.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}` },
      cache: 'no-store',
      signal: deadline(CHECK_TIMEOUT_MS),
    }),
    '無法開啟這份文件。',
  );
}

async function callApi<T>(request: () => Promise<Response>, fallbackError: string): Promise<ApiCallResult<T>> {
  let response: Response;
  try {
    response = await request();
  } catch {
    return { kind: 'not_running' };
  }
  if (response.status === 401) return { kind: 'invalid' };
  const body = await readJson(response);
  if (response.ok && body !== null) return { kind: 'ok', data: body as T };
  const error = extractError(body);
  if ((response.status === 503 && error.code === 'vault_not_ready') || (response.status === 409 && error.code === 'vault_busy')) {
    return { kind: 'vault_unavailable', message: error.message || DEFAULT_VAULT_UNAVAILABLE };
  }
  if (response.status === 413) {
    return { kind: 'failed', message: error.message || '請求內容過大。' };
  }
  return { kind: 'failed', message: error.message || fallbackError };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function parseExtensionCheck(value: unknown): ExtensionCheck | null {
  if (!isRecord(value)) return null;
  const { appVersion, vaultReady, vaultMessage } = value;
  if (typeof vaultReady !== 'boolean') return null;
  const version = typeof appVersion === 'string' ? appVersion : '';
  if (vaultReady) return { appVersion: version, vaultReady: true };
  const message = typeof vaultMessage === 'string' && vaultMessage.trim() ? vaultMessage : DEFAULT_VAULT_UNAVAILABLE;
  return { appVersion: version, vaultReady: false, vaultMessage: message };
}

function extractError(body: unknown): { code?: string; message?: string } {
  if (!isRecord(body)) return {};
  const error = body.error;
  if (!isRecord(error)) return {};
  const { code, message } = error;
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' && message.trim() ? { message } : {}),
  };
}
