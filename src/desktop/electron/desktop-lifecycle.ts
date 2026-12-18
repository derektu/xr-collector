import type { LogWriter } from '../../shared/log/log-types.js';

export interface Closable {
  close(): Promise<void>;
}

export interface Destroyable {
  destroy(): void;
}

export interface UpdateCheckHandle {
  wake(): Promise<boolean>;
  stop(): void;
}

export interface InstallQuitHandle {
  quitAndInstall(): void;
}

export interface DesktopLifecycleOptions {
  log: LogWriter & { flushed(): Promise<void> };
  mainWindow: Destroyable;
  quit(): void;
  reopenAfterFailedInstall(error: unknown): Promise<void>;
}

export class DesktopLifecycle<R extends Closable = Closable> {
  private state: 'running' | 'closing' | 'closed' = 'running';
  private quittingValue = false;
  private installAfterQuit = false;
  private runtimeValue: R | null = null;
  private updateServiceValue: Closable | null = null;
  private trayValue: Destroyable | null = null;
  private stopSleepWatch: (() => void) | null = null;
  private updateCheckSchedulerValue: UpdateCheckHandle | null = null;
  private updaterValue: InstallQuitHandle | null = null;

  constructor(private readonly options: DesktopLifecycleOptions) {}

  get quitting(): boolean { return this.quittingValue; }
  get runtime(): R | null { return this.runtimeValue; }
  get updateCheckScheduler(): UpdateCheckHandle | null { return this.updateCheckSchedulerValue; }

  markQuitting(): void { this.quittingValue = true; }
  setRuntime(runtime: R): void {
    if (this.state !== 'running') {
      void runtime.close().catch((error: unknown) => {
        this.options.log.write({ level: 'error', source: 'desktop', message: 'Unable to close runtime registered after shutdown', error });
      });
      return;
    }
    this.runtimeValue = runtime;
  }
  setUpdateService(updateService: Closable): void { this.updateServiceValue = updateService; }
  setTray(tray: Destroyable): void { this.trayValue = tray; }
  setSleepWatch(stop: () => void): void { this.stopSleepWatch = stop; }
  setUpdateCheckScheduler(scheduler: UpdateCheckHandle): void { this.updateCheckSchedulerValue = scheduler; }
  setUpdater(updater: InstallQuitHandle): void { this.updaterValue = updater; }

  requestInstallAfterQuit(): void {
    this.installAfterQuit = true;
    this.options.quit();
  }

  async failStartup(error: unknown): Promise<void> {
    this.options.log.write({ level: 'error', source: 'desktop', message: 'XR Collector failed to start', error });
    if (this.state !== 'running') return;
    this.state = 'closing';
    try {
      await this.teardown();
    } catch (cleanupError) {
      this.options.log.write({ level: 'error', source: 'desktop', message: 'Unable to stop the failed startup', error: cleanupError });
    }
    await this.options.log.flushed();
    this.state = 'closed';
    this.options.quit();
  }

  beforeQuit(event: { preventDefault(): void }): void {
    if (this.state === 'closed') return;
    if (this.state === 'closing') {
      event.preventDefault();
      return;
    }
    if (!this.runtimeValue && !this.updateServiceValue) {
      this.teardownSync();
      this.state = 'closed';
      return;
    }
    event.preventDefault();
    this.state = 'closing';
    void this.quitCleanly();
  }

  private teardownSync(): void {
    this.quittingValue = true;
    this.stopSleepWatch?.();
    this.stopSleepWatch = null;
    this.updateCheckSchedulerValue?.stop();
    this.updateCheckSchedulerValue = null;
    this.trayValue?.destroy();
    this.trayValue = null;
    this.options.mainWindow.destroy();
  }

  private async teardown(): Promise<void> {
    this.teardownSync();
    const activeUpdateService = this.updateServiceValue;
    this.updateServiceValue = null;
    const activeRuntime = this.runtimeValue;
    this.runtimeValue = null;
    const updateResult = activeUpdateService ? await Promise.allSettled([activeUpdateService.close()]) : [];
    const runtimeResult = activeRuntime ? await Promise.allSettled([activeRuntime.close()]) : [];
    const failed = [...updateResult, ...runtimeResult]
      .find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async quitCleanly(): Promise<void> {
    try {
      await this.teardown();
    } catch (error) {
      this.options.log.write({ level: 'error', source: 'desktop', message: 'Unable to safely close before quitting', error });
      if (this.installAfterQuit) {
        this.state = 'closed';
        await this.options.reopenAfterFailedInstall(error);
        return;
      }
    }
    await this.options.log.flushed();
    this.state = 'closed';
    // External: The NSIS installer that quitAndInstall starts ends every process running from the install folder, forcibly after about two seconds.
    // https://github.com/electron-userland/electron-builder/blob/electron-builder%4026.15.3/packages/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh
    if (this.installAfterQuit && this.updaterValue) this.updaterValue.quitAndInstall();
    else this.options.quit();
  }
}
