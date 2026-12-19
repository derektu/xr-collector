import type {
  DiscoveredYouTubeVideo,
  ListingPage,
  RequestOptions,
  ResolvedYouTubeChannel,
  YouTubeChannelSource,
} from './adapter.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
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
      return JSON.parse(output) as YtDlpChannelInfo;
    } catch (error) {
      throw new CollectorError(
        resolvingChannel ? 'invalid_subscription' : 'capture_failed',
        resolvingChannel ? '無法解析 YouTube 頻道資訊。' : '無法解析頻道影片清單。',
        { cause: error },
      );
    }
  }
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
