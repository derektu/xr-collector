import { execFile } from 'node:child_process';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { trimUrlsToPath } from '../../../shared/lib/url.js';
import type { RequestChannel } from '../../../shared/sources/source-contract.js';
import type { RequestOptions } from './adapter.js';

const YTDLP_COMMAND_TIMEOUT_MS = 90_000;
const YTDLP_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const STDERR_TAIL_CHARS = 4000;

type YtDlpCommand = (args: string[]) => Promise<string>;

export interface YtDlpRunnerOptions {
  binaryPath?: string;
  javaScriptRuntimePath?: string;
  gate: RequestChannel;
  run?: YtDlpCommand;
}

export class YtDlpRunner {
  private readonly binaryPath: string;
  private readonly javaScriptRuntimePath: string | null;
  private readonly gate: RequestChannel;
  private readonly command: YtDlpCommand;

  constructor(options: YtDlpRunnerOptions) {
    this.binaryPath = options.binaryPath ?? 'yt-dlp';
    this.javaScriptRuntimePath = options.javaScriptRuntimePath ?? null;
    this.gate = options.gate;
    this.command = options.run ?? ((args) => this.execCommand(args));
  }

  run(args: string[], options: RequestOptions = {}): Promise<string> {
    return this.gate.run(
      options.priority ?? 'background',
      () => this.command([...this.runtimeArgs(), ...args]),
      options.signal,
    );
  }

  private runtimeArgs(): string[] {
    const runtime = this.javaScriptRuntimePath
      ? `deno:${this.javaScriptRuntimePath}`
      : `node:${process.execPath}`;
    return ['--js-runtimes', runtime, '--remote-components', 'ejs:github', '--no-progress'];
  }

  private execCommand(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.binaryPath,
        args,
        {
          timeout: YTDLP_COMMAND_TIMEOUT_MS,
          maxBuffer: YTDLP_MAX_BUFFER_BYTES,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve(stdout);
            return;
          }
          reject(classifyYtDlpError(error, stderr));
        },
      );
    });
  }
}

export function classifyYtDlpError(
  error: Error & { code?: string | number | null },
  stderr: string,
): CollectorError {
  if (error.code === 'ENOENT') {
    return new CollectorError(
      'capture_failed',
      '找不到字幕擷取工具，請重新安裝 XR Collector。',
      { cause: error },
    );
  }

  const details = `${error.message}\n${stderr}`;
  const diagnostic = stderr.trim() ? { detail: trimUrlsToPath(stderr.trim()).slice(-STDERR_TAIL_CHARS) } : {};
  if (/http error 429|too many requests|confirm you['’]re not a bot|rate-limited by youtube/i.test(details)) {
    return new CollectorError('rate_limited', 'YouTube 暫時限制連線。', {
      cause: error, ...diagnostic,
    });
  }
  if (
    /video (?:is )?unavailable|private video|members[- ]only|sign in to confirm your age|age[- ]restricted|not available/i.test(
      details,
    )
  ) {
    return new CollectorError('video_unavailable', '這支影片目前無法存取。', {
      cause: error, ...diagnostic,
    });
  }
  if (
    /timed? out|network is unreachable|temporary failure|unable to download|connection|http error 5\d\d/i.test(
      details,
    )
  ) {
    return new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。', {
      cause: error, ...diagnostic,
    });
  }
  return new CollectorError('capture_failed', '字幕取得失敗，請稍後再試。', {
    cause: error, ...diagnostic,
  });
}
