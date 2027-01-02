import type { PostPlatform } from './post.js';

const SITES: Readonly<Record<PostPlatform, readonly string[]>> = {
  x: ['x.com', 'twitter.com'],
  threads: ['threads.com', 'threads.net'],
};

export function platformAt(hostname: string): PostPlatform | null {
  const site = hostname.replace(/^(?:www|mobile)\./u, '');
  if (SITES.x.includes(site)) return 'x';
  if (SITES.threads.includes(site)) return 'threads';
  return null;
}

export function belongsTo(platform: PostPlatform, hostname: string): boolean {
  return SITES[platform].some((site) => hostname === site || hostname.endsWith(`.${site}`));
}
