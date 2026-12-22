// Broken, yt-dlp runs without its JS runtime arguments or request channel, its failures are reported with the wrong cause,
// or a signed media URL from its output reaches the activity log.
import { describe, expect, it } from 'vitest';
import type { RequestChannel } from '../../../../src/shared/sources/source-contract.js';
import { classifyYtDlpError, YtDlpRunner } from '../../../../src/domain/sources/youtube/ytdlp-runner.js';

const UNGATED: RequestChannel = { run: (_priority, request) => request() };

describe('YtDlpRunner', () => {
  it('prepends the configured deno runtime arguments and forwards priority and abort signal to the request channel', async () => {
    const received: string[][] = [];
    const seen: Array<{ priority: string; signal: AbortSignal | undefined }> = [];
    const abort = new AbortController();
    const runner = new YtDlpRunner({
      javaScriptRuntimePath: '/opt/runtime/deno',
      gate: {
        run(priority, request, signal) {
          seen.push({ priority, signal });
          return request();
        },
      },
      run: async (args) => {
        received.push(args);
        return 'ok';
      },
    });

    await expect(runner.run(['--dump-single-json', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'], {
      priority: 'interactive',
      signal: abort.signal,
    })).resolves.toBe('ok');

    expect(received).toEqual([[
      '--js-runtimes', 'deno:/opt/runtime/deno',
      '--remote-components', 'ejs:github',
      '--no-progress',
      '--dump-single-json',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]]);
    expect(seen).toEqual([{ priority: 'interactive', signal: abort.signal }]);
  });

  it('falls back to the current node runtime and background priority when none are given', async () => {
    const received: string[][] = [];
    const priorities: string[] = [];
    const runner = new YtDlpRunner({
      gate: {
        run(priority, request) {
          priorities.push(priority);
          return request();
        },
      },
      run: async (args) => {
        received.push(args);
        return '';
      },
    });

    await runner.run(['--version']);

    expect(received[0]?.slice(0, 5)).toEqual([
      '--js-runtimes', `node:${process.execPath}`,
      '--remote-components', 'ejs:github',
      '--no-progress',
    ]);
    expect(priorities).toEqual(['background']);
  });

  it('classifies a missing yt-dlp binary from execFile as capture_failed', async () => {
    const runner = new YtDlpRunner({
      binaryPath: '/nonexistent/xr-collector-yt-dlp-missing',
      gate: UNGATED,
    });

    await expect(runner.run(['--version'])).rejects.toMatchObject({
      code: 'capture_failed',
      message: '找不到字幕擷取工具，請重新安裝 XR Collector。',
    });
  });
});

describe('classifyYtDlpError (P-T2)', () => {
  it('maps yt-dlp unavailable wording to a user-facing unavailable result', () => {
    const result = classifyYtDlpError(
      new Error('Command failed'),
      'ERROR: [youtube] aaaaaaaaaaa: This video is unavailable',
    );
    expect(result.code).toBe('video_unavailable');
  });

  it.each([
    'ERROR: [youtube] abc: Unable to download webpage: HTTP Error 429: Too Many Requests',
    'ERROR: [youtube] abc: Too Many Requests',
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser",
    'ERROR: [youtube] abc: Sign in to confirm you’re not a bot.',
    'WARNING: [youtube] Your IP is likely being blocked; you have been rate-limited by YouTube',
  ])('reads a YouTube limit as rate_limited: %s', (stderr) => {
    const error = classifyYtDlpError(new Error('Command failed'), stderr);
    expect(error.code).toBe('rate_limited');
    expect(error.detail).toBe(stderr);
  });

  it('keeps an age-restricted video unavailable', () => {
    expect(classifyYtDlpError(new Error('Command failed'), 'ERROR: [youtube] abc: Sign in to confirm your age.').code)
      .toBe('video_unavailable');
  });

  it('keeps other connection problems a network error', () => {
    expect(classifyYtDlpError(new Error('Command failed'), 'ERROR: Unable to download webpage: <urlopen error timed out>').code)
      .toBe('network_error');
    expect(classifyYtDlpError(new Error('Command failed'), 'ERROR: HTTP Error 503: Service Unavailable').code).toBe('network_error');
  });

  it('keeps only the trailing 4000 characters of stderr as diagnostic detail', () => {
    const tail = 'Z'.repeat(4000);
    const error = classifyYtDlpError(new Error('Command failed'), `${'A'.repeat(500)}${tail}`);
    expect(error.detail).toBe(tail);
  });

  it('keeps only the origin and path of each URL in the diagnostic detail, since a query can carry a signed token', () => {
    const error = classifyYtDlpError(
      new Error('Command failed'),
      'ERROR: unable to download https://rr1.googlevideo.test/videoplayback?expire=1&sig=s3cr3t: HTTP Error 403',
    );
    expect(error.detail).toBe('ERROR: unable to download https://rr1.googlevideo.test/videoplayback: HTTP Error 403');
  });

  it('trims URLs before keeping the tail, so a URL cut by the 4000-character limit leaves no query behind', () => {
    const stderr = `${'A'.repeat(500)}\nERROR: https://rr1.googlevideo.test/videoplayback?sig=${'S'.repeat(4000)}\nERROR: stopped`;
    const error = classifyYtDlpError(new Error('Command failed'), stderr);
    expect(error.detail).toBe(`${'A'.repeat(500)}\nERROR: https://rr1.googlevideo.test/videoplayback\nERROR: stopped`);
  });
});
