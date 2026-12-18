// Broken, SourceDetail renders the wrong icon for failed check groups or triggers a full page reload on detail navigation.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionDetail } from '../../../../src/shared/subscriptions/subscription-types.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { Icon, type BuiltinIconName } from '../../../../src/transport/web/shell/icons.js';
import { SourceDetail } from '../../../../src/transport/web/sources/SourceDetail.js';
import { SourceDeclarationsProvider } from '../../../../src/transport/web/sources/source-declarations.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';
import { flushMicrotasks } from '../../../support/wait.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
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

async function mountSourceDetail(onOpenActivityGroup: (groupId: string, returnPath: string) => void): Promise<{ container: HTMLDivElement; DomEvent: typeof Event }> {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('Element', dom.Element);
  vi.stubGlobal('Node', dom.Node);
  vi.stubGlobal('Event', dom.Event);
  vi.stubGlobal('location', { pathname: '/unrelated-path' });

  const container = dom.document.getElementById('root') as HTMLDivElement;
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(SourceDeclarationsProvider, {
      value: PRODUCT_DECLARATIONS,
      children: createElement(SourceDetail, {
        type: 'youtube',
        id: 'UC/1',
        sourceTypes: [],
        schedule: null,
        onBack: vi.fn(),
        onOpenDocument: vi.fn(),
        onOpenActivityGroup,
        onNotice: vi.fn(),
        onRemoved: vi.fn(),
      }),
    }));
    await flushMicrotasks();
  });
  activeCleanup = () => {
    act(() => { root.unmount(); });
  };
  return { container, DomEvent: dom.Event };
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
});
