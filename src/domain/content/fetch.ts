import { CollectorError } from '../../shared/lib/collector-error.js';
import { deadline } from '../../shared/lib/time.js';

export interface FetchedText {
  url: string;
  text: string;
  mediaType: string;
}

export type RefusalReason = 'not_found' | 'denied' | 'too_large' | 'unsupported_type';

export interface Refusal {
  reason: RefusalReason;
  status: number;
  mediaType: string;
}

export interface FetchRequest {
  userAgent: string;
  accept: string;
  signal?: AbortSignal | undefined;
  /** The media types whose body is read; any other is refused as `unsupported_type` before its body. Every type when absent. */
  reads?(mediaType: string): boolean;
  /** The error that a refused answer throws, in the caller's words. */
  refused(refusal: Refusal): CollectorError;
}

const FETCH_TIMEOUT_MS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;

export async function fetchText(url: string, request: FetchRequest): Promise<FetchedText> {
  const { signal } = request;
  const timeout = deadline(FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: request.accept, 'user-agent': request.userAgent },
      redirect: 'follow',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new CollectorError('network_error', '無法連線到這個網站，請稍後再試。', { cause: error });
  }
  const contentType = response.headers.get('content-type');
  const mediaType = (contentType?.split(';')[0] ?? '').trim().toLowerCase();
  const refuse = async (reason: RefusalReason): Promise<never> => {
    await response.body?.cancel().catch(() => undefined);
    throw request.refused({ reason, status: response.status, mediaType });
  };
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    throw new CollectorError('rate_limited', '這個網站暫時限制連線。');
  }
  if (response.status === 404 || response.status === 410) return refuse('not_found');
  if (response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    throw new CollectorError('network_error', `網站暫時無法回應（HTTP ${response.status}）。`);
  }
  if (!response.ok) return refuse('denied');
  if (request.reads && !request.reads(mediaType)) return refuse('unsupported_type');
  let bytes: Uint8Array | null;
  try {
    bytes = await readLimited(response);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new CollectorError('network_error', '讀取網站內容時連線中斷。', { cause: error });
  }
  if (!bytes) return refuse('too_large');
  return { url: response.url || url, text: decode(bytes, contentType), mediaType };
}

async function readLimited(response: Response): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decode(bytes: Uint8Array, contentType: string | null): string {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  const charset = contentType?.match(/charset=["']?([\w-]+)/iu)?.[1]
    ?? head.match(/<\?xml[^>]*encoding=["']([\w-]+)["']/iu)?.[1]
    ?? head.match(/<meta[^>]*charset=["']?([\w-]+)/iu)?.[1]
    ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}
