// Broken, a translation is saved as the spoken text, or json3 subtitles are misparsed.
import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { parseJson3Transcript, YtDlpCapture } from '../../../../src/domain/sources/youtube/ytdlp-capture.js';
import { YtDlpRunner } from '../../../../src/domain/sources/youtube/ytdlp-runner.js';

describe('parseJson3Transcript', () => {
  it('extracts subtitle text and preserves legitimate repetitions', () => {
    const result = parseJson3Transcript(JSON.stringify({
      events: [
        { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: '重要提醒' }] },
        { tStartMs: 4000, dDurationMs: 1500, segs: [{ utf8: '重要提醒' }] },
      ],
    }));
    expect(result).toEqual(['重要提醒', '重要提醒']);
  });

  it('joins segmented text and skips empty events', () => {
    const result = parseJson3Transcript(JSON.stringify({
      events: [
        { tStartMs: 0, segs: [{ utf8: '今天' }, { utf8: '\n來看市場' }] },
        { tStartMs: 20, segs: [] },
      ],
    }));
    expect(result).toEqual(['今天 來看市場']);
  });

  it.each([
    '{', '[]', '"text"', 'null', '{"events":{}}', '{"events":[null]}', '{"events":[{"segs":"bad"}]}', '{"events":[{"segs":[{"utf8":123}]}]}',
  ])('reports invalid subtitle JSON %s as capture failure without throwing TypeError', (input) => {
    expect(() => parseJson3Transcript(input)).toThrowError(
      expect.objectContaining<Partial<CollectorError>>({ code: 'capture_failed' }),
    );
  });
});

// External: yt-dlp downloads the last entry of the chosen format under a language code
// (yt_dlp/YoutubeDL.py process_subtitles); on Lenny's Podcast JHo-aiePjoM the last `en` json3 entry is
// a translation (`tlang=en`) and `en-orig` is the spoken track.
const FORMATS = ['json3', 'srv1', 'srv2', 'srv3', 'ttml', 'srt', 'vtt'];
const group = (name: string, tlang: string | null) => FORMATS.map((ext) => ({
  ext, name, url: `https://www.youtube.com/api/timedtext?v=JHo-aiePjoM&fmt=${ext}${tlang ? `&tlang=${tlang}` : ''}`,
}));

function lennyInfo(captions: Record<string, ReturnType<typeof group>>) {
  return {
    id: 'JHo-aiePjoM', title: 'Lenny episode', channel: "Lenny's Podcast", channel_id: 'UC6t1O76G0jYXOAoYCm153dA',
    webpage_url: 'https://www.youtube.com/watch?v=JHo-aiePjoM', timestamp: 1_760_000_000, subtitles: {},
    automatic_captions: captions,
  };
}

const englishGroups = () => [
  ...Array.from({ length: 3 }, () => group('English', 'en')).flat(),
  ...group('English', null),
  ...Array.from({ length: 17 }, () => group('English', 'en')).flat(),
];

async function captureWith(info: object, options?: { signal?: AbortSignal }) {
  const calls: string[][] = [];
  const gatePasses: string[] = [];
  const gateSignals: Array<AbortSignal | undefined> = [];
  const infoFiles: Array<Record<string, unknown>> = [];
  const capture = new YtDlpCapture(new YtDlpRunner({
    gate: {
      run: (priority, request, signal) => {
        gatePasses.push(priority);
        gateSignals.push(signal);
        return request();
      },
    },
    run: async (args) => {
      calls.push(args);
      if (args.includes('--dump-single-json')) return JSON.stringify(info);
      infoFiles.push(JSON.parse(await readFile(args[args.indexOf('--load-info-json') + 1]!, 'utf8')) as Record<string, unknown>);
      const output = args[args.indexOf('--output') + 1]!;
      const language = args[args.indexOf('--sub-langs') + 1]!;
      await writeFile(output.replace('%(ext)s', `${language}.json3`), JSON.stringify({ events: [{ segs: [{ utf8: 'Hello there.' }] }] }));
      return '';
    },
  }));
  const result = await capture.capture({ videoId: 'JHo-aiePjoM', canonicalUrl: 'https://www.youtube.com/watch?v=JHo-aiePjoM' }, options)
    .catch((error: unknown) => error);
  return { result, calls, gatePasses, gateSignals, infoFiles };
}

describe('YtDlpCapture subtitle track (P-T1)', () => {
  it('downloads en-orig when the en code downloads a translation first', async () => {
    const { result, calls, gatePasses, infoFiles } = await captureWith(lennyInfo({
      en: englishGroups(), 'en-orig': group('English (Original)', null), 'zh-Hant': group('Chinese (Traditional)', 'zh-Hant'),
    }));
    expect(result).toMatchObject({ languageCode: 'en-orig', subtitleKind: 'automatic', bodyMarkdown: expect.stringContaining('Hello there.') });
    expect(calls).toHaveLength(2);
    const subtitleCall = calls[1]!;
    expect(subtitleCall[subtitleCall.indexOf('--sub-langs') + 1]).toBe('en-orig');
    expect(subtitleCall).toContain('--load-info-json');
    expect(subtitleCall).not.toContain('https://www.youtube.com/watch?v=JHo-aiePjoM');
    expect(gatePasses).toEqual(['background', 'background']);
    expect(infoFiles[0]).toMatchObject({ id: 'JHo-aiePjoM', automatic_captions: expect.any(Object) });
    expect(result).toMatchObject({ sourceUrl: 'https://www.youtube.com/watch?v=JHo-aiePjoM' });
  });

  it('hands yt-dlp the video information without its page address, so a failed subtitle download is not retried from the page past the request channel', async () => {
    const { infoFiles, gatePasses } = await captureWith(lennyInfo({ en: englishGroups(), 'en-orig': group('English (Original)', null) }));
    expect(infoFiles[0]).not.toHaveProperty('webpage_url');
    expect(gatePasses).toEqual(['background', 'background']);
  });

  it('takes an automatic track when its last json3 format, the one yt-dlp downloads, is in the spoken language', async () => {
    const { result } = await captureWith(lennyInfo({ en: [...group('English', 'en'), ...group('English', null)] }));
    expect(result).toMatchObject({ languageCode: 'en' });
  });

  it('leaves out an automatic track whose first json3 format is original but whose last one is a translation', async () => {
    const { result, calls } = await captureWith(lennyInfo({ en: [...group('English', null), ...group('English', 'en')] }));
    expect(result).toMatchObject({ code: 'no_subtitles' });
    expect(calls).toHaveLength(1);
  });

  it('judges a code without json3 by its last format', async () => {
    const original = group('English', null).filter((format) => format.ext !== 'json3');
    const translated = group('English', 'en').filter((format) => format.ext !== 'json3');
    expect((await captureWith(lennyInfo({ en: [...translated, ...original] }))).result).toMatchObject({ languageCode: 'en' });
    expect((await captureWith(lennyInfo({ en: [...original, ...translated] }))).result).toMatchObject({ code: 'no_subtitles' });
  });

  it('collects nothing when every automatic track is a translation', async () => {
    const { result, calls } = await captureWith(lennyInfo({
      en: englishGroups().map((format) => ({ ...format, url: `${format.url.replace(/&tlang=en/u, '')}&tlang=en` })),
      'zh-Hant': group('Chinese (Traditional)', 'zh-Hant'),
    }));
    expect(result).toMatchObject({ code: 'no_subtitles' });
    expect(calls).toHaveLength(1);
  });

  it('keeps the language priority: manual first, then the preferred language', async () => {
    const info = { ...lennyInfo({ 'en-orig': group('English (Original)', null) }), subtitles: { 'zh-TW': group('中文（台灣）', null) } };
    const { result } = await captureWith(info);
    expect(result).toMatchObject({ languageCode: 'zh-TW', subtitleKind: 'manual' });
  });

  it('forwards the abort signal to the request channel for both info lookup and subtitle download', async () => {
    const abort = new AbortController();
    const { gateSignals } = await captureWith(
      lennyInfo({ 'en-orig': group('English (Original)', null) }),
      { signal: abort.signal },
    );
    expect(gateSignals).toEqual([abort.signal, abort.signal]);
  });

  it.each([
    ['[]'],
    ['"text"'],
    ['null'],
    [JSON.stringify({ subtitles: 'bad' })],
    [JSON.stringify({ automatic_captions: { en: 'not-an-array' } })],
    [JSON.stringify({ automatic_captions: { en: [42] } })],
  ])('reports malformed --dump-single-json payload %s as capture_failed', async (stdout) => {
    const capture = new YtDlpCapture(new YtDlpRunner({
      gate: { run: (_priority, request) => request() },
      run: async () => stdout,
    }));
    await expect(capture.capture({ videoId: 'JHo-aiePjoM', canonicalUrl: 'https://www.youtube.com/watch?v=JHo-aiePjoM' }))
      .rejects.toMatchObject({ code: 'capture_failed' });
  });
});
