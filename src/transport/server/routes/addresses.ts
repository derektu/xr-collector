import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { RecognitionIntent } from '../../../shared/sources/source-info-types.js';
import { addressOwner, forIntent, type SourceTypeDeclaration } from '../../../domain/sources/index.js';

export function requiredUrl(value: unknown, prompt: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CollectorError('invalid_request', prompt);
  return value;
}

export function ownedAddress(recognizers: readonly SourceTypeDeclaration[], value: string, intent?: RecognitionIntent): { type: string; input: string } {
  const { input, url, owner } = addressOwner(value, forIntent(recognizers, intent));
  if (!owner) {
    if (intent === 'subscribe' && addressOwner(value, recognizers).owner) throw new CollectorError('invalid_subscription', '這個網址不能訂閱。');
    throw url
      ? new CollectorError('unsupported_url', '目前還不支援這個網站的網址。')
      : new CollectorError('invalid_url', '請貼上完整網址，例如 https:// 開頭的網址。');
  }
  return { type: owner.id, input };
}

export function requestedIntent(value: unknown): RecognitionIntent | undefined {
  if (value === undefined || value === 'collect' || value === 'subscribe') return value;
  throw new CollectorError('invalid_request', 'intent 只接受 collect 或 subscribe。');
}
