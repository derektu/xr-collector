// Broken, ConfirmRemove forwards the wrong document choice, allows dismissal while removal is in flight, or hides removal failures.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionEntry } from '../../../../src/shared/subscriptions/subscription-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { ConfirmRemove } from '../../../../src/transport/web/sources/ConfirmRemove.js';
import { removedMessage } from '../../../../src/transport/web/sources/subscription-presentation.js';
import { setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
});

type RemoveSource = Pick<SubscriptionEntry, 'type' | 'id' | 'title' | 'documentCount' | 'checkStatus' | 'capturing'>;

const sourceWithDocs: RemoveSource = {
  type: 'youtube',
  id: 'UC-1',
  title: 'Channel One',
  documentCount: 3,
  checkStatus: { state: 'scheduled', nextCheckAt: '2026-10-15T07:00:00.000Z' },
  capturing: false,
};

const emptySource: RemoveSource = {
  ...sourceWithDocs,
  documentCount: 0,
};

describe('ConfirmRemove', () => {
  it('switches from keep to delete when the delete radio is selected and forwards delete to removeSubscription', async () => {
    const removeSpy = vi.spyOn(api, 'removeSubscription').mockResolvedValue({
      documentsKept: 0,
      documentsDeleted: 2,
      documentsFailed: 1,
    });
    const onRemoved = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmRemove, { source: sourceWithDocs, onCancel: vi.fn(), onRemoved }));

    const keepRadio = dom.container.querySelector('[data-testid="remove-keep"]') as HTMLInputElement;
    const deleteRadio = dom.container.querySelector('[data-testid="remove-delete"]') as HTMLInputElement;
    expect(keepRadio.checked).toBe(true);
    expect(deleteRadio.checked).toBe(false);

    await act(async () => {
      deleteRadio.click();
      await flushMicrotasks();
    });
    expect(deleteRadio.checked).toBe(true);

    await act(async () => {
      (dom!.container.querySelector('[data-testid="confirm-remove-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(removeSpy).toHaveBeenCalledWith('youtube', 'UC-1', 'delete');
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(onRemoved).toHaveBeenCalledWith(removedMessage('Channel One', {
      documentsDeleted: 2,
      documentsFailed: 1,
    }));
  });

  it('omits document choices when there are no documents and no active collection, and forwards keep on confirm', async () => {
    const removeSpy = vi.spyOn(api, 'removeSubscription').mockResolvedValue({
      documentsKept: 0,
      documentsDeleted: 0,
      documentsFailed: 0,
    });
    const onRemoved = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmRemove, { source: emptySource, onCancel: vi.fn(), onRemoved }));

    expect(dom.container.querySelector('[data-testid="remove-keep"]')).toBeNull();
    expect(dom.container.querySelector('[data-testid="remove-delete"]')).toBeNull();

    await act(async () => {
      (dom!.container.querySelector('[data-testid="confirm-remove-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
    });

    expect(removeSpy).toHaveBeenCalledWith('youtube', 'UC-1', 'keep');
    expect(onRemoved).toHaveBeenCalledWith(removedMessage('Channel One', null));
  });

  it('locks controls and ignores cancel while removing, shows error on failure, and allows retry', async () => {
    let rejectFirst!: (error: Error) => void;
    const removeSpy = vi.spyOn(api, 'removeSubscription')
      .mockImplementationOnce(() => new Promise<{ documentsKept: number; documentsDeleted: number; documentsFailed: number }>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ documentsKept: 3, documentsDeleted: 0, documentsFailed: 0 });
    const onCancel = vi.fn();
    const onRemoved = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmRemove, { source: sourceWithDocs, onCancel, onRemoved }));
    const dialog = dom.container.querySelector('[data-testid="confirm-remove"]') as HTMLDialogElement;
    const cancelBtn = dialog.querySelector('.dialog-actions button:first-child') as HTMLButtonElement;
    const confirmBtn = dom.container.querySelector('[data-testid="confirm-remove-button"]') as HTMLButtonElement;

    await act(async () => {
      confirmBtn.click();
      await flushMicrotasks();
    });

    expect(confirmBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(dialog.querySelector('fieldset')?.hasAttribute('disabled')).toBe(true);

    act(() => {
      dialog.dispatchEvent(new dom!.DomEvent('cancel', { cancelable: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      rejectFirst(new ApiError('vault busy', 'vault_busy'));
      await flushMicrotasks();
    });

    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('vault busy');
    expect(confirmBtn.disabled).toBe(false);
    expect(cancelBtn.disabled).toBe(false);
    expect(onRemoved).not.toHaveBeenCalled();

    await act(async () => {
      confirmBtn.click();
      await flushMicrotasks();
    });

    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('calls onCancel when cancelled while idle', async () => {
    const onCancel = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmRemove, { source: emptySource, onCancel, onRemoved: vi.fn() }));
    const dialog = dom.container.querySelector('[data-testid="confirm-remove"]') as HTMLDialogElement;

    act(() => {
      dialog.dispatchEvent(new dom!.DomEvent('cancel', { cancelable: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
