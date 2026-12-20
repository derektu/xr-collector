import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chooseSubtitleTrack, type SubtitleTrack } from './language.js';
import { formatTranscriptSegments } from './transcript.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isRecord } from '../../../shared/lib/records.js';
import { publishedSince } from '../../../shared/documents/published.js';
import type { CaptureOptions, CapturedTranscript, YouTubeCapture } from './adapter.js';
import type { YouTubeVideoRef } from './url.js';
import type { YtDlpRunner } from './ytdlp-runner.js';

interface YtDlpFormat {
  ext?: string;
  name?: string;
  url?: string;
}

interface YtDlpInfo {
  title?: string;
  channel?: string;
  channel_id?: string;
  uploader?: string;
  uploader_id?: string;
  webpage_url?: string;
  timestamp?: number;
  release_timestamp?: number;
  upload_date?: string;
  subtitles?: Record<string, YtDlpFormat[]>;
  automatic_captions?: Record<string, YtDlpFormat[]>;
}

function optionalInfoString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  throw new CollectorError('capture_failed', '無法解析影片資訊。');
}

function optionalInfoNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new CollectorError('capture_failed', '無法解析影片資訊。');
}

function parseSubtitleFormat(value: unknown): YtDlpFormat {
  if (!isRecord(value)) throw new CollectorError('capture_failed', '無法解析影片資訊。');
  const ext = optionalInfoString(value, 'ext');
  const name = optionalInfoString(value, 'name');
  const url = optionalInfoString(value, 'url');
  return {
    ...(ext !== undefined ? { ext } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function parseSubtitleMap(value: unknown): Record<string, YtDlpFormat[]> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new CollectorError('capture_failed', '無法解析影片資訊。');
  const result: Record<string, YtDlpFormat[]> = {};
  for (const [code, formats] of Object.entries(value)) {
    if (!Array.isArray(formats)) throw new CollectorError('capture_failed', '無法解析影片資訊。');
    result[code] = formats.map(parseSubtitleFormat);
  }
  return result;
}

function parseYtDlpInfo(raw: Record<string, unknown>): YtDlpInfo {
  const title = optionalInfoString(raw, 'title');
  const channel = optionalInfoString(raw, 'channel');
  const channel_id = optionalInfoString(raw, 'channel_id');
  const uploader = optionalInfoString(raw, 'uploader');
  const uploader_id = optionalInfoString(raw, 'uploader_id');
  const webpage_url = optionalInfoString(raw, 'webpage_url');
  const timestamp = optionalInfoNumber(raw, 'timestamp');
  const release_timestamp = optionalInfoNumber(raw, 'release_timestamp');
  const upload_date = optionalInfoString(raw, 'upload_date');
  const subtitles = parseSubtitleMap(raw.subtitles);
  const automatic_captions = parseSubtitleMap(raw.automatic_captions);
  return {
    ...(title !== undefined ? { title } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(channel_id !== undefined ? { channel_id } : {}),
    ...(uploader !== undefined ? { uploader } : {}),
    ...(uploader_id !== undefined ? { uploader_id } : {}),
    ...(webpage_url !== undefined ? { webpage_url } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(release_timestamp !== undefined ? { release_timestamp } : {}),
    ...(upload_date !== undefined ? { upload_date } : {}),
    ...(subtitles !== undefined ? { subtitles } : {}),
    ...(automatic_captions !== undefined ? { automatic_captions } : {}),
  };
}

function firstTrackName(formats: YtDlpFormat[] | undefined): string | null {
  return formats?.find((format) => format.name)?.name ?? null;
}

function downloadedFormat(formats: YtDlpFormat[]): YtDlpFormat | undefined {
  return formats.findLast((format) => format.ext === 'json3') ?? formats.at(-1);
}

function isTranslation(format: YtDlpFormat | undefined): boolean {
  if (!format?.url) return true;
  try {
    return new URL(format.url).searchParams.has('tlang');
  } catch {
    return true;
  }
}

function tracksFromInfo(info: YtDlpInfo): SubtitleTrack[] {
  const manual = Object.entries(info.subtitles ?? {}).map(([code, formats]) => ({
    code,
    name: firstTrackName(formats),
    kind: 'manual' as const,
    isOriginal: true,
  }));
  const automatic = Object.entries(info.automatic_captions ?? {}).map(
    ([code, formats]) => ({
      code,
      name: firstTrackName(formats),
      kind: 'automatic' as const,
      isOriginal: code.endsWith('-orig') || !isTranslation(downloadedFormat(formats)),
    }),
  );
  return [...manual, ...automatic];
}

function publishedAtFromInfo(info: YtDlpInfo): string | null {
  const timestamp = info.timestamp ?? info.release_timestamp;
  if (timestamp !== undefined) return new Date(timestamp * 1000).toISOString();
  if (info.upload_date && /^\d{8}$/.test(info.upload_date)) {
    return `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`;
  }
  return null;
}

export function parseJson3Transcript(input: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch (error) {
    throw new CollectorError('capture_failed', '字幕格式無法解析。', { cause: error });
  }
  if (!isRecord(raw)) {
    throw new CollectorError('capture_failed', '字幕格式無法解析。');
  }
  const events = raw.events;
  if (events !== undefined && !Array.isArray(events)) {
    throw new CollectorError('capture_failed', '字幕格式無法解析。');
  }
  const segments: string[] = [];
  for (const event of events ?? []) {
    if (!isRecord(event)) throw new CollectorError('capture_failed', '字幕格式無法解析。');
    const segs = event.segs;
    if (segs !== undefined && !Array.isArray(segs)) {
      throw new CollectorError('capture_failed', '字幕格式無法解析。');
    }
    const parts: string[] = [];
    for (const segment of segs ?? []) {
      if (!isRecord(segment)) throw new CollectorError('capture_failed', '字幕格式無法解析。');
      if (segment.utf8 !== undefined && typeof segment.utf8 !== 'string') {
        throw new CollectorError('capture_failed', '字幕格式無法解析。');
      }
      parts.push(segment.utf8 ?? '');
    }
    const text = parts.join('').replace(/\s*\n\s*/g, ' ').trim();
    if (text) segments.push(text);
  }
  return segments;
}

export class YtDlpCapture implements YouTubeCapture {
  constructor(private readonly runner: YtDlpRunner) {}

  async capture(video: YouTubeVideoRef, options: CaptureOptions = {}): Promise<CapturedTranscript> {
    const { info, raw } = await this.readInfo(video, options);
    if (options.publishedNotBefore && !publishedSince(publishedAtFromInfo(info), options.publishedNotBefore)) {
      throw new CollectorError('out_of_range', '這支影片的發布時間早於收集範圍。');
    }
    const track = chooseSubtitleTrack(tracksFromInfo(info));
    if (!track) {
      throw new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。');
    }

    const workDir = await mkdtemp(path.join(tmpdir(), 'xr-collector-caption-'));
    try {
      const infoFile = path.join(workDir, 'info.json');
      // External: yt-dlp retries a failed --load-info-json download by loading webpage_url itself.
      // https://github.com/yt-dlp/yt-dlp/blob/28b379d666051e795cbb663adac85179d5ce81f7/yt_dlp/YoutubeDL.py#L3725-L3731
      const { webpage_url: _pageUrl, ...pageless } = raw;
      await writeFile(infoFile, JSON.stringify(pageless), 'utf8');
      await this.runner.run([
        '--load-info-json',
        infoFile,
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        track.code,
        '--sub-format',
        'json3',
        '--output',
        path.join(workDir, 'caption.%(ext)s'),
      ], options);

      const files = await readdir(workDir);
      const subtitleFile = files.find((file) => file.endsWith('.json3'));
      if (!subtitleFile) {
        throw new CollectorError('capture_failed', '字幕下載完成，但找不到字幕檔案。');
      }
      const segments = parseJson3Transcript(
        await readFile(path.join(workDir, subtitleFile), 'utf8'),
      );
      if (segments.length === 0) {
        throw new CollectorError('capture_failed', '取得的字幕沒有可閱讀內容。');
      }

      return {
        videoId: video.videoId,
        sourceUrl: info.webpage_url ?? video.canonicalUrl,
        title: info.title?.trim() || `YouTube ${video.videoId}`,
        channelId: info.channel_id ?? info.uploader_id ?? null,
        channelTitle: info.channel?.trim() || info.uploader?.trim() || '未知頻道',
        publishedAt: publishedAtFromInfo(info),
        languageCode: track.code,
        languageName: track.name,
        subtitleKind: track.kind,
        bodyMarkdown: formatTranscriptSegments(segments),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  private async readInfo(video: YouTubeVideoRef, options: CaptureOptions): Promise<{ info: YtDlpInfo; raw: Record<string, unknown> }> {
    const stdout = await this.runner.run([
      '--no-playlist',
      '--skip-download',
      '--dump-single-json',
      video.canonicalUrl,
    ], options);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (error) {
      throw new CollectorError('capture_failed', '無法解析影片資訊。', { cause: error });
    }
    if (!isRecord(parsed)) {
      throw new CollectorError('capture_failed', '無法解析影片資訊。');
    }
    return { info: parseYtDlpInfo(parsed), raw: parsed };
  }
}
