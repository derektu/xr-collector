// Broken, VaultOnboarding leaks stale draft inputs or errors across back navigation, gets stuck when another caller already set up the vault, or fails to enter the app when an external vault setup event arrives.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuildInfo } from '../../../../src/shared/api/update-types.js';
import type { NotReadyVaultSetupStatus, PackageDescription, ReadyVaultSetupStatus } from '../../../../src/shared/vault/vault-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import type { ChangeListener } from '../../../../src/transport/web/api/read-until.js';
import { changeHub } from '../../../../src/transport/web/infra/use-changes.js';
import { VaultOnboarding } from '../../../../src/transport/web/vault/VaultOnboarding.js';
import { setInputValue, setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
  vi.useRealTimers();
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

const notReadyStatus: NotReadyVaultSetupStatus = {
  state: 'not_ready',
  newVault: { location: '/docs', name: 'XR Collector' },
  failure: null,
};

const readyStatus: ReadyVaultSetupStatus = {
  state: 'ready',
  vaultPath: '/docs/Agent Vault',
  newVault: { location: '/docs', name: 'XR Collector' },
};

const packageFixture: PackageDescription = {
  path: '/exports/old.zip',
  fileName: 'old.zip',
  exportedAt: '2026-10-15T06:00:00.000Z',
  documents: 5,
  subscriptions: 2,
  folderName: 'Imported Vault',
};

function stubCommonApis(): void {
  vi.spyOn(api, 'buildInfo').mockResolvedValue(devBuild);
  vi.spyOn(api, 'getVaultSetup').mockResolvedValue(notReadyStatus);
  vi.spyOn(api, 'checkNewVault').mockImplementation(async (location, name) => ({
    path: `${location}/${name}`,
    problem: null,
  }));
}

describe('VaultOnboarding', () => {
  it('resets edited inputs, package summary, and errors when navigating back to home from create or import steps', async () => {
    stubCommonApis();
    vi.spyOn(api, 'setupVault').mockRejectedValueOnce(new ApiError('建立失敗，磁碟空間不足。', 'io_error'));
    vi.spyOn(api, 'describePackage').mockResolvedValue(packageFixture);
    dom = setupWebDom();

    await dom.render(createElement(VaultOnboarding, { status: notReadyStatus, onStatus: vi.fn(), onReady: vi.fn() }));

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-create"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-create-form"]')).not.toBeNull();

    const nameInput = dom.container.querySelector('[data-testid="new-vault-name"]') as HTMLInputElement;
    const locationInput = dom.container.querySelector('[data-testid="new-vault-location-input"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, 'Custom Name', dom!.DomEvent);
      setInputValue(locationInput, '/custom', dom!.DomEvent);
      await flushMicrotasks();
    });
    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-create-confirm"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')?.textContent).toBe('建立失敗，磁碟空間不足。');

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-back"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-home"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')).toBeNull();

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-create"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect((dom.container.querySelector('[data-testid="new-vault-name"]') as HTMLInputElement).value).toBe('XR Collector');
    expect((dom.container.querySelector('[data-testid="new-vault-location-input"]') as HTMLInputElement).value).toBe('/docs');
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')).toBeNull();

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-back"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-from-export"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect((dom.container.querySelector('[data-testid="onboarding-import-confirm"]') as HTMLButtonElement).disabled).toBe(true);

    const pkgInput = dom.container.querySelector('[data-testid="onboarding-package-input"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(pkgInput, '/exports/old.zip', dom!.DomEvent);
      await flushMicrotasks();
    });
    await act(async () => {
      pkgInput.closest('form')!.dispatchEvent(new dom!.DomEvent('submit', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-package-summary"]')).not.toBeNull();
    expect((dom.container.querySelector('[data-testid="new-vault-name"]') as HTMLInputElement).value).toBe('Imported Vault');
    expect((dom.container.querySelector('[data-testid="onboarding-import-confirm"]') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-back"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-from-export"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-package-summary"]')).toBeNull();
    expect((dom.container.querySelector('[data-testid="new-vault-name"]') as HTMLInputElement).value).toBe('XR Collector');
    expect((dom.container.querySelector('[data-testid="onboarding-import-confirm"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('recovers from an open-vault error on home and passes ready result on retry', async () => {
    stubCommonApis();
    const setupSpy = vi.spyOn(api, 'setupVault')
      .mockRejectedValueOnce(new ApiError('此資料夾不是有效的知識庫。', 'vault_invalid'))
      .mockResolvedValueOnce({ vault: readyStatus, documentCount: 4 });
    const onReady = vi.fn();
    const missingStatus: NotReadyVaultSetupStatus = {
      ...notReadyStatus,
      failure: { path: '/old/vault', reason: '找不到知識庫資料夾。' },
    };
    dom = setupWebDom();

    await dom.render(createElement(VaultOnboarding, { status: missingStatus, onStatus: vi.fn(), onReady }));
    expect(dom.container.querySelector('[data-testid="onboarding-original-failure"]')?.getAttribute('data-path')).toBe('/old/vault');

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-open"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    const pathInput = dom.container.querySelector('[data-testid="onboarding-open-path"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(pathInput, '/not-a-vault', dom!.DomEvent);
      await flushMicrotasks();
    });
    await act(async () => {
      pathInput.closest('form')!.dispatchEvent(new dom!.DomEvent('submit', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')?.textContent).toBe('此資料夾不是有效的知識庫。');

    await act(async () => {
      setInputValue(pathInput, '/docs/Agent Vault', dom!.DomEvent);
      await flushMicrotasks();
    });
    await act(async () => {
      pathInput.closest('form')!.dispatchEvent(new dom!.DomEvent('submit', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });

    expect(setupSpy).toHaveBeenNthCalledWith(2, { action: 'open', path: '/docs/Agent Vault' });
    expect(onReady).toHaveBeenCalledWith({ vault: readyStatus, documentCount: 4 });
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')).toBeNull();
  });

  it('transitions through onStatus without error when submit encounters vault_already_set', async () => {
    stubCommonApis();
    vi.spyOn(api, 'setupVault').mockRejectedValueOnce(new ApiError('知識庫已設定完成。', 'vault_already_set'));
    vi.spyOn(api, 'getVaultSetup').mockResolvedValueOnce(notReadyStatus).mockResolvedValueOnce(readyStatus);
    const onStatus = vi.fn();
    const onReady = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(VaultOnboarding, { status: notReadyStatus, onStatus, onReady }));

    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-create"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    await act(async () => {
      (dom!.container.querySelector('[data-testid="onboarding-create-confirm"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(onStatus).toHaveBeenCalledWith(readyStatus);
    expect(onReady).not.toHaveBeenCalled();
    expect(dom.container.querySelector('[data-testid="onboarding-error"]')).toBeNull();
  });

  it('re-reads vault setup and calls onStatus when a vault change event arrives while idle on onboarding', async () => {
    vi.useFakeTimers();
    stubCommonApis();
    let listener: ChangeListener | null = null;
    vi.spyOn(changeHub, 'listen').mockImplementation((next) => {
      listener = next;
      return () => { listener = null; };
    });
    const setupReadSpy = vi.spyOn(api, 'getVaultSetup')
      .mockResolvedValueOnce(notReadyStatus)
      .mockResolvedValueOnce(readyStatus);
    const onStatus = vi.fn();
    dom = setupWebDom();

    await act(async () => {
      await dom!.render(createElement(VaultOnboarding, { status: notReadyStatus, onStatus, onReady: vi.fn() }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listener).not.toBeNull();
    expect(onStatus).not.toHaveBeenCalled();

    await act(async () => {
      listener!({ kind: 'changes', changes: [{ kind: 'vault', scope: 'contents' }] });
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(setupReadSpy).toHaveBeenCalledTimes(2);
    expect(onStatus).toHaveBeenCalledWith(readyStatus);
  });
});
