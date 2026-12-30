import type { DocumentVault, NewDocument } from '../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, unusedVaultWrite } from './document-vault-stubs.js';
import type { DocumentKey, DocumentStatus, SavedDocument } from '../../src/shared/documents/document-types.js';
import { CollectorError } from '../../src/shared/lib/collector-error.js';
import type { SubscriptionRecord } from '../../src/shared/subscriptions/subscription-types.js';
import type {
  CaptureOptions,
  DiscoveredYouTubeVideo,
  ListingPage,
  ResolvedYouTubeChannel,
  YouTubeSource,
  CapturedTranscript,
} from '../../src/domain/sources/youtube/adapter.js';
import { publishedSince } from '../../src/shared/documents/published.js';
import { HeldCaptures } from './held-captures.js';
import type {
  YouTubeVideoRef,
} from '../../src/domain/sources/youtube/url.js';
import { PRODUCT_SOURCES } from './product-sources.js';

const DAY_MS = 24 * 60 * 60_000;

export interface SyntheticVideo {
  id: string;
  /** Exact publish time, as single-video metadata reports it. */
  publishedAt: string;
  /** What the channel listing shows; defaults to the exact time. */
  listedAt?: string | null;
  upcoming?: boolean;
}

/** An 11-character video ID made from a prefix and a number. */
export function syntheticId(prefix: string, index: number): string {
  return `${prefix}${String(index).padStart(11 - prefix.length, '0')}`;
}

/** A channel ID in YouTube's `UC` + 22 characters shape. */
export function syntheticChannelId(name: string): string {
  return `UC${name.padEnd(22, 'x')}`.slice(0, 24);
}

/**
 * Synthetic YouTube channels for contract tests: listings are newest first and carry approximate
 * dates; captures check the exact date and wait while `holdCaptures` is set.
 */
export class SyntheticYouTube implements YouTubeSource {
  readonly channels = new Map<string, { title: string; videos: SyntheticVideo[] }>();
  readonly captures: string[] = [];
  readonly listingRequests: Array<{ channelId: string } & ListingPage> = [];
  /** Captures of these videos fail with the given error. */
  readonly failures = new Map<string, CollectorError>();
  holdCaptures = false;
  holdDiscovery: Promise<void> | null = null;
  discoveryFailure: CollectorError | null = null;
  readonly holds = new HeldCaptures();

  addChannel(name: string, title = `合成頻道 ${name}`): string {
    const id = syntheticChannelId(name);
    this.channels.set(id, { title, videos: [] });
    return id;
  }

  /** Publishes videos at the top of the listing; `ages` are days before `now`, newest first. */
  publish(channelId: string, prefix: string, now: Date, ages: number[], first = 0): string[] {
    const channel = this.channels.get(channelId)!;
    const added = ages.map((age, index) => ({
      id: syntheticId(prefix, first + index),
      publishedAt: new Date(now.getTime() - age * DAY_MS).toISOString(),
    }));
    channel.videos = [...added, ...channel.videos];
    return added.map((video) => video.id);
  }

  async resolveChannel(url: string): Promise<ResolvedYouTubeChannel> {
    const byId = /\/channel\/([^/]+)/u.exec(url)?.[1];
    const id = byId ?? syntheticChannelId(url.split('/').pop()!.replace('@', ''));
    const channel = this.channels.get(id);
    if (!channel) throw new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。');
    return { id, title: channel.title, url: `https://www.youtube.com/channel/${id}/videos` };
  }

  async discover(channel: SubscriptionRecord, page: ListingPage): Promise<DiscoveredYouTubeVideo[]> {
    this.listingRequests.push({ channelId: channel.id, ...page });
    if (this.holdDiscovery) await this.holdDiscovery;
    if (this.discoveryFailure) throw this.discoveryFailure;
    const videos = this.channels.get(channel.id)?.videos ?? [];
    return videos.slice(page.offset, page.offset + page.limit).map((video) => ({
      id: video.id,
      title: `合成影片 ${video.id}`,
      url: `https://www.youtube.com/watch?v=${video.id}`,
      publishedAt: video.listedAt === undefined ? video.publishedAt : video.listedAt,
      upcoming: video.upcoming ?? false,
    }));
  }

  async capture(video: YouTubeVideoRef, options: CaptureOptions = {}): Promise<CapturedTranscript> {
    const found = [...this.channels.entries()].flatMap(([channelId, channel]) =>
      channel.videos.filter((candidate) => candidate.id === video.videoId).map((candidate) => ({ channelId, channel, candidate })))[0];
    if (!found) throw new CollectorError('video_unavailable', '影片不存在。');
    if (options.publishedNotBefore && !publishedSince(found.candidate.publishedAt, options.publishedNotBefore)) {
      throw new CollectorError('out_of_range', '這支影片的發布時間早於收集範圍。');
    }
    this.captures.push(video.videoId);
    const failure = this.failures.get(video.videoId);
    if (failure) throw failure;
    if (this.holdCaptures) await this.holds.hold(video.videoId);
    return {
      videoId: video.videoId, sourceUrl: video.canonicalUrl, title: `合成影片 ${video.videoId}`,
      channelId: found.channelId, channelTitle: found.channel.title, publishedAt: found.candidate.publishedAt,
      languageCode: 'zh-Hant', languageName: '中文', subtitleKind: 'manual', bodyMarkdown: '合成字幕',
    };
  }

  release(id: string): void {
    this.holds.release(id);
  }

}

/** Documents kept in memory, newest collection first, stamped with a controllable clock. */
export class MemoryDocuments extends MemoryListing implements DocumentVault {
  readonly sources = PRODUCT_SOURCES;
  readonly documents = new Map<string, SavedDocument>();
  saves = 0;

  constructor(readonly now: () => Date = () => new Date()) {
    super();
  }

  async getByKey(key: DocumentKey): Promise<SavedDocument | null> {
    return this.documents.get(key.sourceId) ?? null;
  }

  async add(
    capture: NewDocument,
    options: { status?: DocumentStatus; collectedAt?: Date } = {},
  ): Promise<SavedDocument> {
    this.saves += 1;
    const collectedAt = (options.collectedAt ?? this.now()).toISOString();
    const document: SavedDocument = {
      id: `${capture.sourceType}:${capture.key}`, type: 'Transcript', title: capture.title, sourceUrl: capture.sourceUrl,
      sourceType: capture.sourceType, sourceId: capture.key, publisher: capture.publisher,
      publishedAt: capture.publishedAt, collectedAt, updatedAt: collectedAt, revision: 'rev-test',
      status: options.status ?? 'published', contentExtent: 'full',
      details: capture.details,
      bodyMarkdown: capture.bodyMarkdown,
    };
    this.documents.set(capture.key, document);
    return document;
  }

  protected held() {
    return this.documents.values();
  }

  async read(id: string): Promise<SavedDocument | null> {
    return [...this.documents.values()].find((document) => document.id === id) ?? null;
  }

  readonly writeEdit = unusedVaultWrite;
  readonly trash = EMPTY_TRASH;
}
