// Broken, BuildInfoCard omits the build version or kind, hides the retry button when the device API fails, or fails to recover after a retry succeeds.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuildInfo, DeviceUpdateStatus } from '../../../../src/shared/api/update-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { BuildInfoCard } from '../../../../src/transport/web/settings/BuildInfoCard.js';
import { setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
});

const devBuild: BuildInfo = {
  schemaVersion: 1,
  version: '0.2.0',
  kind: 'development',
  commit: 'abcdef1234567890',
  builtAt: '2026-10-15T06:00:00.000Z',
  buildId: 'dev-1',
  target: 'darwin-arm64',
  sourceDirty: null,
};

const packagedBuild: BuildInfo = {
  ...devBuild,
  version: '1.4.0',
  kind: 'packaged',
  buildId: 'pkg-1',
  sourceDirty: false,
};

const idleUpdate: DeviceUpdateStatus = {
  phase: 'idle',
  currentVersion: '1.4.0',
  target: 'darwin-arm64',
  installerAvailable: true,
  message: 'idle',
  lastCheckAttemptAt: null,
  checkedAt: null,
  lastAttempt: null,
};

describe('BuildInfoCard', () => {
  it('renders version, kind, heading, and SoftwareUpdate in full mode while omitting heading and updates in compact mode', async () => {
    vi.spyOn(api, 'buildInfo').mockResolvedValue(packagedBuild);
    dom = setupWebDom();

    await dom.render(createElement(BuildInfoCard, { update: idleUpdate, onUpdate: vi.fn() }));
    expect(dom.container.querySelector('h2')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="build-info-version"]')?.textContent).toBe('1.4.0');
    expect(dom.container.querySelector('[data-testid="build-info-kind"]')?.getAttribute('data-kind')).toBe('packaged');
    expect(dom.container.querySelector('[data-testid="software-update"]')).not.toBeNull();

    await dom.render(createElement(BuildInfoCard, { compact: true, update: idleUpdate, onUpdate: vi.fn() }));
    expect(dom.container.querySelector('h2')).toBeNull();
    expect(dom.container.querySelector('[data-testid="software-update"]')).toBeNull();
    expect(dom.container.querySelector('[data-testid="build-info-version"]')?.textContent).toBe('1.4.0');
    expect(dom.container.querySelector('[data-testid="build-info-kind"]')?.getAttribute('data-kind')).toBe('packaged');
  });

  it('shows an error alert with retry when loading build info fails and displays version and kind after retry succeeds', async () => {
    const buildInfoSpy = vi.spyOn(api, 'buildInfo')
      .mockRejectedValueOnce(new ApiError('build info unavailable', 'unavailable'))
      .mockResolvedValueOnce(devBuild);
    dom = setupWebDom();

    await dom.render(createElement(BuildInfoCard));

    const alert = dom.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="build-info-kind"]')).toBeNull();
    const retryButton = alert?.querySelector('button') as HTMLButtonElement | null;
    expect(retryButton).not.toBeNull();

    await act(async () => {
      retryButton?.click();
      await flushMicrotasks();
    });

    expect(buildInfoSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();
    expect(dom.container.querySelector('[data-testid="build-info-version"]')?.textContent).toBe('0.2.0');
    expect(dom.container.querySelector('[data-testid="build-info-kind"]')?.getAttribute('data-kind')).toBe('development');
  });
});
