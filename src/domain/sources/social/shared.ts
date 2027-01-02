import type { SourceDeclarationBase } from '../../../shared/sources/source-contract.js';

export type SocialPlatform = 'x' | 'threads' | 'facebook';

interface PlatformWords {
  label: string;
  keyPattern: RegExp;
  plannedSubscriptionLabel?: string;
}

function declare(id: SocialPlatform, { label, keyPattern, plannedSubscriptionLabel }: PlatformWords): SourceDeclarationBase & { id: SocialPlatform } {
  return {
    id,
    label,
    icon: id,
    item: { noun: '貼文', measureWord: '則', keyPattern, documentType: 'Post', openOriginalLabel: '開啟原始貼文' },
    documentDetailLine: (document) => document.contentExtent === 'partial' ? '內文不完整' : null,
    ...(plannedSubscriptionLabel ? { plannedSubscriptionLabel } : {}),
  };
}

export const socialDeclarations = [
  declare('x', { label: 'X', keyPattern: /^[1-9]\d{0,19}$/u, plannedSubscriptionLabel: 'X 帳號' }),
  declare('threads', { label: 'Threads', keyPattern: /^[A-Za-z0-9_-]{5,64}$/u }),
  declare('facebook', { label: 'Facebook', keyPattern: /^[A-Za-z0-9_-]{5,160}$/u, plannedSubscriptionLabel: 'Facebook 粉專' }),
];
