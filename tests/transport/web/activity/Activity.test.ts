// Broken, Activity summary error groups show the wrong icon or ActivityGroup reloads the whole page on back.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityCheckSummary, ActivityGroupPage, ActivityLogHealth, ActivitySummaryPage } from '../../../../src/shared/activity/activity-types.js';
import type { SubscriptionList } from '../../../../src/shared/subscriptions/subscription-types.js';
import { Activity } from '../../../../src/transport/web/activity/Activity.js';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { Icon, type BuiltinIconName } from '../../../../src/transport/web/shell/icons.js';
import { SourceDeclarationsProvider } from '../../../../src/transport/web/sources/source-declarations.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';
import { setupWebDom } from '../../../support/web-dom.js';

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
});

async function mountActivity(props: Parameters<typeof Activity>[0]): Promise<HTMLDivElement> {
  const dom = setupWebDom();
  await dom.render(createElement(SourceDeclarationsProvider, { value: PRODUCT_DECLARATIONS, children: createElement(Activity, props) }));
  activeCleanup = () => dom.unmount();
  return dom.container;
}

function iconMarkup(name: BuiltinIconName): string {
  const dom = parseHTML('<!doctype html><html><body><div id="icon"></div></body></html>');
  const host = dom.document.getElementById('icon') as HTMLDivElement;
  const root = createRoot(host);
  act(() => { root.render(createElement(Icon, { name, size: 16 })); });
  const inner = host.querySelector('svg')?.innerHTML ?? '';
  act(() => { root.unmount(); });
  return inner;
}

const emptyHealth: ActivityLogHealth = { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 };
const emptySubscriptions: SubscriptionList = {
  subscriptions: [],
  pending: [],
  unsubscribed: { documentCount: 0, lastCollectedAt: null },
  types: [],
};

const failedCheck: ActivityCheckSummary = {
  kind: 'check',
  groupId: 'group-err',
  jobId: 'job-err',
  subscriptionId: 'UC1',
  sourceType: 'youtube',
  sourceTitle: 'Channel One',
  trigger: 'scheduled',
  result: 'network_error',
  severity: 'error',
  count: 2,
  firstFinishedAt: '2026-10-15T05:00:00.000Z',
  lastFinishedAt: '2026-10-15T06:00:00.000Z',
  created: 0,
  existing: 0,
  failed: 0,
  skipped: 0,
  message: 'network failed',
  errorCode: 'network_error',
};

const summaryPage: ActivitySummaryPage = {
  view: 'summary',
  entries: [failedCheck],
  nextCursor: null,
  retentionDays: 30,
  log: emptyHealth,
};

const groupPage: ActivityGroupPage = {
  group: { ...failedCheck, groupId: 'group-1', result: 'empty', severity: 'info', count: 1, errorCode: null, message: 'empty' },
  checks: [],
  nextCursor: null,
  retentionDays: 30,
};

describe('Activity', () => {
  it('renders the failed icon for error summary check rows instead of the fallback file icon', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(emptySubscriptions);
    vi.spyOn(api, 'activitySummary').mockResolvedValue(summaryPage);

    const container = await mountActivity({
      search: '',
      onState: vi.fn(),
      onOpenDocument: vi.fn(),
      onOpenSource: vi.fn(),
      onReturn: vi.fn(),
      onNotice: vi.fn(),
    });

    const rowSvg = container.querySelector('[data-testid="summary-check"] svg')?.innerHTML;
    expect(rowSvg).toBe(iconMarkup('failed'));
    expect(rowSvg).not.toBe(iconMarkup('file'));
  });

  it('returns to a source page through onReturn without reloading location.href', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(emptySubscriptions);
    vi.spyOn(api, 'activitySummary').mockResolvedValue({ view: 'summary', entries: [], nextCursor: null, retentionDays: 30, log: emptyHealth });
    vi.spyOn(api, 'activityGroup').mockResolvedValue(groupPage);
    const setHref = vi.fn();
    vi.stubGlobal('location', {
      get href() { return 'http://127.0.0.1/activity?group=group-1'; },
      set href(value: string) { setHref(value); },
    });

    const onOpenSource = vi.fn();
    const onReturn = vi.fn();
    const onState = vi.fn();
    const container = await mountActivity({
      search: '?group=group-1&return=%2Fsources%2Fyoutube%2FUC1',
      onState,
      onOpenDocument: vi.fn(),
      onOpenSource,
      onReturn,
      onNotice: vi.fn(),
    });

    const backButton = container.querySelector('.back-link') as HTMLButtonElement;
    act(() => { backButton.click(); });

    expect(onReturn).toHaveBeenCalledWith('/sources/youtube/UC1');
    expect(onOpenSource).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
    expect(setHref).not.toHaveBeenCalled();
  });

  it('returns to the activity summary via onState while preserving filters when returnTo is /activity', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(emptySubscriptions);
    vi.spyOn(api, 'activitySummary').mockResolvedValue({ view: 'summary', entries: [], nextCursor: null, retentionDays: 30, log: emptyHealth });
    vi.spyOn(api, 'activityGroup').mockResolvedValue(groupPage);

    const onReturn = vi.fn();
    const onState = vi.fn();
    const container = await mountActivity({
      search: '?minLevel=warning&group=group-1&return=%2Factivity',
      onState,
      onOpenDocument: vi.fn(),
      onOpenSource: vi.fn(),
      onReturn,
      onNotice: vi.fn(),
    });

    const backButton = container.querySelector('.back-link') as HTMLButtonElement;
    act(() => { backButton.click(); });

    expect(onReturn).not.toHaveBeenCalled();
    expect(onState).toHaveBeenCalledWith({
      mode: 'summary',
      recordType: 'all',
      minLevel: 'warning',
      subscriptionId: null,
      range: '30d',
      jobId: null,
      group: null,
      returnTo: null,
    });
  });

  it('marks ActivityGroup heading for focus management and aborts its in-flight read on unmount', async () => {
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(emptySubscriptions);
    vi.spyOn(api, 'activitySummary').mockResolvedValue({ view: 'summary', entries: [], nextCursor: null, retentionDays: 30, log: emptyHealth });
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(api, 'activityGroup').mockImplementation((_groupId, _query, signal) => {
      capturedSignal = signal;
      return Promise.resolve(groupPage);
    });

    const container = await mountActivity({
      search: '?group=group-1&return=%2Factivity',
      onState: vi.fn(),
      onOpenDocument: vi.fn(),
      onOpenSource: vi.fn(),
      onReturn: vi.fn(),
      onNotice: vi.fn(),
    });

    const heading = container.querySelector('h1.page-title');
    expect(heading?.hasAttribute('data-page-heading')).toBe(true);
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    activeCleanup?.();
    activeCleanup = null;
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('orders collection counts as created, existing, skipped, then failed in summary and group detail views', async () => {
    const partialCheck: ActivityCheckSummary = {
      ...failedCheck,
      groupId: 'group-partial',
      jobId: 'job-partial',
      result: 'other',
      severity: 'warning',
      count: 1,
      created: 2,
      existing: 1,
      skipped: 3,
      failed: 4,
      errorCode: null,
      message: 'done',
    };
    const expectedTitle = '完成收集：新增 2 支影片・已存在 1 支影片・略過 3 支影片・失敗 4 支影片';
    vi.spyOn(api, 'listSubscriptions').mockResolvedValue(emptySubscriptions);
    vi.spyOn(api, 'activitySummary').mockResolvedValue({ ...summaryPage, entries: [partialCheck] });
    vi.spyOn(api, 'activityGroup').mockResolvedValue({
      group: partialCheck,
      checks: [{
        jobId: 'job-partial',
        finishedAt: '2026-10-15T06:00:00.000Z',
        result: 'other',
        created: 2,
        existing: 1,
        skipped: 3,
        failed: 4,
        errorCode: null,
        message: 'done',
        events: [],
      }],
      nextCursor: null,
      retentionDays: 30,
    });

    const summaryContainer = await mountActivity({
      search: '',
      onState: vi.fn(),
      onOpenDocument: vi.fn(),
      onOpenSource: vi.fn(),
      onReturn: vi.fn(),
      onNotice: vi.fn(),
    });
    expect(summaryContainer.querySelector('[data-testid="summary-check"] strong')?.textContent).toBe(expectedTitle);

    activeCleanup?.();
    activeCleanup = null;

    const groupContainer = await mountActivity({
      search: '?group=group-partial&return=%2Factivity',
      onState: vi.fn(),
      onOpenDocument: vi.fn(),
      onOpenSource: vi.fn(),
      onReturn: vi.fn(),
      onNotice: vi.fn(),
    });
    expect(groupContainer.querySelector('[data-testid="activity-group-context"] strong')?.textContent).toBe(expectedTitle);
    expect(groupContainer.querySelector('[data-testid="activity-group-check"] summary')?.textContent).toContain(expectedTitle);
  });
});
