// Broken, a multi-page channel check misses videos within its range, subtitle frontmatter fails to round-trip, or permanent YouTube errors trigger retries.
import { describe, expect, it, vi } from 'vitest';
import { LISTING_PAGE, transcriptItem, youtubeDefinition, youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import type { DiscoveredYouTubeVideo, ListingPage } from '../../../../src/domain/sources/youtube/adapter.js';

const channel = { id: 'UCabcdefghijklmnopqrstuv', title: '頻道', url: 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv' };

describe('the listing a check reads', () => {
  it('keeps the platform order across pages, newest first, so a check stopping at the first video before its range misses none', async () => {
    const start = Date.UTC(2026, 9, 1);
    const videos: DiscoveredYouTubeVideo[] = Array.from({ length: LISTING_PAGE + 7 }, (_, index) => ({
      id: `video-${String(index).padStart(3, '0')}`, title: `第 ${index} 支`, url: `https://www.youtube.com/watch?v=${index}`,
      publishedAt: new Date(start - index * 86_400_000).toISOString(), upcoming: false,
    }));
    const discover = vi.fn(async (_target: unknown, page: ListingPage) => videos.slice(page.offset, page.offset + page.limit));
    const source = youtubePlugin({ capture: vi.fn(), resolveChannel: vi.fn(), discover });
    const keys: string[] = [];
    for await (const item of source.urlCollection.subscription.listSubscriptionItems(channel, {})) keys.push(item.key);
    expect(keys).toEqual(videos.map((video) => video.id));
    expect(discover).toHaveBeenCalledTimes(2);
  });
});

describe('YouTube frontmatter codec', () => {
  it('writes subtitle frontmatter with and without languageName', () => {
    expect(youtubeDefinition.frontmatter.write({
      languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual',
    })).toEqual({
      subtitle: { language_code: 'zh-Hant', language_name: '繁體中文', kind: 'manual' },
    });
    expect(youtubeDefinition.frontmatter.write({
      languageCode: 'en', languageName: null, subtitleKind: 'automatic',
    })).toEqual({
      subtitle: { language_code: 'en', kind: 'automatic' },
    });
  });

  it.each<[string, object | null]>([
    ['null details', null],
    ['invalid details rejected by youtubeDetails', { languageCode: '', languageName: null, subtitleKind: 'manual' }],
  ])('rejects writing invalid YouTube details: %s', (_case, details) => {
    expect(() => youtubeDefinition.frontmatter.write(details)).toThrow(/Invalid YouTube document metadata/u);
  });

  it.each([
    [
      'with language_name',
      { subtitle: { language_code: 'zh-Hant', language_name: '繁體中文', kind: 'manual' } },
      { languageCode: 'zh-Hant', languageName: '繁體中文', subtitleKind: 'manual' },
    ],
    [
      'without language_name',
      { subtitle: { language_code: 'en', kind: 'automatic' } },
      { languageCode: 'en', languageName: null, subtitleKind: 'automatic' },
    ],
    [
      'with null language_name',
      { subtitle: { language_code: 'ja', language_name: null, kind: 'manual' } },
      { languageCode: 'ja', languageName: null, subtitleKind: 'manual' },
    ],
  ])('reads valid subtitle frontmatter: %s', (_case, collector, expected) => {
    expect(youtubeDefinition.frontmatter.read(collector)).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>]>([
    ['missing subtitle', {}],
    ['null subtitle', { subtitle: null }],
    ['non-object subtitle', { subtitle: 'en' }],
    ['array subtitle', { subtitle: ['en', 'manual'] }],
    ['inherited subtitle property', Object.create({ subtitle: { language_code: 'en', kind: 'manual' } }) as Record<string, unknown>],
    ['inherited subtitle fields', { subtitle: Object.create({ language_code: 'en', kind: 'manual' }) }],
    ['invalid subtitle field rejected by youtubeDetails', { subtitle: { language_code: 'en', kind: 'auto' } }],
  ])('throws when reading malformed subtitle frontmatter: %s', (_case, collector) => {
    expect(() => youtubeDefinition.frontmatter.read(collector)).toThrow(/Invalid YouTube document metadata/u);
  });

  it('produces CapturedItem details directly from a captured transcript', () => {
    const item = transcriptItem({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: '標題',
      channelId: 'UC-1',
      channelTitle: '頻道',
      publishedAt: '2026-10-01T00:00:00.000Z',
      languageCode: 'zh-TW',
      languageName: '中文（台灣）',
      subtitleKind: 'manual',
      bodyMarkdown: '字幕正文',
    });
    expect(item.details).toEqual({ languageCode: 'zh-TW', languageName: '中文（台灣）', subtitleKind: 'manual' });
  });
});

describe('YouTube failure classification', () => {
  it.each([
    ['network_error', 'retry_now'],
    ['rate_limited', 'rate_limited'],
    ['no_subtitles', 'retry_next_check'],
    ['capture_failed', 'retry_next_check'],
    ['video_unavailable', 'skip'],
    ['unexpected_error', 'skip'],
  ] as const)('classifies %s as %s', (code, expected) => {
    expect(youtubeDefinition.urlCollection.classifyFailure({ code })).toBe(expected);
  });
});
