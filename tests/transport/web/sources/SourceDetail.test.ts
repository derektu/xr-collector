// Broken, SourceDetail renders the wrong icon for failed check groups, triggers a full page reload, or reports saved settings when a prior save failed.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionBase, SubscriptionDetail, SubscriptionSettings } from '../../../../src/shared/subscriptions/subscription-types.js';
import { sourceTypeInfo } from '../../../../src/domain/sources/source-types.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { Icon, type BuiltinIconName } from '../../../../src/transport/web/shell/icons.js';
import { SourceDetail } from '../../../../src/transport/web/sources/SourceDetail.js';
import { SourceDeclarationsProvider } from '../../../../src/transport/web/sources/source-declarations.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';
import { flushMicrotasks } from '../../../support/wait.js';
import { setupWebDom } from '../../../support/web-dom.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  vi.restoreAllMocks();
});

function iconMarkup(name: BuiltinIconName): string {
  const dom = parseHTML('<!doctype html><html><body><div id="icon"></div></body></html>');
  const host = dom.document.getElementById('icon') as HTMLDivElement;
  const root = createRoot(host);
  act(() => { root.render(createElement(Icon, { name, size: 16 })); });
  const inner = host.querySelector('svg')?.innerHTML ?? '';
  act(() => { root.unmount(); });
  return inner;
}

const ALL_SOURCE_TYPES = PRODUCT_DECLARATIONS.list.map(sourceTypeInfo);

const detailFixture: SubscriptionDetail = {
  subscription: {
    id: 'UC/1',
    type: 'youtube',
    kind: 'channel',
    kindLabel: 'YouTube 頻道',
    title: 'Channel One',
    url: 'https://www.youtube.com/channel/UC1/videos',
    enabled: true,
    addedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    settings: { intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    status: 'tracking',
    checkStatus: { state: 'scheduled', nextCheckAt: '2026-10-15T07:00:00.000Z' },
    capturing: false,
    lastError: null,
    checkFailures: null,
    autoPausedAt: null,
    activeJob: null,
    documentCount: 0,
    lastCollectedAt: null,
  },
  collection: [{
    kind: 'check-group',
    at: '2026-10-15T06:00:00.000Z',
    firstAt: '2026-10-15T05:00:00.000Z',
    groupId: 'group-net',
    trigger: 'scheduled',
    result: 'network_error',
    count: 3,
    errorCode: 'network_error',
    message: 'network failed',
  }],
};

const rssFixture: SubscriptionDetail = {
  subscription: {
    id: 'rss-1',
    type: 'rss',
    kind: 'feed',
    kindLabel: 'RSS',
    title: 'Feed One',
    url: 'https://example.test/feed.xml',
    enabled: true,
    addedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    settings: { intervalMinutes: 60, backfillDays: 7, backfillMaxItems: 30, documentStatus: 'published' },
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    status: 'tracking',
    checkStatus: { state: 'scheduled', nextCheckAt: '2026-10-15T07:00:00.000Z' },
    capturing: false,
    lastError: null,
    checkFailures: null,
    autoPausedAt: null,
    activeJob: null,
    documentCount: 0,
    lastCollectedAt: null,
  },
  collection: [],
};

function mergeSettings(base: SubscriptionSettings, patch: Partial<SubscriptionSettings>): SubscriptionSettings {
  const next: SubscriptionSettings = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function updatedSubscription(base: SubscriptionDetail['subscription'], settings: SubscriptionSettings): SubscriptionBase {
  return {
    id: base.id,
    title: base.title,
    url: base.url,
    enabled: base.enabled,
    addedAt: base.addedAt,
    updatedAt: base.updatedAt,
    settings,
    nextCheckAt: base.nextCheckAt,
    lastDispatchedAt: base.lastDispatchedAt,
    lastCheckedAt: base.lastCheckedAt,
    checkFailures: base.checkFailures,
    autoPausedAt: base.autoPausedAt,
  };
}

function setControlValue(element: HTMLInputElement | HTMLSelectElement, value: string, DomEvent: typeof Event): void {
  if (element.tagName === 'SELECT') {
    for (const option of Array.from(element.querySelectorAll('option'))) {
      if (option.getAttribute('value') === value) option.setAttribute('selected', '');
      else option.removeAttribute('selected');
    }
    element.dispatchEvent(new DomEvent('change', { bubbles: true }));
    return;
  }
  Object.assign(element, { attachEvent: () => undefined, detachEvent: () => undefined });
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
  element.dispatchEvent(new DomEvent('focusin', { bubbles: true }));
  element.dispatchEvent(new DomEvent('input', { bubbles: true }));
  element.dispatchEvent(new DomEvent('keyup', { bubbles: true }));
}

function commitNumberInput(element: HTMLInputElement, DomEvent: typeof Event): void {
  element.dispatchEvent(new DomEvent('focusout', { bubbles: true }));
}

async function mountSourceDetail(
  onOpenActivityGroup: (groupId: string, returnPath: string) => void,
  options: { type?: string; id?: string; withSourceTypes?: boolean; onNotice?: (message: string, tone?: 'ok' | 'error') => void } = {},
): Promise<{ container: HTMLDivElement; DomEvent: typeof Event; unmount: () => void }> {
  const dom = setupWebDom();
  vi.stubGlobal('location', { pathname: '/unrelated-path' });
  await dom.render(createElement(SourceDeclarationsProvider, {
    value: PRODUCT_DECLARATIONS,
    children: createElement(SourceDetail, {
      type: options.type ?? 'youtube',
      id: options.id ?? 'UC/1',
      sourceTypes: options.withSourceTypes ? ALL_SOURCE_TYPES : [],
      schedule: null,
      onBack: vi.fn(),
      onOpenDocument: vi.fn(),
      onOpenActivityGroup,
      onNotice: options.onNotice ?? vi.fn(),
      onRemoved: vi.fn(),
    }),
  }));
  const unmount = () => {
    dom.unmount();
    if (activeCleanup === unmount) activeCleanup = null;
  };
  activeCleanup = unmount;
  return { container: dom.container, DomEvent: dom.DomEvent, unmount };
}

describe('SourceDetail', () => {
  it('renders the failed icon for network_error check-group rows instead of the fallback file icon', async () => {
    vi.spyOn(api, 'subscriptionDetail').mockResolvedValue(detailFixture);
    const { container } = await mountSourceDetail(vi.fn());

    const rowSvg = container.querySelector('[data-testid="collection-check-group"] svg')?.innerHTML;
    expect(rowSvg).toBe(iconMarkup('failed'));
    expect(rowSvg).not.toBe(iconMarkup('file'));
  });

  it('builds the check-group detail link from sourcePath and navigates via onOpenActivityGroup on plain left click', async () => {
    vi.spyOn(api, 'subscriptionDetail').mockResolvedValue(detailFixture);
    const onOpenActivityGroup = vi.fn();
    const { container, DomEvent } = await mountSourceDetail(onOpenActivityGroup);

    const link = container.querySelector('[data-testid="collection-check-group"] a.inline-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/activity?group=group-net&return=%2Fsources%2Fyoutube%2FUC%252F1');

    const ctrlClick = Object.assign(new DomEvent('click', { bubbles: true, cancelable: true }), { button: 0, ctrlKey: true });
    act(() => { link.dispatchEvent(ctrlClick); });
    expect(ctrlClick.defaultPrevented).toBe(false);
    expect(onOpenActivityGroup).not.toHaveBeenCalled();

    const plainClick = Object.assign(new DomEvent('click', { bubbles: true, cancelable: true }), { button: 0 });
    act(() => { link.dispatchEvent(plainClick); });
    expect(plainClick.defaultPrevented).toBe(true);
    expect(onOpenActivityGroup).toHaveBeenCalledWith('group-net', '/sources/youtube/UC%2F1');
  });

  it('keeps apply-all disabled after a failed save and resends the unconfirmed field with the next edit (#502)', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    const updateSpy = vi.spyOn(api, 'updateSubscriptionSettings')
      .mockImplementationOnce(async (_type, _id, patch) => {
        sentPatches.push(patch);
        throw new Error('network error');
      })
      .mockImplementationOnce(async (_type, _id, patch) => {
        sentPatches.push(patch);
        serverSettings = mergeSettings(serverSettings, patch);
        return updatedSubscription(rssFixture.subscription, { ...serverSettings });
      });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const backfillDays = container.querySelector('[data-testid="detail-settings-backfillDays"]') as HTMLInputElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    expect(applyAll.disabled).toBe(false);

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();
    expect(container.querySelector('.add-problem')?.textContent).toBe('network error');
    expect(applyAll.disabled).toBe(true);

    await act(async () => {
      setControlValue(backfillDays, '2', DomEvent);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();
    expect(applyAll.disabled).toBe(true);

    await act(async () => {
      commitNumberInput(backfillDays, DomEvent);
      await flushMicrotasks();
    });

    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { intervalMinutes: 30, backfillDays: 2 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(container.querySelector('.add-problem')).toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('does not show saved or allow apply-all when the server confirms only part of the draft', async () => {
    vi.spyOn(api, 'subscriptionDetail').mockResolvedValue(rssFixture);
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings')
      .mockImplementationOnce(async (_type, _id, patch) => {
        sentPatches.push(patch);
        throw new Error('first failed');
      })
      .mockImplementationOnce(async (_type, _id, patch) => {
        sentPatches.push(patch);
        return updatedSubscription(rssFixture.subscription, { ...rssFixture.subscription.settings, backfillDays: 2 });
      });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const backfillDays = container.querySelector('[data-testid="detail-settings-backfillDays"]') as HTMLInputElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      await flushMicrotasks();
    });
    await act(async () => {
      setControlValue(backfillDays, '2', DomEvent);
      commitNumberInput(backfillDays, DomEvent);
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { intervalMinutes: 30, backfillDays: 2 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();
    expect(applyAll.disabled).toBe(true);
  });

  it('keeps apply-all disabled while saves are in flight and sends incremental patches when prior save succeeds', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    const pending: Array<() => void> = [];
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation((_type, _id, patch) => {
      sentPatches.push(patch);
      return new Promise((resolve) => {
        pending.push(() => {
          serverSettings = mergeSettings(serverSettings, patch);
          resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
        });
      });
    });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const draftChoice = container.querySelector('[data-testid="detail-settings-documentStatus"] button[data-value="draft"]') as HTMLButtonElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      draftChoice.dispatchEvent(new DomEvent('click', { bubbles: true }));
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    expect(applyAll.disabled).toBe(true);
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);
    expect(applyAll.disabled).toBe(true);
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('clears the error and re-enables apply-all without a network request when a failed edit is reverted', async () => {
    vi.spyOn(api, 'subscriptionDetail').mockResolvedValue(rssFixture);
    const updateSpy = vi.spyOn(api, 'updateSubscriptionSettings').mockRejectedValueOnce(new Error('save failed'));

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      await flushMicrotasks();
    });
    expect(applyAll.disabled).toBe(true);
    expect(container.querySelector('.add-problem')?.textContent).toBe('save failed');

    await act(async () => {
      setControlValue(interval, '60', DomEvent);
      await flushMicrotasks();
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.add-problem')).toBeNull();
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('does not show saved or allow apply-all when an earlier save finishes while a number edit is still uncommitted', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    let resolveFirst!: () => void;
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings')
      .mockImplementationOnce((_type, _id, patch) => {
        sentPatches.push(patch);
        return new Promise((resolve) => {
          resolveFirst = () => {
            serverSettings = mergeSettings(serverSettings, patch);
            resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
          };
        });
      })
      .mockImplementationOnce(async (_type, _id, patch) => {
        sentPatches.push(patch);
        serverSettings = mergeSettings(serverSettings, patch);
        return updatedSubscription(rssFixture.subscription, { ...serverSettings });
      });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const backfillDays = container.querySelector('[data-testid="detail-settings-backfillDays"]') as HTMLInputElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      setControlValue(backfillDays, '2', DomEvent);
      await flushMicrotasks();
    });

    await act(async () => {
      resolveFirst();
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).toBeNull();
    expect(applyAll.disabled).toBe(true);

    await act(async () => {
      commitNumberInput(backfillDays, DomEvent);
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { backfillDays: 2 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('does not overwrite an untouched field changed elsewhere on the server after saving another field', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings, backfillMaxItems: 99 };
    vi.spyOn(api, 'subscriptionDetail').mockResolvedValue(rssFixture);
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation(async (_type, _id, patch) => {
      sentPatches.push(patch);
      serverSettings = mergeSettings(serverSettings, patch);
      return updatedSubscription(rssFixture.subscription, { ...serverSettings });
    });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const draftChoice = container.querySelector('[data-testid="detail-settings-documentStatus"] button[data-value="draft"]') as HTMLButtonElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);

    await act(async () => {
      draftChoice.dispatchEvent(new DomEvent('click', { bubbles: true }));
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);
    expect(serverSettings.backfillMaxItems).toBe(99);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('keeps apply-all disabled and sends the revert when a field is changed back while the first save is in flight', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    const pending: Array<() => void> = [];
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation((_type, _id, patch) => {
      sentPatches.push(patch);
      return new Promise((resolve) => {
        pending.push(() => {
          serverSettings = mergeSettings(serverSettings, patch);
          resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
        });
      });
    });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      setControlValue(interval, '60', DomEvent);
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    expect(applyAll.disabled).toBe(true);

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { intervalMinutes: 60 }]);
    expect(applyAll.disabled).toBe(true);

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(serverSettings.intervalMinutes).toBe(60);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('still shows saved when a duplicate commit follows a successful save (Enter then blur)', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    let resolveFirst!: () => void;
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation((_type, _id, patch) => {
      sentPatches.push(patch);
      return new Promise((resolve) => {
        resolveFirst = () => {
          serverSettings = mergeSettings(serverSettings, patch);
          resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
        };
      });
    });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const backfillDays = container.querySelector('[data-testid="detail-settings-backfillDays"]') as HTMLInputElement;
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(backfillDays, '2', DomEvent);
      backfillDays.dispatchEvent(Object.assign(new DomEvent('keydown', { bubbles: true }), { key: 'Enter' }));
      commitNumberInput(backfillDays, DomEvent);
      await flushMicrotasks();
    });

    await act(async () => {
      resolveFirst();
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ backfillDays: 2 }]);
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    expect(applyAll.disabled).toBe(false);
  });

  it('keeps saving and preserves confirmed state when a background reload fails mid-save and later recovers', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    let detailReadCount = 0;
    let failSecondRead!: (error: Error) => void;
    vi.spyOn(api, 'subscriptionDetail').mockImplementation(() => {
      detailReadCount += 1;
      if (detailReadCount === 2) {
        return new Promise((_resolve, reject) => {
          failSecondRead = reject;
        });
      }
      return Promise.resolve({
        ...rssFixture,
        subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
      });
    });
    const pending: Array<() => void> = [];
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation((_type, _id, patch) => {
      sentPatches.push(patch);
      return new Promise((resolve) => {
        pending.push(() => {
          serverSettings = mergeSettings(serverSettings, patch);
          resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
        });
      });
    });

    const { container, DomEvent } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const draftChoice = container.querySelector('[data-testid="detail-settings-documentStatus"] button[data-value="draft"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      draftChoice.dispatchEvent(new DomEvent('click', { bubbles: true }));
      await flushMicrotasks();
    });

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });
    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);

    await act(async () => {
      failSecondRead(new Error('transient read error'));
      await flushMicrotasks();
    });
    expect(container.querySelector('.load-error')?.textContent).toBe('transient read error');

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(serverSettings.documentStatus).toBe('draft');
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
    const applyAll = container.querySelector('[data-testid="apply-settings"]') as HTMLButtonElement;
    expect(applyAll.disabled).toBe(false);

    const publishedChoice = container.querySelector('[data-testid="detail-settings-documentStatus"] button[data-value="published"]') as HTMLButtonElement;
    await act(async () => {
      publishedChoice.dispatchEvent(new DomEvent('click', { bubbles: true }));
      await flushMicrotasks();
    });
    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }, { documentStatus: 'published' }]);
    expect(serverSettings.documentStatus).toBe('published');
    expect(container.querySelector('[data-testid="settings-saved"]')).not.toBeNull();
  });

  it('delivers queued settings edits after unmount without reloading or calling onNotice', async () => {
    let serverSettings: SubscriptionSettings = { ...rssFixture.subscription.settings };
    const detailSpy = vi.spyOn(api, 'subscriptionDetail').mockImplementation(async () => ({
      ...rssFixture,
      subscription: { ...rssFixture.subscription, settings: { ...serverSettings } },
    }));
    const pending: Array<() => void> = [];
    const sentPatches: Array<Partial<SubscriptionSettings>> = [];
    vi.spyOn(api, 'updateSubscriptionSettings').mockImplementation((_type, _id, patch) => {
      sentPatches.push(patch);
      return new Promise((resolve) => {
        pending.push(() => {
          serverSettings = mergeSettings(serverSettings, patch);
          resolve(updatedSubscription(rssFixture.subscription, { ...serverSettings }));
        });
      });
    });
    const onNotice = vi.fn();

    const { container, DomEvent, unmount } = await mountSourceDetail(vi.fn(), { type: 'rss', id: 'rss-1', withSourceTypes: true, onNotice });
    const interval = container.querySelector('[data-testid="detail-settings-intervalMinutes"]') as HTMLSelectElement;
    const draftChoice = container.querySelector('[data-testid="detail-settings-documentStatus"] button[data-value="draft"]') as HTMLButtonElement;

    await act(async () => {
      setControlValue(interval, '30', DomEvent);
      draftChoice.dispatchEvent(new DomEvent('click', { bubbles: true }));
      await flushMicrotasks();
    });
    expect(sentPatches).toEqual([{ intervalMinutes: 30 }]);
    const readsBeforeUnmount = detailSpy.mock.calls.length;

    unmount();

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });
    expect(sentPatches).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);

    await act(async () => {
      pending.shift()!();
      await flushMicrotasks();
    });

    expect(serverSettings).toMatchObject({ intervalMinutes: 30, documentStatus: 'draft' });
    expect(detailSpy).toHaveBeenCalledTimes(readsBeforeUnmount);
    expect(onNotice).not.toHaveBeenCalled();
  });
});
