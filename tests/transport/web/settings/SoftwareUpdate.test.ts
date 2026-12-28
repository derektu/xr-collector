// Broken, SoftwareUpdate forwards the wrong version to download or apply, leaves buttons enabled while an action is in flight, hides action errors or incomplete-install warnings, or offers installer actions when installerAvailable is false.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceUpdateStatus } from '../../../../src/shared/api/update-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { SoftwareUpdate } from '../../../../src/transport/web/settings/SoftwareUpdate.js';
import { setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
});

const base = {
  currentVersion: '0.1.0',
  target: 'darwin-arm64',
  installerAvailable: true,
  lastCheckAttemptAt: '2026-10-15T06:00:00.000Z',
  checkedAt: '2026-10-15T06:00:00.000Z',
  lastAttempt: null,
};

const offer = (version: string) => ({ version });

describe('SoftwareUpdate', () => {
  it('disables controls while downloadUpdate is pending and forwards the returned status', async () => {
    let resolveDownload!: (next: DeviceUpdateStatus) => void;
    const downloadSpy = vi.spyOn(api, 'downloadUpdate').mockImplementation(() => new Promise((resolve) => {
      resolveDownload = resolve;
    }));
    const onStatus = vi.fn();
    dom = setupWebDom();

    const available: DeviceUpdateStatus = {
      ...base,
      phase: 'available',
      offer: offer('0.1.1'),
      message: '0.1.1 available',
    };
    await dom.render(createElement(SoftwareUpdate, { status: available, onStatus }));

    const downloadBtn = dom.container.querySelector('[data-testid="update-download"]') as HTMLButtonElement;
    await act(async () => {
      downloadBtn.click();
      await flushMicrotasks();
    });
    expect(downloadSpy).toHaveBeenCalledWith('0.1.1');
    expect(downloadBtn.disabled).toBe(true);

    const downloading: DeviceUpdateStatus = {
      ...base,
      phase: 'downloading',
      offer: offer('0.1.1'),
      progress: { percent: 45, transferred: 450, total: 1000 },
      message: 'downloading 0.1.1',
    };
    await act(async () => {
      resolveDownload(downloading);
      await flushMicrotasks();
    });

    expect(onStatus).toHaveBeenCalledWith(downloading);
  });

  it('renders download progress values and forwards cancelUpdate to onStatus', async () => {
    const cancelled: DeviceUpdateStatus = {
      ...base,
      phase: 'available',
      offer: offer('0.1.1'),
      message: '0.1.1 available',
    };
    const cancelSpy = vi.spyOn(api, 'cancelUpdate').mockResolvedValue(cancelled);
    const onStatus = vi.fn();
    dom = setupWebDom();

    const downloading: DeviceUpdateStatus = {
      ...base,
      phase: 'downloading',
      offer: offer('0.1.1'),
      progress: { percent: 62, transferred: 620, total: 1000 },
      message: 'downloading 0.1.1',
    };
    await dom.render(createElement(SoftwareUpdate, { status: downloading, onStatus }));

    const progress = dom.container.querySelector('progress');
    expect(progress?.getAttribute('value')).toBe('620');
    expect(progress?.getAttribute('max')).toBe('1000');

    await act(async () => {
      (dom!.container.querySelector('[data-testid="update-cancel"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith(cancelled);
  });

  it('forwards the ready version to applyUpdate and the newer offer version to downloadUpdate', async () => {
    const installing: DeviceUpdateStatus = {
      ...base,
      phase: 'installing',
      ready: offer('0.1.1'),
      message: 'installing 0.1.1',
    };
    const applySpy = vi.spyOn(api, 'applyUpdate').mockResolvedValue(installing);
    const downloadSpy = vi.spyOn(api, 'downloadUpdate').mockResolvedValue({
      ...base,
      phase: 'downloading',
      offer: offer('0.1.2'),
      progress: { percent: 0, transferred: 0, total: 0 },
      message: 'downloading 0.1.2',
    });
    const onStatus = vi.fn();
    dom = setupWebDom();

    const readyWithNewer: DeviceUpdateStatus = {
      ...base,
      phase: 'ready',
      ready: offer('0.1.1'),
      offer: offer('0.1.2'),
      checkError: null,
      message: '0.1.1 ready',
    };
    await dom.render(createElement(SoftwareUpdate, { status: readyWithNewer, onStatus }));

    await act(async () => {
      (dom!.container.querySelector('[data-testid="update-download"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(downloadSpy).toHaveBeenCalledWith('0.1.2');

    await act(async () => {
      (dom!.container.querySelector('[data-testid="update-apply"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(applySpy).toHaveBeenCalledWith('0.1.1');
    expect(onStatus).toHaveBeenLastCalledWith(installing);
  });

  it('surfaces incomplete lastAttempt warnings and action errors, and clears the action error on retry', async () => {
    const checkSpy = vi.spyOn(api, 'checkForUpdate')
      .mockRejectedValueOnce(new ApiError('update service unavailable', 'unavailable'))
      .mockResolvedValueOnce({
        ...base,
        phase: 'up_to_date',
        message: 'up to date',
      });
    const onStatus = vi.fn();
    dom = setupWebDom();

    const failedStatus: DeviceUpdateStatus = {
      ...base,
      phase: 'error',
      offer: offer('0.1.1'),
      error: { code: 'update_download_failed', detail: 'sha512 mismatch' },
      message: 'download failed',
      lastAttempt: {
        version: '0.1.1',
        outcome: 'incomplete',
        detail: null,
        message: '0.1.1 install incomplete',
      },
    };
    await dom.render(createElement(SoftwareUpdate, { status: failedStatus, onStatus }));

    expect(dom.container.querySelector('[data-testid="update-attempt-problem"]')?.textContent).toBe('0.1.1 install incomplete');
    const recheckBtn = dom.container.querySelector('[data-testid="update-check"]') as HTMLButtonElement;

    await act(async () => {
      recheckBtn.click();
      await flushMicrotasks();
    });

    const alerts = Array.from(dom.container.querySelectorAll('[role="alert"]')).map((node) => node.textContent);
    expect(alerts).toContain('update service unavailable');
    expect(recheckBtn.disabled).toBe(false);

    await act(async () => {
      recheckBtn.click();
      await flushMicrotasks();
    });

    expect(checkSpy).toHaveBeenCalledTimes(2);
    expect(Array.from(dom.container.querySelectorAll('[role="alert"]')).map((node) => node.textContent)).not.toContain('update service unavailable');
    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ phase: 'up_to_date' }));
  });

  it('hides download and apply buttons when installerAvailable is false', async () => {
    dom = setupWebDom();
    const devAvailable: DeviceUpdateStatus = {
      ...base,
      installerAvailable: false,
      phase: 'available',
      offer: offer('0.1.1'),
      message: '0.1.1 available',
    };
    await dom.render(createElement(SoftwareUpdate, { status: devAvailable, onStatus: vi.fn() }));

    expect(dom.container.querySelector('[data-testid="update-download"]')).toBeNull();
    expect(dom.container.querySelector('[data-testid="update-apply"]')).toBeNull();
  });
});
