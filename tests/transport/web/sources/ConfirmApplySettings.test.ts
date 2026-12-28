// Broken, ConfirmApplySettings counts subscriptions of other types or kinds, enables apply when there are no peer subscriptions, or loses errors on failed read or apply.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionEntry, SubscriptionList } from '../../../../src/shared/subscriptions/subscription-types.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { ConfirmApplySettings } from '../../../../src/transport/web/sources/ConfirmApplySettings.js';
import { setupWebDom, type WebDomHandle } from '../../../support/web-dom.js';
import { flushMicrotasks } from '../../../support/wait.js';

let dom: WebDomHandle | null = null;
afterEach(() => {
  dom?.unmount();
  dom = null;
});

function entry(id: string, type: string, kind: string, enabled: boolean): SubscriptionEntry {
  return {
    id,
    type,
    kind,
    kindLabel: type === 'youtube' ? 'YouTube 頻道' : 'RSS',
    title: id,
    url: `https://example.test/${id}`,
    enabled,
    addedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    settings: { intervalMinutes: 30, backfillDays: 7, backfillMaxItems: 10, documentStatus: 'published' },
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    status: enabled ? 'tracking' : 'paused',
    checkStatus: enabled ? { state: 'scheduled', nextCheckAt: '2026-10-15T07:00:00.000Z' } : { state: 'paused' },
    capturing: false,
    lastError: null,
    checkFailures: null,
    autoPausedAt: null,
    activeJob: null,
    documentCount: 0,
    lastCollectedAt: null,
  };
}

const listWithPeers = (subscriptions: SubscriptionEntry[]): SubscriptionList => ({
  subscriptions,
  pending: [],
  unsubscribed: { documentCount: 0, lastCollectedAt: null },
  types: [],
});

const targetSource = { id: 'yt-1', type: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道' };

describe('ConfirmApplySettings', () => {
  it('counts only peer subscriptions matching both type and kind, including paused count, and applies settings on confirm', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(listWithPeers([
      entry('yt-1', 'youtube', 'channel', true),
      entry('yt-2', 'youtube', 'channel', true),
      entry('yt-3', 'youtube', 'channel', false),
      entry('yt-other-kind', 'youtube', 'playlist', true),
      entry('rss-1', 'rss', 'feed', true),
    ]));
    const applySpy = vi.spyOn(api, 'applySubscriptionSettings').mockResolvedValue({ updated: 2, paused: 1 });
    const onApplied = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmApplySettings, { source: targetSource, onCancel: vi.fn(), onApplied }));

    const dialog = dom.container.querySelector('[data-testid="confirm-apply-settings"]') as HTMLDialogElement;
    const summaryText = dialog.querySelector('p')?.textContent ?? '';
    expect(summaryText.match(/\d+/gu)).toEqual(['2', '1']);
    const confirmBtn = dom.container.querySelector('[data-testid="confirm-apply"]') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
      await flushMicrotasks();
    });

    expect(applySpy).toHaveBeenCalledWith('youtube', 'yt-1');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect((onApplied.mock.calls[0]?.[0] as string).match(/\d+/gu)).toEqual(['2']);
  });

  it('keeps apply disabled when only self, different kinds, or different types exist, or when listing fails', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValueOnce(listWithPeers([
      entry('yt-1', 'youtube', 'channel', true),
      entry('yt-other-kind', 'youtube', 'playlist', true),
      entry('rss-1', 'rss', 'feed', true),
    ]));
    dom = setupWebDom();

    await dom.render(createElement(ConfirmApplySettings, { source: targetSource, onCancel: vi.fn(), onApplied: vi.fn() }));
    expect((dom.container.querySelector('[data-testid="confirm-apply"]') as HTMLButtonElement).disabled).toBe(true);

    dom.unmount();
    vi.spyOn(api, 'listSubscriptions').mockRejectedValueOnce(new ApiError('list failed', 'unavailable'));
    dom = setupWebDom();

    await dom.render(createElement(ConfirmApplySettings, { source: targetSource, onCancel: vi.fn(), onApplied: vi.fn() }));
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toBe('list failed');
    expect((dom.container.querySelector('[data-testid="confirm-apply"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables controls and ignores cancel while applying, shows error on failure, and succeeds on retry', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(listWithPeers([
      entry('yt-1', 'youtube', 'channel', true),
      entry('yt-2', 'youtube', 'channel', true),
    ]));
    let rejectFirst!: (error: Error) => void;
    const applySpy = vi.spyOn(api, 'applySubscriptionSettings')
      .mockImplementationOnce(() => new Promise<{ updated: number; paused: number }>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ updated: 1, paused: 0 });
    const onCancel = vi.fn();
    const onApplied = vi.fn();
    dom = setupWebDom();

    await dom.render(createElement(ConfirmApplySettings, { source: targetSource, onCancel, onApplied }));
    const dialog = dom.container.querySelector('[data-testid="confirm-apply-settings"]') as HTMLDialogElement;
    const cancelBtn = dialog.querySelector('.dialog-actions button:first-child') as HTMLButtonElement;
    const confirmBtn = dom.container.querySelector('[data-testid="confirm-apply"]') as HTMLButtonElement;

    await act(async () => {
      confirmBtn.click();
      await flushMicrotasks();
    });

    expect(confirmBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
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

    await act(async () => {
      confirmBtn.click();
      await flushMicrotasks();
    });

    expect(applySpy).toHaveBeenCalledTimes(2);
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
});
