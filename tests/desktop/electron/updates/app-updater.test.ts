// Broken, desktop update checks, downloads, cancellations, or install failure reporting fail or leak listeners.
import type { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopUpdater } from '../../../../src/desktop/electron/updates/app-updater.js';

interface FakeToken {
  cancelled: boolean;
  cancelCalls: number;
  cancel(): void;
}

interface FakeUpdater extends EventEmitter {
  readonly kind: 'mac' | 'nsis';
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  readonly setFeedURL: ReturnType<typeof vi.fn>;
  readonly checkForUpdates: ReturnType<typeof vi.fn>;
  readonly downloadUpdate: ReturnType<typeof vi.fn>;
  readonly quitAndInstall: ReturnType<typeof vi.fn>;
}

const instances = vi.hoisted(() => [] as FakeUpdater[]);

vi.mock('electron-updater', async () => {
  const { EventEmitter: BaseEmitter } = await import('node:events');

  class FakeCancellationToken implements FakeToken {
    cancelled = false;
    cancelCalls = 0;
    cancel(): void {
      this.cancelled = true;
      this.cancelCalls += 1;
    }
  }

  function makeUpdaterClass(kind: 'mac' | 'nsis') {
    return class extends BaseEmitter implements FakeUpdater {
      readonly kind = kind;
      autoDownload = true;
      autoInstallOnAppQuit = true;
      readonly setFeedURL = vi.fn();
      readonly checkForUpdates = vi.fn();
      readonly downloadUpdate = vi.fn();
      readonly quitAndInstall = vi.fn();
      constructor() {
        super();
        instances.push(this);
      }
    };
  }

  return {
    CancellationToken: FakeCancellationToken,
    MacUpdater: makeUpdaterClass('mac'),
    NsisUpdater: makeUpdaterClass('nsis'),
  };
});

beforeEach(() => {
  instances.length = 0;
});

describe('desktopUpdater', () => {
  it.each([
    { packaged: false, platform: 'darwin' as const },
    { packaged: false, platform: 'win32' as const },
    { packaged: true, platform: 'linux' as const },
  ])('returns an unavailable updater when packaged=$packaged and platform=$platform', async ({ packaged, platform }) => {
    const installFailed = vi.fn();
    const updater = desktopUpdater({ packaged, platform, feedUrl: 'https://updates.example.com/feed', installFailed });

    expect(updater.available).toBe(false);
    expect(await updater.check()).toBeNull();
    await expect(updater.download(vi.fn(), new AbortController().signal)).rejects.toThrow('此執行環境無法安裝更新。');
    expect(() => updater.quitAndInstall()).not.toThrow();
    expect(instances).toHaveLength(0);
    expect(installFailed).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'darwin' as const, kind: 'mac' as const, feedUrl: undefined },
    { platform: 'win32' as const, kind: 'nsis' as const, feedUrl: 'https://updates.example.com/releases/' },
  ])('builds $kind updater on $platform with auto download/install disabled and optional generic feed URL', ({ platform, kind, feedUrl }) => {
    const updater = desktopUpdater({ packaged: true, platform, feedUrl, installFailed: vi.fn() });

    expect(updater.available).toBe(true);
    expect(instances).toHaveLength(1);
    const native = instances[0]!;
    expect(native.kind).toBe(kind);
    expect(native.autoDownload).toBe(false);
    expect(native.autoInstallOnAppQuit).toBe(false);
    if (feedUrl) expect(native.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: feedUrl });
    else expect(native.setFeedURL).not.toHaveBeenCalled();
  });

  it('reports the available version on check() and returns null when no update is available', async () => {
    const updater = desktopUpdater({ packaged: true, platform: 'darwin', feedUrl: undefined, installFailed: vi.fn() });
    const native = instances[0]!;

    native.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: '2.3.4' } });
    expect(await updater.check()).toEqual({ version: '2.3.4' });

    native.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: false, updateInfo: { version: '2.3.4' } });
    expect(await updater.check()).toBeNull();

    native.checkForUpdates.mockResolvedValueOnce(null);
    expect(await updater.check()).toBeNull();
  });

  it('forwards download-progress events, cancels via CancellationToken on AbortSignal, and cleans up listeners', async () => {
    const updater = desktopUpdater({ packaged: true, platform: 'darwin', feedUrl: undefined, installFailed: vi.fn() });
    const native = instances[0]!;

    let completedToken: FakeToken | null = null;
    native.downloadUpdate.mockImplementationOnce(async (token: FakeToken) => {
      completedToken = token;
      native.emit('download-progress', { transferred: 50, total: 200 });
      native.emit('download-progress', { transferred: 200, total: 200 });
    });

    const progress = vi.fn();
    const completedController = new AbortController();
    await updater.download(progress, completedController.signal);

    expect(progress.mock.calls).toEqual([[50, 200], [200, 200]]);
    expect(native.listenerCount('download-progress')).toBe(0);
    completedController.abort();
    expect(completedToken!.cancelCalls).toBe(0);

    let abortToken: FakeToken | null = null;
    let rejectDownload!: (error: Error) => void;
    native.downloadUpdate.mockImplementationOnce((token: FakeToken) => {
      abortToken = token;
      return new Promise((_resolve, reject) => { rejectDownload = reject; });
    });

    const abortController = new AbortController();
    const downloading = updater.download(vi.fn(), abortController.signal);
    abortController.abort();
    expect(abortToken!.cancelled).toBe(true);
    expect(abortToken!.cancelCalls).toBe(1);

    rejectDownload(new Error('cancelled'));
    await expect(downloading).rejects.toThrow('cancelled');
    expect(native.listenerCount('download-progress')).toBe(0);
  });

  it('ignores error events before quitAndInstall, reports the first error after quitAndInstall, and resets installing', () => {
    const installFailed = vi.fn();
    const updater = desktopUpdater({ packaged: true, platform: 'win32', feedUrl: undefined, installFailed });
    const native = instances[0]!;

    expect(() => native.emit('error', new Error('network check failed'))).not.toThrow();
    expect(installFailed).not.toHaveBeenCalled();

    updater.quitAndInstall();
    expect(native.quitAndInstall).toHaveBeenCalledWith(true, true);

    const firstError = new Error('installer exited 1');
    native.emit('error', firstError);
    native.emit('error', new Error('duplicate error'));
    expect(installFailed).toHaveBeenCalledTimes(1);
    expect(installFailed).toHaveBeenCalledWith(firstError);
  });
});
