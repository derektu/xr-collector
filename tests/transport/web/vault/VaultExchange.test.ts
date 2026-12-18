// Broken, unmounting VaultExchange while following an import leaves changeHub listeners behind or updates unmounted state.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImportPreview, TransferStatus } from '../../../../src/shared/vault/vault-types.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { changeHub } from '../../../../src/transport/web/infra/use-changes.js';
import { ExchangeActions, followTransfer } from '../../../../src/transport/web/vault/VaultExchange.js';
import { flushMicrotasks } from '../../../support/wait.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
});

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
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(dom.HTMLElement.prototype, 'showModal', { value: vi.fn(), configurable: true });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('HTMLElement', dom.HTMLElement);
    vi.stubGlobal('Element', dom.Element);
    vi.stubGlobal('Node', dom.Node);
    vi.stubGlobal('Event', dom.Event);
    vi.stubGlobal('MouseEvent', dom.MouseEvent);

    const hub = trackHubListeners();
    vi.spyOn(api, 'exportSuggestion').mockResolvedValue({ folder: '/exports', path: '/exports/backup.zip' });
    vi.spyOn(api, 'previewImport').mockResolvedValue(previewFixture);
    vi.spyOn(api, 'applyImport').mockResolvedValue(runningStatus);
    const statusSignals: Array<AbortSignal | undefined> = [];
    vi.spyOn(api, 'vaultTransferStatus').mockImplementation((signal) => {
      statusSignals.push(signal);
      return Promise.resolve(runningStatus);
    });

    const container = dom.document.getElementById('root') as HTMLDivElement;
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
});
