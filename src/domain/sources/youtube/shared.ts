import { isRecord } from '../../../shared/lib/records.js';
import type { SourcePluginDeclaration, SubscriptionDeclaration, UrlCollectionDeclaration } from '../../../shared/sources/source-contract.js';
import type { SubtitleKind } from './adapter.js';
import { type CollectionPolicy, YOUTUBE_SETTINGS } from './settings.js';
import { normalizeYouTubeAddress, ownsYouTubeInput, VIDEO_ID_PATTERN, videoUrl } from './url.js';

export interface YouTubeDocumentMetadata {
  languageCode: string;
  languageName: string | null;
  subtitleKind: SubtitleKind;
}

export function youtubeDetails(value: unknown): YouTubeDocumentMetadata | null {
  if (!isRecord(value)) return null;
  const languageCode = Object.hasOwn(value, 'languageCode') ? value.languageCode : undefined;
  const languageName = Object.hasOwn(value, 'languageName') ? value.languageName : undefined;
  const subtitleKind = Object.hasOwn(value, 'subtitleKind') ? value.subtitleKind : undefined;
  if (typeof languageCode !== 'string' || languageCode.length === 0) return null;
  if (languageName !== null && typeof languageName !== 'string') return null;
  if (subtitleKind !== 'manual' && subtitleKind !== 'automatic') return null;
  return { languageCode, languageName, subtitleKind };
}

export function subtitleLine(details: YouTubeDocumentMetadata | null): string | null {
  if (!details) return null;
  const language = details.languageName ?? details.languageCode;
  return `字幕：${language}・${details.subtitleKind === 'manual' ? '人工字幕' : '自動字幕'}`;
}

export const youtubeUrlCollection: UrlCollectionDeclaration<CollectionPolicy> & { subscription: SubscriptionDeclaration<CollectionPolicy> } = {
  kinds: [
    { id: 'video', label: 'YouTube 影片', capability: 'single', itemNoun: '影片' },
    { id: 'channel', label: 'YouTube 頻道', capability: 'subscription', itemNoun: '影片' },
  ],
  requiresLogin: false,
  jobKindNames: { item: 'video', check: 'channel', add: 'channel-add' },
  prompts: {
    anyInputHint: '請輸入 YouTube 影片網址、頻道網址或 @handle。',
    itemInputHint: '請輸入 YouTube 影片網址。',
    subscriptionInputHint: '請輸入 YouTube 頻道網址或 @handle。',
    itemPlaceholder: '貼上 YouTube 影片網址',
    subscriptionPlaceholder: '貼上 YouTube 頻道網址或 @handle',
    itemCardText: '收集這支影片的字幕，加入知識庫。',
  },
  owns: ownsYouTubeInput,
  subscription: {
    targetNoun: '頻道',
    normalizeAddress: normalizeYouTubeAddress,
    ...YOUTUBE_SETTINGS,
  },
};

export const youtubeDeclaration: SourcePluginDeclaration<CollectionPolicy> = {
  id: 'youtube',
  label: 'YouTube',
  icon: 'youtube',
  item: {
    noun: '影片',
    measureWord: '支',
    keyPattern: VIDEO_ID_PATTERN,
    documentType: 'Transcript',
    urlForKey: videoUrl,
    openOriginalLabel: '開啟原始影片',
  },
  documentDetailLine: (document) => subtitleLine(youtubeDetails(document.details)),
  failureLabels: {
    no_subtitles: '沒有字幕', video_unavailable: '影片不存在', network_error: '網路錯誤', capture_failed: '收集失敗', rate_limited: 'YouTube 限制連線',
  },
  urlCollection: youtubeUrlCollection,
};
