// Broken, people stay on an old build, install something they did not choose, or see an install
// that never happened.
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { UpdateOffer } from '../../../src/shared/api/update-types.js';
import { type AppUpdater } from '../../../src/domain/updates/index.js';
import { UpdateService, type UpdateServiceOptions } from '../../../src/domain/updates/update-service.js';
import { eventually } from '../../support/wait.js';

const offer: UpdateOffer = { version: '0.1.2' };

class FakeUpdater implements AppUpdater {
  readonly available = true;
  downloads: Array<{ progress: (transferred: number, total: number) => void; signal: AbortSignal; finish: () => void; fail: (error: Error) => void }> = [];
  constructor(public found: () => Promise<UpdateOffer | null> = async () => offer) {}
  check(): Promise<UpdateOffer | null> { return this.found(); }
  download(progress: (transferred: number, total: number) => void, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      this.downloads.push({ progress, signal, finish: resolve, fail: reject });
    });
  }
}

async function open(options: Partial<UpdateServiceOptions> = {}) {
  const directory = options.directory ?? await mkdtemp(path.join(os.tmpdir(), 'xr-update-service-'));
  const events: string[] = [];
  const updater = (options.updater ?? new FakeUpdater()) as FakeUpdater;
  const service = await UpdateService.open({
    updater, currentVersion: '0.1.1', target: 'darwin-arm64', directory, restartToInstall: () => undefined,
    event: ({ eventType, message }) => events.push(`${eventType}: ${message}`), ...options,
  });
  return { service, updater, directory, events };
}

async function ready(options: Partial<UpdateServiceOptions> = {}) {
  const opened = await open(options);
  await opened.service.check();
  const download = opened.service.download({ version: offer.version });
  opened.updater.downloads[0]!.finish();
  await download;
  return opened;
}

const failure = (code?: string): Error => Object.assign(new Error('Cannot find latest-mac.yml in the latest release artifacts\nHttpError: 404'), { code });

describe('checking for an update', () => {
  it.each<[string, () => Promise<UpdateOffer | null>, object, readonly string[]]>([
    ['a newer release', async () => offer, { phase: 'available', offer, message: '有新版本 0.1.2' }, ['ready', 'progress', 'error', 'checkError']],
    ['no newer release', async () => null, { phase: 'up_to_date' }, ['offer', 'ready', 'progress', 'error', 'checkError']],
    ['a release without this platform\'s feed yet', async () => { throw failure('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'); }, { phase: 'up_to_date' }, ['offer', 'ready', 'progress', 'error', 'checkError']],
    ['an unreachable source', async () => { throw failure('ERR_UPDATER_LATEST_VERSION_NOT_FOUND'); },
      { phase: 'error', offer: null, error: { code: 'update_source_failed', detail: 'Cannot find latest-mac.yml in the latest release artifacts' }, message: '無法檢查更新，請稍後再試。' },
      ['ready', 'progress', 'checkError']],
  ])('reports %s', async (_case, found, expected, absent) => {
    const { service } = await open({ updater: new FakeUpdater(found) });
    const checked = await service.check();
    expect(checked).toMatchObject(expected);
    for (const key of absent) expect(key in checked, key).toBe(false);
  });

  it('keeps the ready release and records checkError when a later check fails', async () => {
    const { service, updater } = await ready();
    updater.found = async () => { throw failure('ERR_UPDATER_LATEST_VERSION_NOT_FOUND'); };
    const checked = await service.check();
    expect(checked).toMatchObject({
      phase: 'ready', ready: offer, offer,
      checkError: { code: 'update_source_failed', detail: 'Cannot find latest-mac.yml in the latest release artifacts' },
      message: '無法檢查更新，請稍後再試。',
    });
    expect('error' in checked).toBe(false);
  });

  it('keeps the updater\'s own words of a failed check in the activity log, beside the short message the person reads', async () => {
    const { service, events } = await open({ updater: new FakeUpdater(async () => { throw failure(); }) });
    await service.check();
    expect(events).toEqual(['device.update_check_failed: Cannot find latest-mac.yml in the latest release artifacts']);
  });

  it('keeps when it last tried across restarts, which paces the daily automatic check', async () => {
    const at = new Date('2026-11-24T01:00:00.000Z');
    const first = await open({ now: () => at, updater: new FakeUpdater(async () => { throw failure(); }) });
    await first.service.check();
    const restarted = await open({ directory: first.directory });
    expect(restarted.service.status()).toMatchObject({ lastCheckAttemptAt: at.toISOString(), checkedAt: null });
  });

  it('coalesces concurrent check() calls into a single updater check and skips checking while downloading', async () => {
    let checkCalls = 0;
    let resolveCheck: ((value: UpdateOffer | null) => void) | null = null;
    let rejectCheck: ((error: Error) => void) | null = null;
    const updater = new FakeUpdater(() => {
      checkCalls += 1;
      return new Promise<UpdateOffer | null>((resolve, reject) => {
        resolveCheck = resolve;
        rejectCheck = reject;
      });
    });
    const { service } = await open({ updater });

    const first = service.check();
    const second = service.check();
    await eventually(() => expect(resolveCheck).not.toBeNull());
    expect(checkCalls).toBe(1);

    resolveCheck!(offer);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ phase: 'available', offer });
    expect(secondResult).toEqual(firstResult);
    expect(checkCalls).toBe(1);

    resolveCheck = null;
    rejectCheck = null;
    const third = service.check();
    const fourth = service.check();
    await eventually(() => expect(rejectCheck).not.toBeNull());
    expect(checkCalls).toBe(2);

    rejectCheck!(failure('ERR_UPDATER_LATEST_VERSION_NOT_FOUND'));
    const [thirdResult, fourthResult] = await Promise.all([third, fourth]);
    expect(thirdResult).toMatchObject({ phase: 'error', error: { code: 'update_source_failed' } });
    expect(fourthResult).toEqual(thirdResult);
    expect(checkCalls).toBe(2);

    const downloading = service.download({ version: offer.version });
    const whileDownloading = await service.check();
    expect(whileDownloading).toMatchObject({ phase: 'downloading', offer });
    expect(checkCalls).toBe(2);

    await service.cancel();
    await downloading;
    await service.close();
  });

  it('keeps the ready release intact when re-checking in ready state across same, newer, and absent offers', async () => {
    let now = new Date('2026-11-24T01:00:00.000Z');
    const { service, updater, events } = await ready({ now: () => now });

    let resolveSame: ((value: UpdateOffer | null) => void) | null = null;
    now = new Date('2026-11-24T03:00:00.000Z');
    updater.found = () => new Promise<UpdateOffer | null>((resolve) => {
      resolveSame = resolve;
    });
    const pendingSame = service.check();
    await eventually(() => expect(resolveSame).not.toBeNull());
    expect(service.status()).toMatchObject({ phase: 'ready', ready: offer, checkError: null });

    resolveSame!(offer);
    expect(await pendingSame).toMatchObject({
      phase: 'ready',
      ready: offer,
      offer,
      checkError: null,
      checkedAt: '2026-11-24T03:00:00.000Z',
      message: '可安裝 0.1.2',
    });

    now = new Date('2026-11-24T04:00:00.000Z');
    const newer: UpdateOffer = { version: '0.1.3' };
    updater.found = async () => newer;
    expect(await service.check()).toMatchObject({
      phase: 'ready',
      ready: offer,
      offer: newer,
      checkError: null,
      checkedAt: '2026-11-24T04:00:00.000Z',
      message: '可安裝 0.1.2；有新版本 0.1.3',
    });
    expect(events).toContain('device.update_available: 有新版本 0.1.3。');

    now = new Date('2026-11-24T05:00:00.000Z');
    updater.found = async () => null;
    expect(await service.check()).toMatchObject({
      phase: 'ready',
      ready: offer,
      offer: null,
      checkError: null,
      checkedAt: '2026-11-24T05:00:00.000Z',
      message: '可安裝 0.1.2',
    });
    await service.close();
  });
});

describe('downloading an update', () => {
  it('offers the release for install only once the download finishes, reporting progress meanwhile', async () => {
    const { service, updater, events } = await open();
    await service.check();
    const download = service.download({ version: offer.version });
    updater.downloads[0]!.progress(62, 100);
    const downloading = service.status();
    expect(downloading).toMatchObject({ phase: 'downloading', offer, progress: { transferred: 62, total: 100, percent: 62 }, message: '下載中 62%' });
    expect('ready' in downloading).toBe(false);
    updater.downloads[0]!.finish();
    const completed = await download;
    expect(completed).toMatchObject({ phase: 'ready', ready: offer, offer, checkError: null, message: '可安裝 0.1.2' });
    expect('progress' in completed).toBe(false);
    expect(events).toContain('device.update_ready: 版本 0.1.2 已下載。');
  });

  it('returns to the same offer when cancelled, and to an error with nothing installable when the download fails', async () => {
    const { service, updater, events } = await open();
    await service.check();
    const cancelled = service.download({ version: offer.version });
    await service.cancel();
    const afterCancel = await cancelled;
    expect(afterCancel).toMatchObject({ phase: 'available', offer });
    expect('ready' in afterCancel).toBe(false);
    expect('progress' in afterCancel).toBe(false);
    const failed = service.download({ version: offer.version });
    updater.downloads[1]!.fail(new Error('sha512 checksum mismatch'));
    const afterFailure = await failed;
    expect(afterFailure).toMatchObject({
      phase: 'error', offer, error: { code: 'update_download_failed', detail: 'sha512 checksum mismatch' }, message: '下載失敗，請重新下載。',
    });
    expect('ready' in afterFailure).toBe(false);
    expect('progress' in afterFailure).toBe(false);
    expect(events).toContain('device.update_download_failed: sha512 checksum mismatch');
  });

  it('keeps only the origin and path of a URL in the updater\'s words, since a release download redirects to a signed address', async () => {
    const { service, updater, events } = await open();
    await service.check();
    const failed = service.download({ version: offer.version });
    updater.downloads[0]!.fail(new Error('Cannot download "https://objects.example.test/release.zip?X-Amz-Signature=s3cr3t", status 403'));
    const detail = 'Cannot download "https://objects.example.test/release.zip", status 403';
    expect(await failed).toMatchObject({ error: { code: 'update_download_failed', detail } });
    expect(events).toContain(`device.update_download_failed: ${detail}`);
  });

  it('downloads only the version the person chose', async () => {
    const { service } = await open();
    await expect(service.download({ version: offer.version })).rejects.toMatchObject({ code: 'update_not_available' });
    await service.check();
    await expect(service.download({ version: '0.1.3' })).rejects.toMatchObject({ code: 'update_offer_changed' });
  });

  it('gives up the installable release when a newer download starts, because the updater replaces the downloaded file', async () => {
    const { service, updater } = await ready();
    updater.found = async () => ({ version: '0.1.3' });
    expect(await service.check()).toMatchObject({ phase: 'ready', ready: offer, offer: { version: '0.1.3' }, checkError: null });
    void service.download({ version: '0.1.3' });
    const downloading = service.status();
    expect(downloading).toMatchObject({ phase: 'downloading', offer: { version: '0.1.3' } });
    expect('ready' in downloading).toBe(false);
  });
});

describe('installing an update', () => {
  it('installs only a downloaded release the person chose', async () => {
    const { service } = await open();
    await service.check();
    await expect(service.apply({ version: offer.version })).rejects.toMatchObject({ code: 'update_not_ready' });
    const downloaded = await ready();
    await expect(downloaded.service.apply({ version: '0.1.3' })).rejects.toMatchObject({ code: 'update_offer_changed' });
  });

  it('records the version being installed before the App quits to install it', async () => {
    let recorded: unknown;
    const { service, directory } = await ready({
      restartToInstall: () => { recorded = JSON.parse(readFileSync(path.join(directory, 'state.json'), 'utf8')).installing; },
    });
    expect(await service.apply({ version: offer.version })).toMatchObject({ phase: 'installing' });
    expect(recorded).toEqual({ version: offer.version, failure: null });
  });

  it.each([
    ['the installed version is running', '0.1.2', null, { outcome: 'installed' }, 'device.update_installed'],
    ['the previous version is still running', '0.1.1', null, { outcome: 'incomplete', detail: null }, 'device.update_incomplete'],
    ['the installer refused the update', '0.1.1', 'code failed to satisfy specified code requirement(s)',
      { outcome: 'incomplete', detail: 'code failed to satisfy specified code requirement(s)' }, 'device.update_incomplete'],
  ] as const)('on the next start, records the install when %s', async (_case, runningVersion, failureReason, result, event) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'xr-update-service-'));
    await writeFile(path.join(directory, 'state.json'), JSON.stringify({ lastCheckAttemptAt: null, checkedAt: null, installing: { version: '0.1.2', failure: failureReason } }));
    const restarted = await open({ directory, currentVersion: runningVersion });
    const attempt = restarted.service.status().lastAttempt;
    expect(attempt).toMatchObject({ version: '0.1.2', ...result });
    if (result.outcome === 'installed') expect(attempt && 'detail' in attempt).toBe(false);
    expect(restarted.service.status().message === attempt?.message).toBe(result.outcome === 'installed');
    expect(restarted.events).toHaveLength(1);
    expect(restarted.events[0]?.startsWith(`${event}: `)).toBe(true);
    if (failureReason) {
      expect(attempt?.message.includes(failureReason)).toBe(false);
      expect(restarted.events[0]?.includes(failureReason)).toBe(true);
    }
    const again = await open({ directory, currentVersion: runningVersion });
    expect(again.service.status().lastAttempt).toBeNull();
    expect(again.events).toEqual([]);
  });

  it('keeps the first line of why the installer could not take over for the next start', async () => {
    const { service, directory } = await ready();
    await service.apply({ version: offer.version });
    await service.close();
    await service.recordInstallFailure(new Error('Squirrel refused the update\n    at ShipIt (native)'));
    const restarted = await open({ directory });
    expect(restarted.service.status().lastAttempt).toMatchObject({ outcome: 'incomplete', detail: 'Squirrel refused the update' });
  });

  it('does not start a download when closed while waiting on an in-flight check', async () => {
    const updater = new FakeUpdater(async () => offer);
    const { service } = await open({ updater });
    await service.check();

    let resolveCheck: ((value: UpdateOffer | null) => void) | null = null;
    updater.found = () => new Promise<UpdateOffer | null>((resolve) => {
      resolveCheck = resolve;
    });
    const checking = service.check();
    await eventually(() => expect(resolveCheck).not.toBeNull());
    const downloading = service.download({ version: offer.version });
    const closing = service.close();
    resolveCheck!(offer);

    await Promise.all([checking, downloading, closing]);
    expect(updater.downloads).toHaveLength(0);
  });

  it('does not overwrite installing when a background check finishes after apply()', async () => {
    let resolveCheck: ((value: UpdateOffer | null) => void) | null = null;
    let rejectCheck: ((error: Error) => void) | null = null;
    const restart = vi.fn();
    const { service, updater } = await ready({ restartToInstall: restart });

    updater.found = () => new Promise<UpdateOffer | null>((resolve, reject) => {
      resolveCheck = resolve;
      rejectCheck = reject;
    });
    const checking = service.check();
    await eventually(() => expect(resolveCheck).not.toBeNull());

    await service.apply({ version: offer.version });
    expect(service.status().phase).toBe('installing');
    expect(restart).toHaveBeenCalledTimes(1);

    resolveCheck!({ version: '0.1.3' });
    const checked = await checking;
    expect(checked.phase).toBe('installing');
    expect(service.status().phase).toBe('installing');

    const failedCase = await ready({ restartToInstall: vi.fn() });
    rejectCheck = null;
    failedCase.updater.found = () => new Promise<UpdateOffer | null>((_resolve, reject) => {
      rejectCheck = reject;
    });
    const failingCheck = failedCase.service.check();
    await eventually(() => expect(rejectCheck).not.toBeNull());
    await failedCase.service.apply({ version: offer.version });
    rejectCheck!(failure('ERR_UPDATER_LATEST_VERSION_NOT_FOUND'));
    await failingCheck;
    expect(failedCase.service.status().phase).toBe('installing');

    const concurrentRestart = vi.fn();
    const concurrentCheck = vi.fn(async () => ({ version: '0.1.4' }));
    const concurrentCase = await ready({ restartToInstall: concurrentRestart });
    concurrentCase.updater.found = concurrentCheck;
    const seenPhases: string[] = [];
    concurrentCase.service.subscribe(() => {
      seenPhases.push(concurrentCase.service.status().phase);
    });
    const applying = concurrentCase.service.apply({ version: offer.version });
    const overlappingCheck = concurrentCase.service.check();
    await Promise.all([applying, overlappingCheck]);
    expect(concurrentRestart).toHaveBeenCalledTimes(1);
    expect(concurrentCheck).not.toHaveBeenCalled();
    expect(concurrentCase.service.status().phase).toBe('installing');
    expect(seenPhases).toEqual(['installing']);
  });

  it('recovers from state write failures during check() and apply() without leaving stale state', async () => {
    const checkBlock = await open();
    const stateFile = path.join(checkBlock.directory, 'state.json');
    let resolveCheck: ((value: UpdateOffer | null) => void) | null = null;
    checkBlock.updater.found = () => new Promise<UpdateOffer | null>((resolve) => {
      resolveCheck = resolve;
    });

    const checking = checkBlock.service.check();
    await eventually(() => expect(resolveCheck).not.toBeNull());
    expect(checkBlock.service.status().phase).toBe('checking');

    await rm(stateFile, { force: true });
    await mkdir(stateFile);
    resolveCheck!(offer);
    await expect(checking).rejects.toThrow();
    expect(checkBlock.service.status().phase).toBe('idle');
    expect(checkBlock.service.status().checkedAt).toBeNull();

    await rm(stateFile, { recursive: true, force: true });
    checkBlock.updater.found = async () => offer;
    expect((await checkBlock.service.check()).phase).toBe('available');

    const restart = vi.fn();
    const applyBlock = await ready({ restartToInstall: restart });
    const applyStateFile = path.join(applyBlock.directory, 'state.json');
    await rm(applyStateFile, { force: true });
    await mkdir(applyStateFile);
    await expect(applyBlock.service.apply({ version: offer.version })).rejects.toThrow();
    expect(applyBlock.service.status().phase).toBe('ready');
    expect(restart).not.toHaveBeenCalled();

    await rm(applyStateFile, { recursive: true, force: true });
    await applyBlock.service.recordInstallFailure(new Error('should not write stale installing'));
    const restarted = await open({ directory: applyBlock.directory });
    expect(restarted.service.status().lastAttempt).toBeNull();

    const closedRestart = vi.fn();
    const closingApply = await ready({ restartToInstall: closedRestart });
    const applying = closingApply.service.apply({ version: offer.version });
    const closing = closingApply.service.close();
    await Promise.all([applying, closing]);
    expect(closedRestart).not.toHaveBeenCalled();
    const reopenedAfterClose = await open({ directory: closingApply.directory });
    expect(reopenedAfterClose.service.status().lastAttempt).toBeNull();
  });

  it('ignores download progress callbacks fired after cancellation or close', async () => {
    const { service, updater } = await open();
    await service.check();
    const downloading = service.download({ version: offer.version });
    const active = updater.downloads[0]!;
    await service.cancel();
    await downloading;
    expect(service.status().phase).toBe('available');

    active.progress(50, 100);
    expect(service.status().phase).toBe('available');

    const second = service.download({ version: offer.version });
    const activeSecond = updater.downloads[1]!;
    await service.close();
    await second;
    activeSecond.progress(80, 100);
    expect(service.status().phase).toBe('available');
  });

  it('isolates exceptions thrown by one subscriber so other subscribers and transitions still run', async () => {
    const { service, updater } = await open();
    const phases: string[] = [];
    service.subscribe(() => {
      throw new Error('listener boom');
    });
    service.subscribe(() => {
      phases.push(service.status().phase);
    });

    await expect(service.check()).resolves.toMatchObject({ phase: 'available', offer });
    const downloading = service.download({ version: offer.version });
    updater.downloads[0]!.progress(40, 100);
    updater.downloads[0]!.finish();
    await expect(downloading).resolves.toMatchObject({ phase: 'ready', ready: offer });
    expect(phases).toEqual(['checking', 'available', 'downloading', 'downloading', 'ready']);
  });
});
