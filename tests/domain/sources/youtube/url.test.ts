// Broken, a pasted YouTube link is misread, saved under a second address, or another site passes as a video.
import { describe, expect, it } from 'vitest';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { channelVideosUrl, classifyYouTubeInput, parseYouTubeVideoUrl } from '../../../../src/domain/sources/youtube/url.js';

describe('classifyYouTubeInput', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?t=12', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabc&index=3', 'dQw4w9WgXcQ'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ])('treats %s as one video', (input, id) => {
    expect(classifyYouTubeInput(input)).toEqual({
      kind: 'video', video: { videoId: id, canonicalUrl: `https://www.youtube.com/watch?v=${id}` },
    });
  });

  it.each([
    ['@3blue1brown', 'https://www.youtube.com/@3blue1brown'],
    [' https://www.youtube.com/@3blue1brown/videos ', 'https://www.youtube.com/@3blue1brown'],
    ['https://www.youtube.com/@老高與小茉', 'https://www.youtube.com/@%E8%80%81%E9%AB%98%E8%88%87%E5%B0%8F%E8%8C%89'],
    ['https://youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/featured', 'https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw'],
    ['http://www.youtube.com/c/sample', 'https://www.youtube.com/c/sample'],
    ['https://www.youtube.com/user/older', 'https://www.youtube.com/user/older'],
  ])('treats %s as a channel', (input, url) => {
    expect(classifyYouTubeInput(input)).toEqual({ kind: 'channel', url });
  });

  it.each([
    'https://www.youtube.com/playlist?list=PLabc',
    'https://www.youtube.com/watch?list=PLabc',
    'https://www.youtube.com/embed/videoseries?list=PLabc',
  ])('reports %s as an unsupported playlist', (input) => {
    expect(() => classifyYouTubeInput(input)).toThrowError(expect.objectContaining({ code: 'unsupported_url' }));
  });

  it.each(['', 'not a url', '@', 'https://example.com/@sample', 'https://youtu.be/@abc', 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/feed/trending', 'https://www.youtube.com/%E0%A4%A'])(
    'rejects %s',
    (input) => {
      expect(() => classifyYouTubeInput(input)).toThrowError(expect.objectContaining({ code: 'invalid_url' }));
    },
  );
});

describe('channelVideosUrl', () => {
  it.each([
    ['@example', 'https://www.youtube.com/@example/videos'],
    ['https://www.youtube.com/@example?si=share', 'https://www.youtube.com/@example/videos?si=share'],
    ['https://www.youtube.com/@老高與小茉', 'https://www.youtube.com/@%E8%80%81%E9%AB%98%E8%88%87%E5%B0%8F%E8%8C%89/videos'],
    ['https://m.youtube.com/channel/UCabcdefghijklmnopqrstuv/', 'https://m.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos'],
    ['https://www.youtube.com/c/example', 'https://www.youtube.com/c/example/videos'],
    ['https://www.youtube.com/user/example', 'https://www.youtube.com/user/example/videos'],
    ['https://www.youtube.com/@example/videos', 'https://www.youtube.com/@example/videos'],
    ['https://www.youtube.com/@example/shorts', 'https://www.youtube.com/@example/shorts'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(channelVideosUrl(input)).toBe(expected);
  });

  it.each([
    '',
    'not a url',
    '@',
    'http://www.youtube.com/@example',
    'https://music.youtube.com/@example',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/channel/',
    'https://www.youtube.com/%E0%A4%A',
  ])('rejects %s as invalid_subscription', (input) => {
    expect(() => channelVideosUrl(input)).toThrowError(expect.objectContaining({ code: 'invalid_subscription' }));
  });
});

describe('parseYouTubeVideoUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ?t=12',
    'https://m.youtube.com/shorts/dQw4w9WgXcQ',
    'https://www.youtube.com/live/dQw4w9WgXcQ',
  ])('normalizes %s', (input) => {
    expect(parseYouTubeVideoUrl(input)).toEqual({
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
  });

  it.each([
    '',
    'not a url',
    'https://example.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/@channel',
    'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
    'ftp://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'ws://youtu.be/dQw4w9WgXcQ',
    'wss://www.youtube.com/shorts/dQw4w9WgXcQ',
    'file://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'javascript:alert(1)',
    'data:text/html,https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  ])('rejects %s', (input) => {
    expect(() => parseYouTubeVideoUrl(input)).toThrowError(CollectorError);
  });
});
