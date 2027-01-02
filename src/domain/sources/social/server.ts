import { CollectorError } from '../../../shared/lib/collector-error.js';
import { defineSource } from '../../../shared/sources/define-source.js';
import type { ProvidedPost } from '../../../shared/sources/post-types.js';
import type { SourceEntry } from '../../../shared/sources/source-contract.js';
import { postDocument } from './post-document.js';
import { socialDeclarations, type SocialPlatform } from './shared.js';

const SITES: Readonly<Record<SocialPlatform, readonly string[]>> = {
  x: ['x.com', 'twitter.com'],
  threads: ['threads.com', 'threads.net'],
  facebook: ['facebook.com'],
};

function onSite(url: string, sites: readonly string[]): boolean {
  const { hostname } = new URL(url);
  return sites.some((site) => hostname === site || hostname.endsWith(`.${site}`));
}

function socialEntry(declaration: (typeof socialDeclarations)[number]): SourceEntry {
  const source = defineSource(declaration);
  const capturePost = (post: ProvidedPost) => {
    if (!declaration.item.keyPattern.test(post.id)) throw new CollectorError('invalid_request', `id 不是 ${declaration.label} 的貼文編號。`);
    if (!onSite(post.url, SITES[declaration.id])) throw new CollectorError('invalid_request', `url 不是 ${declaration.label} 的網址。`);
    return postDocument(post);
  };
  return { definition: source.definition, create: () => ({ ...source.plugin(), capturePost }) };
}

export const socialEntries: Readonly<Record<string, SourceEntry>> = Object.fromEntries(
  socialDeclarations.map((declaration) => [declaration.id, socialEntry(declaration)]),
);
