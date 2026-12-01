import { createHash } from 'node:crypto';
import normalizeUrl from 'normalize-url';
import { CollectorError } from '../../../shared/lib/collector-error.js';

const NORMALIZE = {
  stripHash: true,
  stripWWW: false,
  removeQueryParameters: [/^utm_\w+/iu, 'fbclid', 'gclid'],
  removeTrailingSlash: false,
  removeSingleSlash: false,
  removeDirectoryIndex: false,
  sortQueryParameters: false,
  stripProtocol: false,
} as const;

export function pageAddress(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new CollectorError('invalid_url', '請輸入有效的網址。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new CollectorError('unsupported_url', '只支援 http 或 https 網址。');
  return normalizeUrl(url.href, NORMALIZE);
}

export function pageKey(address: string): string {
  return createHash('sha256').update(address).digest('hex').slice(0, 16);
}

export function siteHost(address: string): string {
  return new URL(address).hostname.replace(/^www\./u, '');
}

export function trustedCanonical(canonical: string | null, fetched: string): string {
  if (!canonical) return fetched;
  let url: URL;
  try {
    url = new URL(canonical);
  } catch {
    return fetched;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return fetched;
  if (siteHost(url.href) !== siteHost(fetched)) return fetched;
  return pointsAtSiteRootInstead(url, new URL(fetched)) ? fetched : url.href;
}

function pointsAtSiteRootInstead(canonical: URL, fetched: URL): boolean {
  return canonical.pathname === '/' && fetched.pathname !== '/';
}
