// Broken, a failed startup leaves a hidden zombie process behind, or quitting skips closing the runtime and update service.
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { DesktopLifecycle } from '../../../src/desktop/electron/desktop-lifecycle.js';
import { MainWindow } from '../../../src/desktop/electron/window/main-window.js';
import { recordingLog } from '../../support/log.js';
import { flushMicrotasks } from '../../support/wait.js';

function fakeWindow() {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  const window = {
    destroyed: false,
    hidden: false,
    webContents: {
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
      send: () => undefined,
    },
    once(event: string, listener: (...args: unknown[]) => void) { this.on(event, listener); },
    on(event: string, listener: (...args: unknown[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), listener]);
    },
    async loadURL() {
      for (const listener of handlers.get('ready-to-show') ?? []) listener();
    },
    show() {},
    focus() {},
    hide() { this.hidden = true; },
    destroy() { this.destroyed = true; },
    removeMenu() {},
    isMinimized() { return false; },
    restore() {},
    emitClose() {
      let prevented = false;
      const event = { preventDefault: () => { prevented = true; } };
      for (const listener of handlers.get('close') ?? []) listener(event);
      return prevented;
    },
  };
  return window;
}

function testLog() {
  const flushed = vi.fn(async () => undefined);
  return Object.assign(recordingLog(), { flushed });
}

describe('DesktopLifecycle', () => {
  it('marks quitting, destroys the window and resources, and lets app.quit exit when startup fails after window creation', async () => {
    const log = testLog();
    const browserWindow = fakeWindow();
    const quit = vi.fn();
    const stopSleepWatch = vi.fn();
    const stopScheduler = vi.fn();
    const destroyTray = vi.fn();
    const closeUpdateService = vi.fn(async () => undefined);
    const closeRuntime = vi.fn(async () => undefined);
    let lifecycle!: DesktopLifecycle;
    const mainWindow = new MainWindow({
      platform: 'darwin',
      hidden: false,
      size: { width: 1240, height: 820 },
      preload: '/app/preload.cjs',
      log,
      createWindow: (_options: BrowserWindowConstructorOptions) => browserWindow as unknown as BrowserWindow,
      focusApp: () => undefined,
      openExternal: () => undefined,
      runtime: () => lifecycle.runtime && { url: 'http://127.0.0.1:7175', activeVaultId: () => 'vault-a' },
      quitting: () => lifecycle.quitting,
      sessionEnded: () => lifecycle.markQuitting(),
      closedByPerson: () => undefined,
    });
    lifecycle = new DesktopLifecycle({
      log,
      mainWindow,
      quit,
      reopenAfterFailedInstall: vi.fn(async () => undefined),
    });

    lifecycle.setSleepWatch(stopSleepWatch);
    lifecycle.setUpdateService({ close: closeUpdateService });
    lifecycle.setRuntime({ close: closeRuntime });
    await mainWindow.open(false);
    lifecycle.setTray({ destroy: destroyTray });
    lifecycle.setUpdateCheckScheduler({ wake: async () => false, stop: stopScheduler });

    expect(lifecycle.quitting).toBe(false);
    await lifecycle.failStartup(new Error('tray failed'));

    expect(lifecycle.quitting).toBe(true);
    expect(lifecycle.runtime).toBeNull();
    expect(lifecycle.updateCheckScheduler).toBeNull();
    expect(stopSleepWatch).toHaveBeenCalledOnce();
    expect(stopScheduler).toHaveBeenCalledOnce();
    expect(destroyTray).toHaveBeenCalledOnce();
    expect(browserWindow.destroyed).toBe(true);
    expect(mainWindow.current).toBeNull();
    expect(closeUpdateService).toHaveBeenCalledOnce();
    expect(closeRuntime).toHaveBeenCalledOnce();
    expect(log.flushed).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();

    const beforeQuitPrevented = vi.fn();
    lifecycle.beforeQuit({ preventDefault: beforeQuitPrevented });
    expect(beforeQuitPrevented).not.toHaveBeenCalled();

    expect(browserWindow.emitClose()).toBe(false);
    expect(browserWindow.hidden).toBe(false);
  });

  it('closes runtime even when updateService.close rejects during before-quit, and blocks premature duplicate quit', async () => {
    const log = testLog();
    const mainWindow = { destroy: vi.fn() };
    const quit = vi.fn();
    let releaseRuntime!: () => void;
    const runtimeClosing = new Promise<void>((resolve) => { releaseRuntime = resolve; });
    const order: string[] = [];
    const lifecycle = new DesktopLifecycle({
      log,
      mainWindow,
      quit,
      reopenAfterFailedInstall: vi.fn(async () => undefined),
    });
    lifecycle.setUpdateService({
      close: async () => {
        order.push('update');
        throw new Error('update close failed');
      },
    });
    lifecycle.setRuntime({
      close: async () => {
        order.push('runtime');
        await runtimeClosing;
      },
    });

    const firstPrevent = vi.fn();
    lifecycle.beforeQuit({ preventDefault: firstPrevent });
    expect(firstPrevent).toHaveBeenCalledOnce();
    expect(lifecycle.quitting).toBe(true);
    expect(mainWindow.destroy).toHaveBeenCalledOnce();

    const secondPrevent = vi.fn();
    lifecycle.beforeQuit({ preventDefault: secondPrevent });
    expect(secondPrevent).toHaveBeenCalledOnce();

    releaseRuntime();
    await flushMicrotasks();

    expect(order).toEqual(['update', 'runtime']);
    expect(quit).toHaveBeenCalledOnce();

    const finalPrevent = vi.fn();
    lifecycle.beforeQuit({ preventDefault: finalPrevent });
    expect(finalPrevent).not.toHaveBeenCalled();
  });

  it('hands off to quitAndInstall after clean shutdown, or reopens when closing fails during install', async () => {
    const log = testLog();
    const quit = vi.fn();
    const quitAndInstall = vi.fn();
    const reopen = vi.fn(async () => undefined);
    const lifecycle = new DesktopLifecycle({
      log,
      mainWindow: { destroy: vi.fn() },
      quit,
      reopenAfterFailedInstall: reopen,
    });
    lifecycle.setUpdater({ quitAndInstall });
    lifecycle.setRuntime({ close: async () => undefined });
    lifecycle.requestInstallAfterQuit();
    expect(quit).toHaveBeenCalledOnce();

    lifecycle.beforeQuit({ preventDefault: vi.fn() });
    await flushMicrotasks();
    expect(quitAndInstall).toHaveBeenCalledOnce();
    expect(reopen).not.toHaveBeenCalled();

    const failing = new DesktopLifecycle({
      log,
      mainWindow: { destroy: vi.fn() },
      quit: vi.fn(),
      reopenAfterFailedInstall: reopen,
    });
    failing.setUpdater({ quitAndInstall: vi.fn() });
    failing.setRuntime({ close: async () => { throw new Error('close failed'); } });
    failing.requestInstallAfterQuit();
    failing.beforeQuit({ preventDefault: vi.fn() });
    await flushMicrotasks();
    expect(reopen).toHaveBeenCalledOnce();
  });

  it('closes a runtime immediately if setRuntime is called after shutdown has started', async () => {
    const log = testLog();
    const lifecycle = new DesktopLifecycle({
      log,
      mainWindow: { destroy: vi.fn() },
      quit: vi.fn(),
      reopenAfterFailedInstall: vi.fn(async () => undefined),
    });
    lifecycle.beforeQuit({ preventDefault: vi.fn() });

    const lateClose = vi.fn(async () => { throw new Error('late close failed'); });
    lifecycle.setRuntime({ close: lateClose });
    await flushMicrotasks();

    expect(lateClose).toHaveBeenCalledOnce();
    expect(lifecycle.runtime).toBeNull();
    expect(log.records).toContainEqual(expect.objectContaining({
      level: 'error',
      source: 'desktop',
      message: 'Unable to close runtime registered after shutdown',
    }));
  });
});
