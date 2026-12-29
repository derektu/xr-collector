// Broken, AgentConnection hides key-reset errors inside the modal, drops confirmation before retry, resets the key on cancel, or leaves export actions enabled when the listener is unavailable.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectionStatus } from '../../../../src/shared/api/device-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { AgentConnection } from '../../../../src/transport/web/settings/AgentConnection.js';
import { setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
  vi.restoreAllMocks();
});

const availableStatus: AgentConnectionStatus = {
  state: 'available',
  activeUrl: 'http://127.0.0.1:7232',
  activePort: 7232,
  configured: { mode: 'auto' },
  restartRequired: false,
  message: 'available',
};

const unavailableStatus: AgentConnectionStatus = {
  state: 'unavailable',
  configured: { mode: 'fixed', port: 7232 },
  restartRequired: false,
  message: 'port 7232 unavailable',
};

function actionButtons(container: ParentNode): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('.agent-actions button')) as HTMLButtonElement[];
}

describe('AgentConnection', () => {
  it('shows the key-reset failure inside the modal, keeps the confirmation open, and recovers on retry', async () => {
    vi.spyOn(api, 'getAgentConnectionStatus').mockResolvedValue(availableStatus);
    const resetSpy = vi.spyOn(api, 'resetAgentKey')
      .mockRejectedValueOnce(new ApiError('reset persistence failed', 'persistence_failed'))
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:7232', token: 'new-token' });
    dom = setupWebDom();

    await dom.render(createElement(AgentConnection));

    const settingsBtn = actionButtons(dom.container)[2]!;
    await act(async () => {
      settingsBtn.click();
      await flushMicrotasks();
    });
    const dialog = dom.container.querySelector('dialog.agent-dialog') as HTMLDialogElement;
    expect(dialog).not.toBeNull();

    await act(async () => {
      (dialog.querySelector('button.danger-button') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    const confirmBox = dialog.querySelector('[role="alertdialog"]');
    expect(confirmBox).not.toBeNull();

    await act(async () => {
      (confirmBox!.querySelector('button.danger-button') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    const alert = dialog.querySelector('[data-testid="agent-dialog-message"][role="alert"]');
    expect(alert?.textContent).toBe('reset persistence failed');
    expect(dialog.querySelector('[role="alertdialog"]')).not.toBeNull();

    await act(async () => {
      (dialog.querySelector('[role="alertdialog"] button.danger-button') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(resetSpy).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-dialog-message"][role="alert"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-dialog-message"][role="status"]')).not.toBeNull();
  });

  it('disables download, copy, and key reset when the Agent listener is unavailable', async () => {
    vi.spyOn(api, 'getAgentConnectionStatus').mockResolvedValue(unavailableStatus);
    dom = setupWebDom();

    await dom.render(createElement(AgentConnection));

    const [downloadBtn, copyBtn, settingsBtn] = actionButtons(dom.container);
    expect(dom.container.querySelector('[data-testid="agent-active-url"]')).toBeNull();
    expect(downloadBtn!.disabled).toBe(true);
    expect(copyBtn!.disabled).toBe(true);
    expect(dom.container.textContent).toContain(unavailableStatus.message);

    await act(async () => {
      settingsBtn!.click();
      await flushMicrotasks();
    });
    const dialog = dom.container.querySelector('dialog.agent-dialog') as HTMLDialogElement;
    expect((dialog.querySelector('button.danger-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the existing key without calling resetAgentKey when the confirmation dialog is cancelled', async () => {
    vi.spyOn(api, 'getAgentConnectionStatus').mockResolvedValue(availableStatus);
    const resetSpy = vi.spyOn(api, 'resetAgentKey');
    dom = setupWebDom();

    await dom.render(createElement(AgentConnection));

    const settingsBtn = actionButtons(dom.container)[2]!;
    await act(async () => {
      settingsBtn.click();
      await flushMicrotasks();
    });
    const dialog = dom.container.querySelector('dialog.agent-dialog') as HTMLDialogElement;

    await act(async () => {
      (dialog.querySelector('button.danger-button') as HTMLButtonElement).click();
      await flushMicrotasks();
    });
    const confirmBox = dialog.querySelector('[role="alertdialog"]');
    expect(confirmBox).not.toBeNull();

    const cancelBtn = Array.from(confirmBox!.querySelectorAll('button')).find((button) => !button.classList.contains('danger-button')) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
      await flushMicrotasks();
    });

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dialog.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-dialog-message"]')).toBeNull();
    expect(dialog.querySelector('button.danger-button')).not.toBeNull();
  });
});
