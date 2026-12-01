import type {
  CapturedDocument,
  CapturedItem,
  FailureClass,
  ListedItem,
  PacingDeclaration,
  PluginRuntime,
  RequestContext,
  SubscribingDefinition,
  SubscribingPlugin,
  SubscriptionDefinition,
  SubscriptionTarget,
  UrlCollectionDefinition,
} from '../../../shared/sources/source-contract.js';
import { youtubeSource, type CapturedTranscript, type DiscoveredYouTubeVideo, type RequestOptions, type YouTubeSource } from './adapter.js';
import type { CollectionPolicy } from './settings.js';
import { youtubeDeclaration, youtubeUrlCollection, type YouTubeDocumentMetadata } from './shared.js';
import { classifyYouTubeInput, parseYouTubeVideoUrl } from './url.js';
import { YtDlpCapture } from './ytdlp-capture.js';
import { YtDlpChannelSource } from './ytdlp-channel-source.js';

export const LISTING_PAGE = 50;
export const LISTING_SCAN_LIMIT = 200;

const FAILURES: Readonly<Record<string, FailureClass>> = {
  network_error: 'retry_now',
  rate_limited: 'rate_limited',
  no_subtitles: 'retry_next_check',
  capture_failed: 'retry_next_check',
  video_unavailable: 'skip',
};

interface StoredSubtitle {
  language_code: string;
  language_name?: string;
  kind: YouTubeDocumentMetadata['subtitleKind'];
}

export const YOUTUBE_PACING: PacingDeclaration = {
  group: 'youtube',
  label: 'YouTube',
  waitRangeMs: { min: 4_000, max: 12_000 },
  envVar: 'XR_COLLECTOR_YOUTUBE_WAIT_MS',
};

const YOUTUBE_SUBSCRIPTION: SubscriptionDefinition<CollectionPolicy> = {
  ...youtubeUrlCollection.subscription,
  storage: {
    subscriptionsFile: 'settings/youtube-channels.json',
    version: 3,
    listKey: 'channels',
    outOfRangeKeyField: 'videoId',
    description: 'YouTube channel',
  },
};

const YOUTUBE_COLLECTION: UrlCollectionDefinition<CollectionPolicy> & { subscription: SubscriptionDefinition<CollectionPolicy> } = {
  ...youtubeUrlCollection,
  classify(input) {
    const classified = classifyYouTubeInput(input);
    return classified.kind === 'video'
      ? { kind: 'item', ref: { key: classified.video.videoId, url: classified.video.canonicalUrl, title: null } }
      : { kind: 'subscription', url: classified.url };
  },
  parseItem(url) {
    const video = parseYouTubeVideoUrl(url);
    return { key: video.videoId, url: video.canonicalUrl, title: null };
  },
  classifyFailure: (error) => FAILURES[error.code] ?? 'skip',
  pacing: YOUTUBE_PACING,
  subscription: YOUTUBE_SUBSCRIPTION,
};

export const youtubeDefinition: SubscribingDefinition<CollectionPolicy> = {
  ...youtubeDeclaration,
  errorStatus: { no_subtitles: 422, video_unavailable: 422 },
  urlCollection: YOUTUBE_COLLECTION,
  frontmatter: {
    write(details) {
      const youtube = details as unknown as YouTubeDocumentMetadata;
      const subtitle: StoredSubtitle = { language_code: youtube.languageCode, kind: youtube.subtitleKind };
      if (youtube.languageName) subtitle.language_name = youtube.languageName;
      return { subtitle };
    },
    read(collector) {
      const subtitle = collector.subtitle as StoredSubtitle;
      const details: YouTubeDocumentMetadata = {
        languageCode: subtitle.language_code,
        languageName: subtitle.language_name ?? null,
        subtitleKind: subtitle.kind,
      };
      return details as unknown as Record<string, unknown>;
    },
  },
};

export function transcriptItem(transcript: CapturedTranscript): CapturedItem {
  const details: YouTubeDocumentMetadata = {
    languageCode: transcript.languageCode,
    languageName: transcript.languageName,
    subtitleKind: transcript.subtitleKind,
  };
  return {
    key: transcript.videoId,
    sourceUrl: transcript.sourceUrl,
    title: transcript.title,
    publisher: { id: transcript.channelId, name: transcript.channelTitle },
    publishedAt: transcript.publishedAt,
    bodyMarkdown: transcript.bodyMarkdown,
    contentExtent: 'full',
    details: details as unknown as Record<string, unknown>,
  };
}

export function transcriptDocument(transcript: CapturedTranscript): CapturedDocument {
  return { sourceType: youtubeDefinition.id, ...transcriptItem(transcript) };
}

function listedItem(video: DiscoveredYouTubeVideo): ListedItem {
  return { key: video.id, url: video.url, title: video.title, publishedAt: video.publishedAt, eligible: !video.upcoming };
}

export async function* listChannelVideos(source: Pick<YouTubeSource, 'discover'>, channel: SubscriptionTarget, request: RequestOptions = {}): AsyncGenerator<DiscoveredYouTubeVideo> {
  for (let offset = 0; offset < LISTING_SCAN_LIMIT; offset += LISTING_PAGE) {
    const page = await source.discover(channel, { offset, limit: LISTING_PAGE }, request);
    yield* page;
    if (page.length < LISTING_PAGE) return;
  }
}

export async function* channelItems(source: Pick<YouTubeSource, 'discover'>, channel: SubscriptionTarget, request: RequestOptions = {}): AsyncGenerator<ListedItem> {
  for await (const video of listChannelVideos(source, channel, request)) yield listedItem(video);
}

export function youtubePlugin(source: YouTubeSource): SubscribingPlugin<CollectionPolicy> {
  return {
    ...youtubeDefinition,
    urlCollection: {
      ...YOUTUBE_COLLECTION,
      async captureItem(ref, context: RequestContext) {
        return transcriptItem(await source.capture({ videoId: ref.key, canonicalUrl: ref.url }, context));
      },
      subscription: {
        ...YOUTUBE_SUBSCRIPTION,
        resolveTarget: (url, context) => source.resolveChannel(url, context),
        listSubscriptionItems: (target, context) => channelItems(source, target, context),
      },
    },
  };
}

export function createYouTubePlugin(runtime: PluginRuntime): SubscribingPlugin<CollectionPolicy> {
  const ytdlp = {
    binaryPath: runtime.program('yt-dlp/yt-dlp', 'XR_COLLECTOR_YTDLP'),
    javaScriptRuntimePath: runtime.program('deno', 'XR_COLLECTOR_DENO'),
    gate: runtime.gate(YOUTUBE_PACING.group),
  };
  return youtubePlugin(youtubeSource(new YtDlpCapture(ytdlp), new YtDlpChannelSource(ytdlp)));
}
