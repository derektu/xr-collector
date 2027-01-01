import path from 'node:path';
import type { DeviceEvent, DeviceEventRecorder } from '../../shared/activity/activity-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  DeviceUpdateStatus, DeviceUpdateStatusBase, UpdateError, UpdateInstallResult, UpdateOffer, UpdateSelection,
} from '../../shared/api/update-types.js';
import { errorCode } from '../../shared/lib/errors.js';
import { trimUrlsToPath } from '../../shared/lib/url.js';
import { readJsonFile, writeJsonFile } from '../../shared/lib/json-file.js';
import { isRecord } from '../../shared/lib/records.js';
import { SerialQueue } from '../../shared/lib/serial.js';
import type { AppUpdater, UpdateAccess } from './types.js';
import { updateStepText } from '../../shared/api/update-step.js';

interface SavedUpdateState {
  lastCheckAttemptAt: string | null;
  checkedAt: string | null;
  installing: { version: string; failure: string | null } | null;
}

export interface UpdateServiceOptions {
  updater: AppUpdater;
  currentVersion: string;
  target: string;
  directory: string;
  now?: () => Date;
  event?: DeviceEventRecorder;
  /** Ends the App through its normal quit and hands the downloaded update to the platform installer. */
  restartToInstall: () => void;
}

// External: The GitHub and generic providers report a release without this platform's latest*.yml with this code:
// https://github.com/electron-userland/electron-builder/blob/electron-updater%406.8.12/packages/electron-updater/src/providers/GitHubProvider.ts
// https://github.com/electron-userland/electron-builder/blob/electron-updater%406.8.12/packages/electron-updater/src/providers/GenericProvider.ts
const NO_RELEASE_FOR_PLATFORM = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND';

const EMPTY_STATE: SavedUpdateState = { lastCheckAttemptAt: null, checkedAt: null, installing: null };

/**
 * The device's App update: checking for a newer release, downloading it, and handing it to the
 * installer, all on the person's request; and, on the next start, recording whether the version
 * that was being installed is the one now running.
 */
export class UpdateService implements UpdateAccess {
  private readonly stateFile: string;
  private readonly now: () => Date;
  private state: DeviceUpdateStatus;
  private saved: SavedUpdateState = EMPTY_STATE;
  private readonly listeners = new Set<() => void>();
  private lastCheckEvent: string | null = null;
  private checkWork: Promise<DeviceUpdateStatus> | null = null;
  private downloadWork: Promise<DeviceUpdateStatus> | null = null;
  private downloadAbort: AbortController | null = null;
  private readonly saves = new SerialQueue();
  private closed = false;

  private constructor(private readonly options: UpdateServiceOptions) {
    this.stateFile = path.join(options.directory, 'state.json');
    this.now = options.now ?? (() => new Date());
    const available = options.updater.available;
    this.state = {
      phase: 'idle', currentVersion: options.currentVersion, target: options.target, installerAvailable: available,
      lastAttempt: null, lastCheckAttemptAt: null, checkedAt: null,
      message: available ? '尚未檢查更新。' : '此執行環境無法安裝更新。',
    };
  }

  static async open(options: UpdateServiceOptions): Promise<UpdateService> {
    const service = new UpdateService(options);
    await service.restore();
    return service;
  }

  status(): DeviceUpdateStatus { return structuredClone(this.state); }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  check(): Promise<DeviceUpdateStatus> {
    if (this.closed || this.state.phase === 'downloading' || this.state.phase === 'installing') return Promise.resolve(this.status());
    this.checkWork ??= this.performCheck().finally(() => { this.checkWork = null; });
    return this.checkWork;
  }

  async download(selection: UpdateSelection): Promise<DeviceUpdateStatus> {
    if (this.isStopped()) return this.status();
    if (this.checkWork) await this.checkWork;
    if (this.isStopped()) return this.status();
    const offer = offerOf(this.state);
    if (!offer) throw new CollectorError('update_not_available', '目前沒有可下載的更新。');
    if (offer.version !== selection.version) throw new CollectorError('update_offer_changed', '可用更新已改變，請重新確認版本後再操作。');
    this.downloadWork ??= this.performDownload(offer).finally(() => { this.downloadWork = null; this.downloadAbort = null; });
    return this.downloadWork;
  }

  async apply(selection: UpdateSelection): Promise<DeviceUpdateStatus> {
    if (this.isStopped()) return this.status();
    const ready = readyOf(this.state);
    if (!ready) throw new CollectorError('update_not_ready', '請先下載更新。');
    if (ready.version !== selection.version) throw new CollectorError('update_offer_changed', '可下載的更新已改變，請重新確認版本後再操作。');
    const wrote = await this.persist((current) => {
      if (this.isStopped() || current.installing) return null;
      return { ...current, installing: { version: ready.version, failure: null } };
    });
    if (!wrote || this.state.phase === 'installing') return this.status();
    this.transition({
      ...this.base({ message: stepMessage('installing', ready.version) }),
      phase: 'installing',
      ready,
    });
    this.options.restartToInstall();
    return this.status();
  }

  async cancel(): Promise<DeviceUpdateStatus> {
    this.downloadAbort?.abort();
    await this.downloadWork;
    return this.status();
  }

  /** Keeps why the installer did not take over, for the next start to show with the incomplete install. */
  async recordInstallFailure(error: unknown): Promise<void> {
    const failure = messageOf(error, '安裝程式沒有接手。');
    await this.persist((current) => (
      current.installing
        ? { ...current, installing: { ...current.installing, failure } }
        : null
    ));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.downloadAbort?.abort();
    await Promise.allSettled([this.checkWork, this.downloadWork, this.saves.idle()]);
  }

  private async performCheck(): Promise<DeviceUpdateStatus> {
    const attemptedAt = this.now().toISOString();
    await this.persist((current) => ({ ...current, lastCheckAttemptAt: attemptedAt }));
    if (this.isStopped()) return this.status();
    const previousState = this.state;
    const ready = this.state.phase === 'ready' ? this.state.ready : null;
    const previousOffer = offerOf(this.state);
    const checkingBase = this.base({ lastCheckAttemptAt: attemptedAt, message: '正在檢查更新…' });
    this.transition(ready
      ? { ...checkingBase, phase: 'ready', ready, offer: previousOffer, checkError: null }
      : { ...checkingBase, phase: 'checking', offer: previousOffer });
    let offer: UpdateOffer | null;
    try {
      offer = await this.options.updater.check();
    } catch (error) {
      if (errorCode(error) !== NO_RELEASE_FOR_PLATFORM) {
        if (this.isStopped()) return this.status();
        const detail = messageOf(error, '無法檢查更新。');
        const checkError: UpdateError = { code: 'update_source_failed', detail };
        const failedBase = this.base({ message: '無法檢查更新，請稍後再試。' });
        this.transition(ready
          ? { ...failedBase, phase: 'ready', ready, offer: previousOffer, checkError }
          : { ...failedBase, phase: 'error', error: checkError, offer: previousOffer });
        this.emitCheckTransition(`failed:${detail}`, {
          eventType: 'device.update_check_failed',
          message: detail,
          errorCode: 'update_source_failed',
        });
        return this.status();
      }
      offer = null;
    }
    if (this.isStopped()) return this.status();
    const checkedAt = this.now().toISOString();
    try {
      await this.persist((current) => ({ ...current, checkedAt }));
    } catch (error) {
      if (!this.isStopped()) {
        this.transition({ ...previousState, lastCheckAttemptAt: attemptedAt });
      }
      throw error;
    }
    if (this.isStopped()) return this.status();
    if (!offer) {
      this.lastCheckEvent = 'up_to_date';
      this.transition(ready
        ? { ...this.base({ checkedAt, message: stepMessage('ready', ready.version) }), phase: 'ready', ready, offer: null, checkError: null }
        : { ...this.base({ checkedAt, message: '已是最新版。' }), phase: 'up_to_date' });
      return this.status();
    }
    const message = !ready ? stepMessage('available', offer.version)
      : ready.version === offer.version ? stepMessage('ready', ready.version)
        : `${stepMessage('ready', ready.version)}；${stepMessage('available', offer.version)}`;
    this.transition(ready
      ? { ...this.base({ checkedAt, message }), phase: 'ready', ready, offer, checkError: null }
      : { ...this.base({ checkedAt, message }), phase: 'available', offer });
    this.emitCheckTransition(`available:${offer.version}`, {
      eventType: 'device.update_available',
      message: `有新版本 ${offer.version}。`,
    });
    return this.status();
  }

  private async performDownload(offer: UpdateOffer): Promise<DeviceUpdateStatus> {
    const abort = new AbortController();
    this.downloadAbort = abort;
    this.transition({
      ...this.base({ message: updateStepText('downloading') }),
      phase: 'downloading',
      offer,
      progress: { transferred: 0, total: 0, percent: 0 },
    });
    try {
      await this.options.updater.download((transferred, total) => {
        if (abort.signal.aborted || this.closed || this.state.phase !== 'downloading') return;
        const percent = total > 0 ? Math.floor(transferred / total * 100) : 0;
        const current = this.state.progress;
        if (percent !== current.percent || total !== current.total) {
          this.transition({
            ...this.base({ message: updateStepText('downloading', total > 0 ? percent : null) }),
            phase: 'downloading',
            offer,
            progress: { transferred, total, percent },
          });
        }
      }, abort.signal);
      if (abort.signal.aborted) throw abort.signal.reason;
      this.transition({
        ...this.base({ message: stepMessage('ready', offer.version) }),
        phase: 'ready',
        ready: offer,
        offer,
        checkError: null,
      });
      this.options.event?.({ eventType: 'device.update_ready', message: `版本 ${offer.version} 已下載。` });
    } catch (error) {
      if (abort.signal.aborted) {
        this.transition({
          ...this.base({ message: stepMessage('available', offer.version) }),
          phase: 'available',
          offer,
        });
        return this.status();
      }
      const detail = messageOf(error, '下載更新失敗。');
      this.transition({
        ...this.base({ message: '下載失敗，請重新下載。' }),
        phase: 'error',
        error: { code: 'update_download_failed', detail },
        offer,
      });
      this.options.event?.({ eventType: 'device.update_download_failed', message: detail, errorCode: 'update_download_failed' });
    }
    return this.status();
  }

  private async restore(): Promise<void> {
    this.saved = parseState(await readJsonFile(this.stateFile).catch(() => undefined));
    const restoredBase = this.base({ lastCheckAttemptAt: this.saved.lastCheckAttemptAt, checkedAt: this.saved.checkedAt });
    const installing = this.saved.installing;
    if (!installing) {
      this.transition({ ...restoredBase, phase: 'idle' });
      return;
    }
    const result = installResult(installing, this.options.currentVersion);
    await this.persist((current) => ({ ...current, installing: null }));
    if (result.outcome === 'installed') {
      this.transition({ ...restoredBase, phase: 'idle', lastAttempt: result, message: result.message });
      this.options.event?.({ eventType: 'device.update_installed', message: result.message });
    } else {
      this.transition({ ...restoredBase, phase: 'idle', lastAttempt: result });
      this.options.event?.({
        eventType: 'device.update_incomplete',
        message: result.detail ? `${result.version} 未完成安裝：${result.detail}` : result.message,
        errorCode: 'update_incomplete',
      });
    }
  }

  private emitCheckTransition(key: string, event: DeviceEvent): void {
    if (this.lastCheckEvent === key) return;
    this.lastCheckEvent = key;
    this.options.event?.(event);
  }

  private base(overrides: Partial<DeviceUpdateStatusBase> = {}): DeviceUpdateStatusBase {
    return {
      currentVersion: this.state.currentVersion,
      target: this.state.target,
      installerAvailable: this.state.installerAvailable,
      lastAttempt: this.state.lastAttempt,
      lastCheckAttemptAt: this.state.lastCheckAttemptAt,
      checkedAt: this.state.checkedAt,
      message: this.state.message,
      ...overrides,
    };
  }

  private isStopped(): boolean {
    return this.closed || this.state.phase === 'installing';
  }

  private transition(next: DeviceUpdateStatus): void {
    this.state = next;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch { }
    }
  }

  private persist(update: (current: SavedUpdateState) => SavedUpdateState | null): Promise<boolean> {
    return this.saves.run(async () => {
      const candidate = update(this.saved);
      if (!candidate) return false;
      await writeJsonFile(this.stateFile, structuredClone(candidate));
      this.saved = candidate;
      return true;
    });
  }
}

function offerOf(state: DeviceUpdateStatus): UpdateOffer | null {
  switch (state.phase) {
    case 'checking':
    case 'available':
    case 'downloading':
    case 'ready':
    case 'error':
      return state.offer;
    case 'idle':
    case 'up_to_date':
    case 'installing':
      return null;
  }
}

function readyOf(state: DeviceUpdateStatus): UpdateOffer | null {
  return state.phase === 'ready' || state.phase === 'installing' ? state.ready : null;
}

function stepMessage(step: 'available' | 'ready' | 'installing', version: string): string {
  return `${updateStepText(step)} ${version}`;
}

function installResult(installing: NonNullable<SavedUpdateState['installing']>, currentVersion: string): UpdateInstallResult {
  const { version } = installing;
  if (currentVersion === version) return { version, outcome: 'installed', message: `已安裝 ${version}。` };
  return { version, outcome: 'incomplete', message: `${version} 未完成安裝，請手動下載安裝。`, detail: installing.failure };
}

function parseState(value: unknown): SavedUpdateState {
  if (!isRecord(value)) return EMPTY_STATE;
  const time = (entry: unknown) => typeof entry === 'string' && Number.isFinite(Date.parse(entry)) ? entry : null;
  const installing = isRecord(value.installing) ? value.installing : null;
  return {
    lastCheckAttemptAt: time(value.lastCheckAttemptAt),
    checkedAt: time(value.checkedAt),
    installing: installing && typeof installing.version === 'string'
      ? { version: installing.version, failure: typeof installing.failure === 'string' ? installing.failure : null }
      : null,
  };
}

function messageOf(error: unknown, fallback: string): string {
  const firstLine = error instanceof Error ? error.message.split('\n')[0]?.trim() : '';
  return firstLine ? trimUrlsToPath(firstLine) : fallback;
}
