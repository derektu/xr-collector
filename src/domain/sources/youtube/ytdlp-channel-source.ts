import type {
  DiscoveredYouTubeVideo,
  ListingPage,
  RequestOptions,
  ResolvedYouTubeChannel,
  YouTubeChannelSource,
} from './adapter.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isRecord } from '../../../shared/lib/records.js';
import type { SubscriptionTarget } from '../../../shared/sources/source-contract.js';
import { channelVideosUrl, VIDEO_ID_PATTERN, videoUrl } from './url.js';
import type { YtDlpRunner } from './ytdlp-runner.js';

interface YtDlpChannelEntry {
  id?: string;
  title?: string;
  channel_id?: string;
  timestamp?: number;
  release_timestamp?: number;
  live_status?: string;
}

interface YtDlpChannelInfo {
  id?: string;
  title?: string;
  channel?: string;
  channel_id?: string;
  uploader?: string;
  uploader_id?: string;
  entries?: YtDlpChannelEntry[];
}

export class YtDlpChannelSource implements YouTubeChannelSource {
  constructor(private readonly runner: YtDlpRunner) {}

  async resolve(inputUrl: string, options: RequestOptions = {}): Promise<ResolvedYouTubeChannel> {
    const url = channelVideosUrl(inputUrl);
    const info = await this.readInfo(url, { offset: 0, limit: 1 }, true, options);
    const id = channelIdFromInfo(info);
    const title = info.channel?.trim() || info.uploader?.trim() || info.title?.trim();
    if (!id || !title) {
      throw new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。');
    }
    return {
      id,
      title,
      url: `https://www.youtube.com/channel/${encodeURIComponent(id)}/videos`,
    };
  }

  async listVideos(channel: SubscriptionTarget, page: ListingPage, options: RequestOptions = {}): Promise<DiscoveredYouTubeVideo[]> {
    const info = await this.readInfo(channel.url, page, false, options);
    const seen = new Set<string>();
    return (info.entries ?? []).flatMap((entry) => {
      const id = entry.id?.trim();
      if (!id || !VIDEO_ID_PATTERN.test(id) || seen.has(id)) return [];
      seen.add(id);
      const timestamp = entry.timestamp ?? entry.release_timestamp;
      return [{
        id,
        title: entry.title?.trim() || `YouTube ${id}`,
        url: videoUrl(id),
        publishedAt: typeof timestamp === 'number' ? new Date(timestamp * 1000).toISOString() : null,
        upcoming: entry.live_status === 'is_upcoming' || entry.live_status === 'is_live',
      }];
    });
  }

  private async readInfo(
    url: string,
    page: ListingPage,
    resolvingChannel: boolean,
    options: RequestOptions,
  ): Promise<YtDlpChannelInfo> {
    let output: string;
    try {
      output = await this.runner.run([
        '--flat-playlist',
        // External: yt-dlp fills an approximate upload_date and timestamp for flat-playlist entries only with approximate_date.
        // https://github.com/yt-dlp/yt-dlp#youtubetab-youtube-playlists-channels-feeds-etc
        '--extractor-args',
        'youtubetab:approximate_date',
        '--playlist-start',
        String(page.offset + 1),
        '--playlist-end',
        String(page.offset + page.limit),
        '--dump-single-json',
        url,
      ], options);
    } catch (error) {
      if (options.signal?.aborted && error === options.signal.reason) throw error;
      if (resolvingChannel && error instanceof CollectorError && error.code !== 'network_error' && error.code !== 'rate_limited') {
        throw new CollectorError('invalid_subscription', '無法讀取這個 YouTube 頻道。', {
          cause: error,
        });
      }
      throw error;
    }
    try {
      return parseChannelInfo(JSON.parse(output));
    } catch (error) {
      throw new CollectorError(
        resolvingChannel ? 'invalid_subscription' : 'capture_failed',
        resolvingChannel ? '無法解析 YouTube 頻道資訊。' : '無法解析頻道影片清單。',
        { cause: error },
      );
    }
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function parseChannelEntry(value: unknown): YtDlpChannelEntry | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id);
  const title = optionalString(value.title);
  const channelId = optionalString(value.channel_id);
  const timestamp = optionalNumber(value.timestamp);
  const releaseTimestamp = optionalNumber(value.release_timestamp);
  const liveStatus = optionalString(value.live_status);
  return {
    ...(id !== undefined ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(channelId !== undefined ? { channel_id: channelId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(releaseTimestamp !== undefined ? { release_timestamp: releaseTimestamp } : {}),
    ...(liveStatus !== undefined ? { live_status: liveStatus } : {}),
  };
}

function parseChannelInfo(value: unknown): YtDlpChannelInfo {
  if (!isRecord(value)) throw new Error('Expected JSON object from yt-dlp.');
  const id = optionalString(value.id);
  const title = optionalString(value.title);
  const channel = optionalString(value.channel);
  const channelId = optionalString(value.channel_id);
  const uploader = optionalString(value.uploader);
  const uploaderId = optionalString(value.uploader_id);
  const entries = Array.isArray(value.entries)
    ? value.entries.map(parseChannelEntry).filter((entry): entry is YtDlpChannelEntry => entry !== null)
    : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(channelId !== undefined ? { channel_id: channelId } : {}),
    ...(uploader !== undefined ? { uploader } : {}),
    ...(uploaderId !== undefined ? { uploader_id: uploaderId } : {}),
    ...(entries !== undefined ? { entries } : {}),
  };
}

function channelIdFromInfo(info: YtDlpChannelInfo): string | null {
  const candidates = [
    info.channel_id,
    info.uploader_id,
    info.id,
    info.entries?.[0]?.channel_id,
  ];
  return candidates.find((candidate) => /^UC[A-Za-z0-9_-]{22}$/u.test(candidate?.trim() ?? ''))
    ?.trim() ?? null;
}
