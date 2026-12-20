import { isRecord } from '../../../shared/lib/records.js';
import { defineSource } from '../../../shared/sources/define-source.js';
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
import { youtubeDeclaration, youtubeDetails, youtubeUrlCollection, type YouTubeDocumentMetadata } from './shared.js';
import { classifyYouTubeInput, parseYouTubeVideoUrl } from './url.js';
import { YtDlpCapture } from './ytdlp-capture.js';
import { YtDlpChannelSource } from './ytdlp-channel-source.js';
import { YtDlpRunner } from './ytdlp-runner.js';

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

const INVALID_YOUTUBE_METADATA = 'Invalid YouTube document metadata';

const youtube = defineSource({
  ...youtubeDeclaration,
  errorStatus: { no_subtitles: 422, video_unavailable: 422 },
  urlCollection: YOUTUBE_COLLECTION,
  details: {
    parse: youtubeDetails,
    errorMessage: INVALID_YOUTUBE_METADATA,
    write(details) {
      const subtitle: StoredSubtitle = { language_code: details.languageCode, kind: details.subtitleKind };
      if (details.languageName) subtitle.language_name = details.languageName;
      return { subtitle };
    },
    read(collector) {
      const raw = Object.hasOwn(collector, 'subtitle') ? collector.subtitle : undefined;
      if (!isRecord(raw)) throw new Error(INVALID_YOUTUBE_METADATA);
      const languageCode = Object.hasOwn(raw, 'language_code') ? raw.language_code : undefined;
      const languageName = Object.hasOwn(raw, 'language_name') ? raw.language_name : null;
      const subtitleKind = Object.hasOwn(raw, 'kind') ? raw.kind : undefined;
      const details = youtubeDetails({
        languageCode,
        languageName,
        subtitleKind,
      });
      if (!details) throw new Error(INVALID_YOUTUBE_METADATA);
      return details;
    },
  },
});

export const youtubeDefinition: SubscribingDefinition<CollectionPolicy> = youtube.definition;

export function transcriptItem(transcript: CapturedTranscript): CapturedItem<YouTubeDocumentMetadata> {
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
    details,
  };
}

export function transcriptDocument(transcript: CapturedTranscript): CapturedDocument<YouTubeDocumentMetadata> {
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
  return youtube.plugin({
    urlCollection: {
      async captureItem(ref, context: RequestContext) {
        return transcriptItem(await source.capture({ videoId: ref.key, canonicalUrl: ref.url }, context));
      },
      subscription: {
        resolveTarget: (url, context) => source.resolveChannel(url, context),
        listSubscriptionItems: (target, context) => channelItems(source, target, context),
      },
    },
  });
}

export function createYouTubePlugin(runtime: PluginRuntime): SubscribingPlugin<CollectionPolicy> {
  const runner = new YtDlpRunner({
    binaryPath: runtime.program('yt-dlp/yt-dlp', 'XR_COLLECTOR_YTDLP'),
    javaScriptRuntimePath: runtime.program('deno', 'XR_COLLECTOR_DENO'),
    gate: runtime.gate(YOUTUBE_PACING.group),
  });
  return youtubePlugin(youtubeSource(new YtDlpCapture(runner), new YtDlpChannelSource(runner)));
}
