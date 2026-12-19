// Broken, vault transfer and location dialogs leak changeHub listeners on unmount, fire duplicate requests after desktop file choices under StrictMode, or carry stale TrashRetention state across vault switches.
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImportPreview, TransferStatus } from '../../../../src/shared/vault/vault-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { changeHub } from '../../../../src/transport/web/infra/use-changes.js';
import { ExchangeActions, followTransfer } from '../../../../src/transport/web/vault/VaultExchange.js';
import { VaultLocationSection } from '../../../../src/transport/web/vault/VaultLocation.js';
import { TrashRetention } from '../../../../src/transport/web/vault/TrashRetention.js';
import { flushMicrotasks } from '../../../support/wait.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  vi.restoreAllMocks();
});

function setupDom(desktop?: Record<string, unknown>): HTMLDivElement {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(dom.HTMLElement.prototype, 'showModal', { value: vi.fn(), configurable: true });
  const win = desktop ? Object.assign(dom.window, { xrCollectorDesktop: desktop }) : dom.window;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('Element', dom.Element);
  vi.stubGlobal('Node', dom.Node);
  vi.stubGlobal('Event', dom.Event);
  vi.stubGlobal('MouseEvent', dom.MouseEvent);
  return dom.document.getElementById('root') as HTMLDivElement;
}

function trackHubListeners(): { active: () => number } {
  let count = 0;
  const original = changeHub.listen.bind(changeHub);
  vi.spyOn(changeHub, 'listen').mockImplementation((listener) => {
    count += 1;
    const stop = original(listener);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      count -= 1;
      stop();
    };
  });
  return { active: () => count };
}

const idleStatus: TransferStatus = {
  state: 'idle',
  message: '',
  vaultPath: '/vault',
  relocationUnavailable: null,
};

const runningStatus: TransferStatus = {
  state: 'extracting',
  operation: 'import',
  message: 'applying',
  completedFiles: 0,
  totalFiles: 3,
  vaultPath: '/vault',
  relocationUnavailable: null,
};

const previewFixture: ImportPreview = {
  id: 'preview-1',
  package: { fileName: 'backup.zip', exportedAt: '2026-10-15T06:00:00.000Z', machine: 'Mac' },
  merge: { documents: { added: 1, updated: 0, removed: 0 }, subscriptions: { added: 0, updated: 0, removed: 0 } },
  replace: { documents: { added: 1, updated: 0, removed: 0 }, subscriptions: { added: 0, updated: 0, removed: 0 } },
  localNewer: 0,
};

describe('VaultExchange', () => {
  it('unregisters the changeHub listener and passes the signal to vaultTransferStatus when followTransfer aborts', async () => {
    const hub = trackHubListeners();
    const seenSignals: Array<AbortSignal | undefined> = [];
    vi.spyOn(api, 'vaultTransferStatus').mockImplementation((signal) => {
      seenSignals.push(signal);
      return Promise.resolve(runningStatus);
    });

    const controller = new AbortController();
    const pending = followTransfer(controller.signal);
    await flushMicrotasks();

    expect(seenSignals).toEqual([controller.signal]);
    expect(hub.active()).toBe(1);

    controller.abort(new Error('unmounted'));
    await expect(pending).rejects.toThrow('unmounted');
    expect(hub.active()).toBe(0);
  });

  it('aborts transfer polling and releases all changeHub listeners when ImportDialog unmounts during apply', async () => {
    const container = setupDom();

    const hub = trackHubListeners();
    vi.spyOn(api, 'exportSuggestion').mockResolvedValue({ folder: '/exports', path: '/exports/backup.zip' });
    vi.spyOn(api, 'previewImport').mockResolvedValue(previewFixture);
    vi.spyOn(api, 'applyImport').mockResolvedValue(runningStatus);
    const statusSignals: Array<AbortSignal | undefined> = [];
    vi.spyOn(api, 'vaultTransferStatus').mockImplementation((signal) => {
      statusSignals.push(signal);
      return Promise.resolve(runningStatus);
    });

    const root = createRoot(container);
    activeCleanup = () => {
      act(() => { root.unmount(); });
    };

    await act(async () => {
      root.render(createElement(ExchangeActions, { onNotice: vi.fn() }));
      await flushMicrotasks();
    });

    await act(async () => {
      (container.querySelector('[data-testid="vault-import"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    await act(async () => {
      (container.querySelector('[data-testid="import-compare"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    statusSignals.length = 0;
    await act(async () => {
      (container.querySelector('[data-testid="import-confirm"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    const followSignal = statusSignals.at(-1);
    expect(hub.active()).toBeGreaterThan(0);
    expect(followSignal?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
      activeCleanup = null;
      await flushMicrotasks();
    });

    expect(hub.active()).toBe(0);
    expect(followSignal?.aborted).toBe(true);
  });

  it('sends exportVault once after desktop file choice under StrictMode and retries with overwrite after confirmation', async () => {
    const container = setupDom({
      platform: 'darwin',
      chooseExportFile: vi.fn().mockResolvedValue({ path: '/exports/out.zip', overwriteConfirmed: false }),
    });

    vi.spyOn(api, 'vaultTransferStatus').mockResolvedValue(idleStatus);
    const exportCalls: Array<{ path: string; overwrite: boolean }> = [];
    vi.spyOn(api, 'exportVault').mockImplementation(async (path, overwrite) => {
      exportCalls.push({ path, overwrite });
      if (!overwrite) throw new ApiError('already exists', 'file_exists');
      return {
        state: 'completed',
        operation: 'export',
        message: 'done',
        vaultPath: '/vault',
        relocationUnavailable: null,
        result: { exportPath: path, exportBytes: 128 },
      };
    });

    const root = createRoot(container);
    activeCleanup = () => {
      act(() => { root.unmount(); });
    };

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(ExchangeActions, { onNotice: vi.fn() })));
      await flushMicrotasks();
    });

    await act(async () => {
      (container.querySelector('[data-testid="vault-export"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(exportCalls).toEqual([{ path: '/exports/out.zip', overwrite: false }]);
    expect(container.querySelector('[data-testid="export-exists"] code')?.textContent).toBe('/exports/out.zip');

    await act(async () => {
      (container.querySelector('[data-testid="export-replace"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(exportCalls).toEqual([
      { path: '/exports/out.zip', overwrite: false },
      { path: '/exports/out.zip', overwrite: true },
    ]);
    expect(container.querySelector('[data-testid="export-result-path"]')?.textContent).toBe('/exports/out.zip');
  });

  it('sends previewImport once after desktop file choice under StrictMode', async () => {
    const container = setupDom({
      platform: 'darwin',
      chooseImportFile: vi.fn().mockResolvedValue('/exports/backup.zip'),
    });

    vi.spyOn(api, 'vaultTransferStatus').mockResolvedValue(idleStatus);
    const previewSpy = vi.spyOn(api, 'previewImport').mockResolvedValue(previewFixture);

    const root = createRoot(container);
    activeCleanup = () => {
      act(() => { root.unmount(); });
    };

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(ExchangeActions, { onNotice: vi.fn() })));
      await flushMicrotasks();
    });

    await act(async () => {
      (container.querySelector('[data-testid="vault-import"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledWith('/exports/backup.zip');
    expect(container.querySelector('[data-testid="import-preview"]')).not.toBeNull();
  });

  it('sends inspectVault and openOtherVault once after desktop folder choice under StrictMode', async () => {
    const container = setupDom({
      platform: 'darwin',
      chooseVault: vi.fn().mockResolvedValue('/vault-b'),
    });

    vi.spyOn(api, 'getVaultSetup').mockResolvedValue({
      state: 'ready',
      vaultPath: '/vault',
      newVault: { location: '/vaults', name: 'New' },
    });
    vi.spyOn(api, 'trashRetention').mockResolvedValue(30);
    const completedSwitch: TransferStatus = {
      state: 'completed',
      operation: 'open',
      message: 'done',
      vaultPath: '/vault-b',
      relocationUnavailable: null,
      result: { previousVaultPath: '/vault', interruptedJobs: 0, resumedJobs: 0 },
    };
    const statusSpy = vi.spyOn(api, 'vaultTransferStatus').mockResolvedValue(idleStatus);
    const inspectSpy = vi.spyOn(api, 'inspectVault').mockResolvedValue({
      kind: 'existing',
      path: '/vault-b',
      documentCount: 2,
    });
    const openSpy = vi.spyOn(api, 'openOtherVault').mockImplementation(async () => {
      statusSpy.mockResolvedValue(completedSwitch);
      return completedSwitch;
    });

    const root = createRoot(container);
    activeCleanup = () => {
      act(() => { root.unmount(); });
    };

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(VaultLocationSection, {
        vaultPath: '/vault',
        counts: { documents: 1, sources: 0 },
        onNotice: vi.fn(),
      })));
      await flushMicrotasks();
    });

    await act(async () => {
      (container.querySelector('[data-testid="vault-open-other"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(inspectSpy).toHaveBeenCalledWith('/vault-b');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('/vault-b');
    expect(container.querySelector('[data-testid="open-vault-result-path"]')?.textContent).toBe('/vault-b');
  });

  it('clears stale retention value and error while reading a newly selected vault', async () => {
    const container = setupDom();
    let resolveNext!: (days: 7 | 30 | 90) => void;
    const readSpy = vi.spyOn(api, 'trashRetention')
      .mockRejectedValueOnce(new Error('old vault error'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));

    const root = createRoot(container);
    activeCleanup = () => {
      act(() => { root.unmount(); });
    };

    await act(async () => {
      root.render(createElement(TrashRetention, { vaultPath: '/vault-a' }));
      await flushMicrotasks();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('old vault error');

    await act(async () => {
      root.render(createElement(TrashRetention, { vaultPath: '/vault-b' }));
      await flushMicrotasks();
    });

    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const select = container.querySelector('[data-testid="trash-retention-days"]') as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('');

    await act(async () => {
      resolveNext(90);
      await flushMicrotasks();
    });

    expect(select.disabled).toBe(false);
    expect(select.value).toBe('90');
  });
});
