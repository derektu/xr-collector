// Broken, subscription, recognition, schedule, job overview or network-guard HTTP routes mis-validate
// requests, drop offline protections, break activity pagination, or return fields missing from SKILL.md.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pacing } from '../../../../src/domain/pacing/pacing-gate.js';
import { DEFAULT_POLICY } from '../../../../src/domain/sources/youtube/settings.js';
import type { ActivityAccess, ActivityCheckSummary } from '../../../../src/shared/activity/activity-types.js';
import type { JobOverview, JobSubmission, JobView } from '../../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { applySettingsPatch, INTERVAL_OPTIONS } from '../../../../src/shared/sources/collection-settings.js';
import type {
  CollectionSchedule,
  PendingSubscription,
  Subscription,
  SubscriptionBase,
  SubscriptionPreview,
  SubscriptionSettings,
} from '../../../../src/shared/subscriptions/subscription-types.js';
import type { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { CollectionJobs } from '../../../../src/transport/server/routes/jobs.js';
import type { ConnectivityAccess } from '../../../../src/transport/server/routes/network.js';
import type { ScheduleManagement } from '../../../../src/transport/server/routes/schedule.js';
import { createTestHttpApp, serviceStub } from '../../../support/api-routes.js';
import { FAKE, FAKE_DEFAULTS } from '../../../support/fake-source-plugin.js';
import { PRODUCT_SOURCES, productSourcesWith } from '../../../support/product-sources.js';
import { subscriptionCollection, subscriptionRegistry } from '../../../support/subscription-collection.js';

const SOURCES = productSourcesWith(FAKE);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const YT_SETTINGS = { ...DEFAULT_POLICY, documentStatus: 'published' as const };
const FAKE_SETTINGS = { ...FAKE_DEFAULTS, documentStatus: 'published' as const };

function sampleSubscription(type: 'youtube' | 'fake', id: string, overrides: Partial<Subscription> = {}): Subscription {
  const settings = type === 'youtube' ? { ...YT_SETTINGS } : { ...FAKE_SETTINGS };
  return {
    id,
    title: `${type} ${id}`,
    url: type === 'youtube' ? `https://www.youtube.com/channel/${id}/videos` : `https://fake.example/feed/${id}`,
    enabled: true,
    addedAt: '2026-10-15T00:00:00.000Z',
    updatedAt: '2026-10-15T00:00:00.000Z',
    settings,
    nextCheckAt: '2026-10-15T05:00:00.000Z',
    lastDispatchedAt: '2026-10-15T04:00:00.000Z',
    lastCheckedAt: '2026-10-15T04:00:00.000Z',
    checkFailures: null,
    autoPausedAt: null,
    status: 'tracking',
    checkStatus: { state: 'scheduled', nextCheckAt: '2026-10-15T05:00:00.000Z' },
    capturing: false,
    lastError: null,
    activeJob: null,
    documentCount: 1,
    lastCollectedAt: '2026-10-15T04:00:00.000Z',
    ...overrides,
  };
}

function sampleBase(type: 'youtube' | 'fake', id: string, overrides: Partial<SubscriptionBase> = {}): SubscriptionBase {
  const full = sampleSubscription(type, id);
  return {
    id: full.id,
    title: full.title,
    url: full.url,
    enabled: full.enabled,
    addedAt: full.addedAt,
    updatedAt: full.updatedAt,
    settings: full.settings,
    nextCheckAt: full.nextCheckAt,
    lastDispatchedAt: full.lastDispatchedAt,
    lastCheckedAt: full.lastCheckedAt,
    checkFailures: full.checkFailures,
    autoPausedAt: full.autoPausedAt,
    ...overrides,
  };
}

function sampleJob(id: string, kind: string, sourceType: string, sourceId: string): JobView {
  return {
    id,
    kind,
    state: 'queued',
    phase: null,
    vaultPath: '/vault',
    vaultId: 'vault-id',
    parentId: null,
    source: { type: sourceType, id: sourceId, url: `https://example.test/${sourceId}`, title: null, publisher: null },
    createdAt: '2026-10-15T04:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-10-15T04:00:00.000Z',
    progress: null,
    scope: null,
    publishedNotBefore: null,
    documentStatus: null,
    items: null,
    result: null,
    error: null,
    retry: null,
    wait: null,
    recovery: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
  };
}

function checkSummary(index: number, sourceType = 'youtube', subscriptionId = 'UC-alpha'): ActivityCheckSummary {
  const at = new Date(Date.UTC(2026, 9, 15, 4, 0, index)).toISOString();
  return {
    kind: 'check',
    groupId: `g-${index}`,
    jobId: `job-${index}`,
    sourceType,
    subscriptionId,
    sourceTitle: `${sourceType} ${subscriptionId}`,
    trigger: 'manual',
    result: 'other',
    severity: 'info',
    count: 1,
    created: 1,
    existing: 0,
    skipped: 0,
    failed: 0,
    errorCode: null,
    message: '收集完成。',
    firstFinishedAt: at,
    lastFinishedAt: at,
  };
}

function switchableNetwork() {
  const network: ConnectivityAccess & {
    state: 'online' | 'offline';
    reachable: boolean;
    checks: number;
    checkedAt: string | null;
  } = {
    state: 'online',
    reachable: true,
    checks: 0,
    checkedAt: null,
    status: () => ({ state: network.state, checkedAt: network.checkedAt }),
    check: async () => {
      network.checks += 1;
      network.checkedAt = '2026-10-15T04:05:00.000Z';
      network.state = network.reachable ? 'online' : 'offline';
      return network.state;
    },
    confirm: () => network.check(),
  };
  return network;
}

describe('source types and URL recognition HTTP routes', () => {
  it('publishes product source types with kinds, settings options and defaults, without exposing functions', async () => {
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES });
    cleanups.push(() => app.close());

    const response = await app.inject('/api/source-types');
    expect(response.statusCode).toBe(200);
    const { sourceTypes } = response.json();
    expect(sourceTypes.map((type: { id: string }) => type.id)).toEqual(['youtube', 'note', 'file', 'x', 'threads', 'facebook', 'web', 'rss']);
    const [youtube] = sourceTypes;
    expect(youtube).toMatchObject({
      label: 'YouTube',
      icon: 'youtube',
      requiresLogin: false,
      kinds: [
        { id: 'video', label: 'YouTube 影片', capability: 'single' },
        { id: 'channel', label: 'YouTube 頻道', capability: 'subscription' },
      ],
    });
    expect(youtube.settings).toMatchObject([
      { input: 'choice', key: 'intervalMinutes', label: '檢查頻率', options: INTERVAL_OPTIONS.map((value) => ({ value })) },
      { input: 'number', key: 'backfillDays', label: '時間範圍', min: 1, max: 60, unit: '天' },
      { input: 'number', key: 'backfillMaxItems', label: '數量上限', min: 1, max: 100, unit: '支影片' },
      { input: 'choice', key: 'documentStatus', label: '預設狀態', options: [{ value: 'published' }, { value: 'draft' }] },
    ]);
    expect(Object.fromEntries(youtube.settings.map((field: { key: string; default: unknown }) => [field.key, field.default])))
      .toEqual({ ...DEFAULT_POLICY, documentStatus: 'published' });
    expect(youtube.settings[0].options.map((option: { label: string }) => option.label))
      .toEqual(['每 15 分鐘', '每 30 分鐘', '每 1 小時', '每 3 小時', '每 6 小時', '每 12 小時', '每天']);
    expect(youtube).not.toHaveProperty('recognize');
  });

  it('wires POST /api/url-recognitions with intent, previewSubscription and previewItem, and rejects invalid url or intent', async () => {
    const previewSub = vi.fn(async (url: string): Promise<SubscriptionPreview> => ({
      type: 'rss',
      target: { id: 'feed-1', title: '部落格', url: 'https://example.com/feed.xml' },
      subscription: null,
      settings: { intervalMinutes: 60, backfillDays: 7, backfillMaxItems: 30, documentStatus: 'published' },
      autoCollection: true,
    }));
    const previewItem = vi.fn(async () => ({
      kind: 'item' as const,
      ref: { key: 'aabbccddeeff0011', url: 'https://example.com/post', title: '文章' },
      subscribable: true,
    }));
    const rss = subscriptionCollection('rss', { preview: previewSub });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { subscriptions: subscriptionRegistry([rss]), previewItem },
    });
    cleanups.push(() => app.close());

    const collected = await app.inject({
      method: 'POST', url: '/api/url-recognitions', payload: { url: 'https://example.com/post', intent: 'collect' },
    });
    expect(collected.statusCode).toBe(200);
    expect(collected.json().recognition).toMatchObject({
      status: 'ready', sourceType: 'web', kind: 'page',
      target: { id: 'aabbccddeeff0011', title: '文章', url: 'https://example.com/post' },
      alternative: { intent: 'subscribe', sourceType: 'rss', kind: 'feed' },
    });
    expect(previewItem).toHaveBeenCalledWith('web', expect.objectContaining({ url: 'https://example.com/post' }), expect.any(AbortSignal));

    const subscribed = await app.inject({
      method: 'POST', url: '/api/url-recognitions', payload: { url: 'https://example.com/post', intent: 'subscribe' },
    });
    expect(subscribed.statusCode).toBe(200);
    expect(subscribed.json().recognition).toMatchObject({
      status: 'ready', sourceType: 'rss', kind: 'feed', target: { id: 'feed-1' },
    });
    expect(previewSub).toHaveBeenCalledWith('https://example.com/post', expect.any(AbortSignal));

    for (const payload of [{}, { url: '' }, { url: '   ' }, { url: 42 }, { url: 'https://example.com', intent: 'invalid' }]) {
      const rejected = await app.inject({ method: 'POST', url: '/api/url-recognitions', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(previewItem).toHaveBeenCalledTimes(1);
    expect(previewSub).toHaveBeenCalledTimes(1);
  });
});

describe('subscription, check, schedule and item status HTTP contracts', () => {
  it.each([
    {
      type: 'youtube' as const,
      id: 'UC-alpha',
      targetUrl: 'https://www.youtube.com/@alpha',
      itemUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      patch: { backfillDays: 45 },
      badPatch: { backfillDays: 61 },
      addKind: 'youtube.channel-add',
    },
    {
      type: 'fake' as const,
      id: 'alpha',
      targetUrl: 'https://fake.example/feed/alpha',
      itemUrl: 'https://fake.example/item/item-1',
      patch: { maxItems: 3 },
      badPatch: { maxItems: 0 },
      addKind: 'fake.feed-add',
    },
  ])('handles preview, subscribe, list, detail, patch, apply-settings, check and remove for $type', async ({
    type, id, targetUrl, itemUrl, patch, badPatch, addKind,
  }) => {
    const sub = sampleSubscription(type, id);
    const pending: PendingSubscription = {
      type, jobId: 'job-pending', url: targetUrl, title: null, checkStatus: { state: 'adding' },
    };
    const preview = vi.fn(async (url: string): Promise<SubscriptionPreview> => {
      if (url === itemUrl) throw new CollectorError('invalid_subscription', '這個網址不能訂閱。');
      return {
        type, target: { id, title: sub.title, url: sub.url }, subscription: null, settings: sub.settings, autoCollection: true,
      };
    });
    const add = vi.fn(async (url: string): Promise<JobSubmission> => {
      if (url === itemUrl) throw new CollectorError('invalid_subscription', '這個網址不能訂閱。');
      return { job: sampleJob('job-add', addKind, type, id), deduplicated: false };
    });
    const updateSettings = vi.fn(async (_id: string, p: Partial<SubscriptionSettings>) => {
      if (_id !== id) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
      return sampleBase(type, id, { settings: applySettingsPatch(sub.settings, p) });
    });
    const setEnabled = vi.fn(async (_id: string, enabled: boolean) => {
      if (_id !== id) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
      return {
        subscription: sampleBase(type, id, { enabled }),
        submission: enabled ? { job: sampleJob('job-resume', `${type}.channel`, type, id), deduplicated: false } : null,
      };
    });
    const applySettingsToAll = vi.fn(async (_id: string) => {
      if (_id !== id) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
      return { updated: 2, paused: 1 };
    });
    const remove = vi.fn(async (_id: string, options?: { documents?: 'keep' | 'delete' }) => {
      if (_id !== id) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
      return options?.documents === 'delete'
        ? { documentsKept: 1, documentsDeleted: 2, documentsFailed: 1 }
        : { documentsKept: 3, documentsDeleted: 0, documentsFailed: 0 };
    });
    const collection = subscriptionCollection(type, {
      listSubscriptions: async () => [sub],
      pendingSubscriptions: async () => [pending],
      preview, add, updateSettings, setEnabled, applySettingsToAll, remove,
    });
    const otherType = type === 'youtube' ? 'fake' : 'youtube';
    const otherSub = sampleSubscription(otherType, 'other-sub');
    const otherCollection = subscriptionCollection(otherType, { listSubscriptions: async () => [otherSub] });
    const app = await createTestHttpApp({
      sources: SOURCES,
      vault: { subscriptions: subscriptionRegistry([collection, otherCollection], SOURCES) },
    });
    cleanups.push(() => app.close());

    const previewed = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: targetUrl } });
    expect(previewed.statusCode).toBe(200);
    expect(previewed.json().preview.type).toBe(type);
    const previewItemRejected = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: itemUrl } });
    expect([previewItemRejected.statusCode, previewItemRejected.json().error.code]).toEqual([400, 'invalid_subscription']);
    const previewEmpty = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: {} });
    expect([previewEmpty.statusCode, previewEmpty.json().error.code]).toEqual([400, 'invalid_request']);
    const previewUnsubscribable = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: 'https://example.com/post' } });
    expect([previewUnsubscribable.statusCode, previewUnsubscribable.json().error.code]).toEqual([400, 'invalid_subscription']);

    const added = await app.inject({ method: 'POST', url: '/api/subscriptions', payload: { url: targetUrl, settings: patch } });
    expect(added.statusCode).toBe(202);
    expect(add).toHaveBeenCalledWith(targetUrl, patch);
    expect((await app.inject({ method: 'POST', url: '/api/subscriptions', payload: { url: targetUrl, settings: {} } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'POST', url: '/api/subscriptions', payload: { url: targetUrl, settings: badPatch } })).statusCode).toBe(400);
    const addItemRejected = await app.inject({ method: 'POST', url: '/api/subscriptions', payload: { url: itemUrl } });
    expect([addItemRejected.statusCode, addItemRejected.json().error.code]).toEqual([400, 'invalid_subscription']);

    const listedAll = await app.inject('/api/subscriptions');
    expect(listedAll.statusCode).toBe(200);
    expect(listedAll.json().subscriptions.map((entry: { type: string; id: string }) => [entry.type, entry.id])).toEqual([
      [type, id],
      [otherType, 'other-sub'],
    ]);

    const listed = await app.inject(`/api/subscriptions?type=${type}`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      subscriptions: [{ id, type, checkStatus: sub.checkStatus }],
      pending: [pending],
      types: [{ type, count: 1 }],
    });
    expect(listed.json().subscriptions).toHaveLength(1);
    expect((await app.inject('/api/subscriptions?type=rss')).statusCode).toBe(400);
    expect((await app.inject('/api/subscriptions?channel=x')).statusCode).toBe(400);

    const detail = await app.inject(`/api/subscriptions/${type}/${id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().subscription).toMatchObject({ id, type, checkStatus: sub.checkStatus });
    expect((await app.inject(`/api/subscriptions/${type}/missing`)).statusCode).toBe(404);
    expect((await app.inject(`/api/subscriptions/rss/${id}`)).statusCode).toBe(404);

    const patched = await app.inject({ method: 'PATCH', url: `/api/subscriptions/${type}/${id}`, payload: { settings: patch } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ subscription: { id, settings: { ...sub.settings, ...patch } }, submission: null });
    expect((await app.inject({ method: 'PATCH', url: `/api/subscriptions/${type}/${id}`, payload: { settings: badPatch } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/api/subscriptions/${type}/missing`, payload: { enabled: false } })).statusCode).toBe(404);
    const patchUnknownType = await app.inject({ method: 'PATCH', url: `/api/subscriptions/rss/${id}`, payload: { enabled: false } });
    expect([patchUnknownType.statusCode, patchUnknownType.json().error.code]).toEqual([404, 'subscription_not_found']);

    const applied = await app.inject({ method: 'POST', url: `/api/subscriptions/${type}/${id}/apply-settings` });
    expect([applied.statusCode, applied.json()]).toEqual([200, { updated: 2, paused: 1 }]);
    expect((await app.inject({ method: 'POST', url: `/api/subscriptions/${type}/missing/apply-settings` })).statusCode).toBe(404);
    const applyUnknownType = await app.inject({ method: 'POST', url: `/api/subscriptions/rss/${id}/apply-settings` });
    expect([applyUnknownType.statusCode, applyUnknownType.json().error.code]).toEqual([404, 'subscription_not_found']);

    const removedDefault = await app.inject({ method: 'DELETE', url: `/api/subscriptions/${type}/${id}` });
    expect([removedDefault.statusCode, removedDefault.json()]).toEqual([200, { removed: true, documentsKept: 3, documentsDeleted: 0, documentsFailed: 0 }]);
    expect(remove).toHaveBeenLastCalledWith(id, { documents: 'keep' });

    const removedDelete = await app.inject({ method: 'DELETE', url: `/api/subscriptions/${type}/${id}?documents=delete` });
    expect([removedDelete.statusCode, removedDelete.json()]).toEqual([200, { removed: true, documentsKept: 1, documentsDeleted: 2, documentsFailed: 1 }]);
    expect(remove).toHaveBeenLastCalledWith(id, { documents: 'delete' });

    for (const query of ['documents=remove', 'documents=', 'documents=all', 'documents=keep&documents=delete']) {
      const rejected = await app.inject({ method: 'DELETE', url: `/api/subscriptions/${type}/${id}?${query}` });
      expect([rejected.statusCode, rejected.json().error.code], query).toEqual([400, 'invalid_request']);
    }
    expect((await app.inject({ method: 'DELETE', url: `/api/subscriptions/${type}/missing` })).statusCode).toBe(404);
    const removeUnknownType = await app.inject({ method: 'DELETE', url: `/api/subscriptions/rss/${id}` });
    expect([removeUnknownType.statusCode, removeUnknownType.json().error.code]).toEqual([404, 'subscription_not_found']);
  });

  it('changes settings before resuming in one PATCH /api/subscriptions request and paginates activity.summary up to 30 checks in detail', async () => {
    let record = sampleBase('youtube', 'UC-paused', { enabled: false });
    const resumedWithRange: number[] = [];
    const channels = subscriptionCollection('youtube', {
      listSubscriptions: async () => [sampleSubscription('youtube', record.id, { enabled: record.enabled, settings: record.settings })],
      updateSettings: async (_id, patch) => {
        record = { ...record, settings: applySettingsPatch(record.settings, patch) };
        return record;
      },
      setEnabled: async (_id, enabled) => {
        resumedWithRange.push(Number(record.settings.backfillDays));
        record = { ...record, enabled };
        return { subscription: record, submission: { job: sampleJob('job-res', 'youtube.channel', 'youtube', record.id), deduplicated: false } };
      },
    });
    const summaryCalls: unknown[] = [];
    const activity: ActivityAccess = {
      query: async () => ({ view: 'raw', events: [], nextCursor: null, retentionDays: 30, log: { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 } }),
      group: async () => { throw new Error('unused'); },
      health: () => ({ dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 }),
      summary: vi.fn(async (query) => {
        summaryCalls.push(query);
        if (!query.cursor) {
          return {
            view: 'summary' as const,
            entries: [
              ...Array.from({ length: 20 }, (_, index) => checkSummary(index + 20, 'youtube', 'UC-paused')),
              {
                kind: 'event' as const,
                event: {
                  eventId: 'evt-1', timestamp: '2026-10-15T04:00:00.000Z', jobId: null, eventType: 'subscription.paused' as const,
                  severity: 'info' as const, message: '已暫停。', vaultPath: '/vault',
                },
              },
            ],
            nextCursor: 'page-2',
            retentionDays: 30,
            log: { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 },
          };
        }
        return {
          view: 'summary' as const,
          entries: Array.from({ length: 15 }, (_, index) => checkSummary(index, 'youtube', 'UC-paused')),
          nextCursor: 'page-3',
          retentionDays: 30,
          log: { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 },
        };
      }),
    };
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { subscriptions: subscriptionRegistry([channels]), activity },
    });
    cleanups.push(() => app.close());

    const resumed = await app.inject({
      method: 'PATCH', url: `/api/subscriptions/youtube/${record.id}`, payload: { enabled: true, settings: { backfillDays: 45 } },
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ subscription: { enabled: true, settings: { backfillDays: 45 } }, submission: { job: { id: 'job-res' } } });
    expect(resumedWithRange).toEqual([45]);

    const detail = await app.inject(`/api/subscriptions/youtube/${record.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().collection).toHaveLength(30);
    expect(summaryCalls).toEqual([
      { view: 'summary', sourceType: 'youtube', subscriptionId: 'UC-paused', limit: 100 },
      { view: 'summary', sourceType: 'youtube', subscriptionId: 'UC-paused', limit: 100, cursor: 'page-2' },
    ]);
  });

  it('dispatches full and targeted checks, validates check/patch/schedule/item payloads and empty-string keys, and maps 404/409', async () => {
    const runNow = vi.fn(async (): Promise<JobSubmission[]> => [{ job: sampleJob('job-all', 'youtube.channel', 'youtube', 'UC-a'), deduplicated: false }]);
    const startChecks = vi.fn(async (listed: ReadonlyArray<{ type: string; id: string }>): Promise<JobSubmission[]> => {
      if (listed.some((entry) => entry.id === 'UC-paused')) throw new CollectorError('subscription_paused', '已暫停。');
      if (listed.some((entry) => entry.id === 'missing')) throw new CollectorError('subscription_not_found', '找不到。');
      return listed.map((entry) => ({ job: sampleJob(`job-${entry.id}`, `${entry.type}.channel`, entry.type, entry.id), deduplicated: false }));
    });
    const submitItem = vi.fn(async (type: string, url: string, status?: string): Promise<JobSubmission> => ({
      job: { ...sampleJob('job-item', `${type}.video`, type, 'dQw4w9WgXcQ'), documentStatus: (status ?? 'published') as 'draft' | 'published' },
      deduplicated: false,
    }));
    const scheduleValue: CollectionSchedule = { enabled: true, lastCheck: null, nextCheck: null };
    const schedule = serviceStub<ScheduleManagement>({
      getSchedule: async () => scheduleValue,
      updateSchedule: vi.fn(async (next): Promise<CollectionSchedule> => (
        next.enabled ? { enabled: true, lastCheck: null, nextCheck: null } : { enabled: false, lastCheck: null }
      )),
      runNow,
    });
    const youtube = subscriptionCollection('youtube', {
      updateSettings: async () => sampleBase('youtube', 'UC-a'),
      setEnabled: async () => ({ subscription: sampleBase('youtube', 'UC-a', { enabled: false }), submission: null }),
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: {
        jobs: serviceStub<CollectionJobs>({ submitItem }),
        schedule,
        subscriptions: {
          of: (type) => (type === 'youtube' ? youtube : null),
          all: () => [youtube],
          startChecks,
        },
      },
    });
    cleanups.push(() => app.close());

    const checkedAll = await app.inject({ method: 'POST', url: '/api/subscription-checks' });
    expect(checkedAll.statusCode).toBe(202);
    expect(checkedAll.json()).toMatchObject({ submissions: [{ job: { id: 'job-all', source: { type: 'youtube', id: 'UC-a' } }, deduplicated: false }] });
    expect(runNow).toHaveBeenCalledTimes(1);
    const targeted = await app.inject({ method: 'POST', url: '/api/subscription-checks', payload: { subscriptions: [{ type: 'youtube', id: 'UC-a' }] } });
    expect(targeted.statusCode).toBe(202);
    expect(targeted.json()).toMatchObject({ submissions: [{ job: { id: 'job-UC-a', source: { type: 'youtube', id: 'UC-a' } }, deduplicated: false }] });
    expect(startChecks).toHaveBeenCalledWith([{ type: 'youtube', id: 'UC-a' }]);
    expect((await app.inject({ method: 'POST', url: '/api/subscription-checks', payload: { subscriptions: [{ type: 'youtube', id: 'UC-paused' }] } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/subscription-checks', payload: { subscriptions: [{ type: 'youtube', id: 'missing' }] } })).statusCode).toBe(404);

    for (const payload of [
      { subscriptions: [] },
      { subscriptions: ['UC-a'] },
      { subscriptions: [{ type: 'youtube', id: 'UC-a', extra: 1 }] },
      { subscriptions: [{ type: '', id: 'UC-a' }] },
      { subscriptions: [{ type: 'youtube', id: '' }] },
      { ids: ['UC-a'] },
    ]) {
      const rejected = await app.inject({ method: 'POST', url: '/api/subscription-checks', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }

    for (const payload of [
      {},
      { settings: {} },
      { color: 'red' },
      { enabled: 'yes' },
      { settings: { intervalMinutes: 45 } },
      { settings: { backfillDays: 1.5 } },
      { settings: { backfillMaxItems: 101 } },
      { settings: { backfillDays: 0 } },
      { settings: { backfillWindow: '1m' } },
      { settings: { documentStatus: 'final' } },
      { settings: 'often' },
    ]) {
      const rejected = await app.inject({ method: 'PATCH', url: '/api/subscriptions/youtube/UC-a', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }

    for (const payload of [{ '': 1 }, { '': 1, bogus: 2 }]) {
      expect((await app.inject({ method: 'PATCH', url: '/api/subscriptions/youtube/UC-a', payload })).json().error)
        .toEqual({ code: 'invalid_request', message: '不支援的欄位：""' });
      expect((await app.inject({ method: 'POST', url: '/api/subscription-checks', payload })).json().error)
        .toEqual({ code: 'invalid_request', message: '不支援的欄位：""' });
      expect((await app.inject({ method: 'PUT', url: '/api/schedule', payload })).json().error)
        .toEqual({ code: 'invalid_request', message: '不支援的設定欄位：""' });
      expect((await app.inject({ method: 'PATCH', url: '/api/subscriptions/youtube/UC-a', payload: { settings: payload } })).json().error)
        .toEqual({ code: 'invalid_request', message: '不支援的設定欄位：""' });
    }
    expect((await app.inject({ method: 'PATCH', url: '/api/subscriptions/youtube/UC-a', payload: { '': 1, enabled: false } })).json().error)
      .toEqual({ code: 'invalid_request', message: '不支援的欄位：""' });
    expect((await app.inject({ method: 'PUT', url: '/api/schedule', payload: { '': 1, enabled: false } })).json().error)
      .toEqual({ code: 'invalid_request', message: '不支援的設定欄位：""' });
    for (const query of ['=1', '=1&bogus=2']) {
      expect((await app.inject(`/api/subscriptions?${query}`)).json().error)
        .toEqual({ code: 'invalid_request', message: '不支援的查詢參數：""' });
    }
    expect((await app.inject({ method: 'PUT', url: '/api/schedule', payload: { enabled: 'no' } })).statusCode).toBe(400);

    const draftItem = await app.inject({ method: 'POST', url: '/api/items', payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'draft' } });
    expect(draftItem.statusCode).toBe(202);
    expect(submitItem).toHaveBeenCalledWith('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'draft');
    const submittedDraft = await app.inject({ method: 'POST', url: '/api/submissions', payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'draft' } });
    expect(submittedDraft.statusCode).toBe(202);
    for (const url of ['/api/items', '/api/submissions']) {
      const badStatus = await app.inject({ method: 'POST', url, payload: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'final' } });
      expect([badStatus.statusCode, badStatus.json().error.code]).toEqual([400, 'invalid_request']);
    }
  });
});

describe('networkGuard offline behaviors (#128)', () => {
  it('enforces requireOnline, confirmOnline, confirmingNetwork and reports connectivity in health and schedule', async () => {
    const network = switchableNetwork();
    const submitItem = vi.fn(async (): Promise<JobSubmission> => ({ job: sampleJob('j1', 'youtube.video', 'youtube', 'dQw4w9WgXcQ'), deduplicated: false }));
    const retry = vi.fn(async (): Promise<JobSubmission> => ({ job: sampleJob('j2', 'youtube.video', 'youtube', 'dQw4w9WgXcQ'), deduplicated: false }));
    const add = vi.fn(async (): Promise<JobSubmission> => ({ job: sampleJob('j3', 'youtube.channel-add', 'youtube', 'UC-a'), deduplicated: false }));
    const preview = vi.fn(async (): Promise<SubscriptionPreview> => {
      throw new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。');
    });
    const previewItem = vi.fn(async () => {
      throw new CollectorError('network_error', '無法連線到網站。');
    });
    const runNow = vi.fn(async (): Promise<JobSubmission[]> => [{ job: sampleJob('j4', 'youtube.channel', 'youtube', 'UC-a'), deduplicated: false }]);
    const startChecks = vi.fn(async (): Promise<JobSubmission[]> => [{ job: sampleJob('j5', 'youtube.channel', 'youtube', 'UC-a'), deduplicated: false }]);
    const youtube = subscriptionCollection('youtube', { add, preview });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: { connectivity: network },
      vault: {
        jobs: serviceStub<CollectionJobs>({ submitItem, retry }),
        previewItem,
        schedule: serviceStub<ScheduleManagement>({
          getSchedule: async () => ({ enabled: true, lastCheck: null, nextCheck: null }),
          updateSchedule: async (next): Promise<CollectionSchedule> => (
            next.enabled ? { enabled: true, lastCheck: null, nextCheck: null } : { enabled: false, lastCheck: null }
          ),
          runNow,
        }),
        subscriptions: { of: (type) => (type === 'youtube' ? youtube : null), all: () => [youtube], startChecks },
      },
    });
    cleanups.push(() => app.close());

    expect((await app.inject('/api/health')).json().connectivity).toEqual({ state: 'online', checkedAt: null });

    network.state = 'offline';
    network.reachable = false;
    network.checkedAt = '2026-10-15T04:01:00.000Z';
    expect((await app.inject('/api/health')).json().connectivity).toEqual({ state: 'offline', checkedAt: '2026-10-15T04:01:00.000Z' });
    expect((await app.inject('/api/schedule')).json().schedule.connectivity).toEqual({ state: 'offline', checkedAt: '2026-10-15T04:01:00.000Z' });
    expect((await app.inject({ method: 'PUT', url: '/api/schedule', payload: { enabled: false } })).json().schedule)
      .toMatchObject({ enabled: false, connectivity: { state: 'offline' } });

    const refused: ReadonlyArray<[string, object | undefined]> = [
      ['/api/submissions', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
      ['/api/items', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
      ['/api/subscriptions', { url: 'https://www.youtube.com/@alpha' }],
      ['/api/subscription-previews', { url: 'https://www.youtube.com/@alpha' }],
      ['/api/url-recognitions', { url: 'https://www.youtube.com/@alpha' }],
      ['/api/jobs/job-failed/retry', undefined],
    ];
    for (const [url, payload] of refused) {
      const response = await app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
      expect([response.statusCode, response.json()], url).toEqual([
        503, { error: { code: 'offline', message: '目前沒有網路，恢復後再試。' } },
      ]);
    }
    expect(network.checks).toBe(0);
    expect([submitItem, retry, add, preview].every((fn) => fn.mock.calls.length === 0)).toBe(true);

    expect((await app.inject({ method: 'POST', url: '/api/subscription-checks' })).statusCode).toBe(503);
    expect((await app.inject({ method: 'POST', url: '/api/subscription-checks', payload: { subscriptions: [{ type: 'youtube', id: 'UC-a' }] } })).statusCode).toBe(503);
    expect(network.checks).toBe(2);
    expect(runNow).not.toHaveBeenCalled();
    expect(startChecks).not.toHaveBeenCalled();

    network.reachable = true;
    const recovered = await app.inject({ method: 'POST', url: '/api/subscription-checks' });
    expect(recovered.statusCode).toBe(202);
    expect(network.checks).toBe(3);
    expect(runNow).toHaveBeenCalledTimes(1);

    network.reachable = false;
    const previewOffline = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: 'https://www.youtube.com/@alpha' } });
    expect([previewOffline.statusCode, previewOffline.json()]).toEqual([
      503, { error: { code: 'offline', message: '目前沒有網路，恢復後再試。' } },
    ]);
    expect(network.status().state).toBe('offline');

    network.state = 'online';
    network.reachable = true;
    const previewNetworkErr = await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: 'https://www.youtube.com/@alpha' } });
    expect([previewNetworkErr.statusCode, previewNetworkErr.json().error.code]).toEqual([503, 'network_error']);
    expect(network.checks).toBe(5);

    network.reachable = false;
    const itemRecognizeOffline = await app.inject({
      method: 'POST', url: '/api/url-recognitions', payload: { url: 'https://example.com/post', intent: 'collect' },
    });
    expect(itemRecognizeOffline.statusCode).toBe(200);
    expect(itemRecognizeOffline.json().recognition).toMatchObject({
      status: 'unavailable', sourceType: 'web', kind: 'page', message: '目前沒有網路，恢復後再試。',
    });
    expect(network.status().state).toBe('offline');
    expect(network.checks).toBe(6);
  });
});

describe('jobs overview, dismiss and SKILL.md field contract', () => {
  it('wires /api/jobs/overview and /api/jobs/:id/dismiss and verifies all response fields against SKILL.md', async () => {
    const skill = await readFile(path.resolve('skills/xr-collector-agent/SKILL.md'), 'utf8');
    const overview: JobOverview = {
      running: [{
        jobId: 'job-run', type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/1',
        publisher: null, progress: null, status: { state: 'downloading' },
      }],
      queued: [{
        jobId: 'job-queue', type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/2',
        publisher: null, progress: null, status: { state: 'queued' },
      }],
      failed: [{
        jobId: 'job-fail', type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/3',
        publisher: null, error: { code: 'video_unavailable', message: '不存在。' }, failedAt: '2026-10-15T04:00:00.000Z',
      }],
    };
    const dismiss = vi.fn(async (id: string): Promise<JobView> => {
      if (id === 'job-fail') return { ...sampleJob(id, 'fake.item', 'fake', '3'), dismissedAt: '2026-10-15T04:10:00.000Z' };
      if (id === 'job-done') throw new CollectorError('job_not_dismissable', '不可清除。');
      throw new CollectorError('job_not_found', '找不到工作。');
    });
    const fakeSub = sampleSubscription('fake', 'shared');
    const fakeCollection = subscriptionCollection('fake', {
      listSubscriptions: async () => [fakeSub],
      preview: async () => ({
        type: 'fake', target: { id: 'shared', title: fakeSub.title, url: fakeSub.url },
        subscription: { enabled: true, settings: fakeSub.settings }, settings: fakeSub.settings, autoCollection: true,
      }),
      setEnabled: async () => ({ subscription: sampleBase('fake', 'shared', { enabled: false }), submission: null }),
    });
    const pacing: Pacing = {
      group: 'fake-net',
      status: () => ({ state: 'idle', level: 0, waitRangeMs: { min: 1000, max: 2000 } }),
      subscribe: () => () => undefined,
      close: async () => undefined,
    };
    const app = await createTestHttpApp({
      sources: SOURCES,
      vault: {
        documents: serviceStub<DocumentService>({
          publishers: async () => [],
          publisherDocuments: async () => [{
            id: 'fake:item-1', type: 'FakeItem', sourceType: 'fake', sourceId: 'item-1',
            sourceUrl: 'https://fake.example/item/item-1', title: 'Item 1', publisher: { id: 'shared', name: fakeSub.title },
            publishedAt: '2026-10-15T00:00:00.000Z', collectedAt: '2026-10-15T04:00:00.000Z',
            status: 'published', contentExtent: 'full', details: null,
          }],
        }),
        jobs: serviceStub<CollectionJobs>({ overview: async () => overview, dismiss }),
        subscriptions: {
          of: (type) => (type === 'fake' ? fakeCollection : null),
          all: () => [fakeCollection],
          startChecks: async () => [{ job: sampleJob('job-chk', 'fake.feed', 'fake', 'shared'), deduplicated: false }],
        },
        schedule: serviceStub<ScheduleManagement>({
          getSchedule: async () => ({
            enabled: true,
            lastCheck: { type: 'fake', subscriptionId: 'shared', title: fakeSub.title, at: '2026-10-15T04:00:00.000Z' },
            nextCheck: { type: 'fake', subscriptionId: 'shared', title: fakeSub.title, at: '2026-10-15T05:00:00.000Z' },
          }),
        }),
        pacing: [pacing],
        activity: {
          query: async () => ({ view: 'raw', events: [], nextCursor: null, retentionDays: 30, log: { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 } }),
          summary: async () => ({
            view: 'summary',
            entries: [checkSummary(1, 'fake', 'shared')],
            nextCursor: null,
            retentionDays: 30,
            log: { dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 },
          }),
          group: async () => { throw new Error('unused'); },
          health: () => ({ dropped: 0, lastFailureAt: null, lastError: null, skippedLines: 0 }),
        },
      },
    });
    cleanups.push(() => app.close());

    const overviewRes = await app.inject('/api/jobs/overview');
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json()).toEqual({ overview });
    for (const entry of [...overview.running, ...overview.queued, ...overview.failed]) {
      for (const field of Object.keys(entry)) expect(skill, field).toContain(`\`${field}\``);
    }

    const dismissed = await app.inject({ method: 'POST', url: '/api/jobs/job-fail/dismiss' });
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json().job).toMatchObject({ id: 'job-fail', dismissedAt: '2026-10-15T04:10:00.000Z' });
    expect((await app.inject({ method: 'POST', url: '/api/jobs/job-done/dismiss' })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/jobs/missing/dismiss' })).statusCode).toBe(404);

    const list = (await app.inject('/api/subscriptions')).json();
    const detail = (await app.inject('/api/subscriptions/fake/shared')).json();
    const preview = (await app.inject({ method: 'POST', url: '/api/subscription-previews', payload: { url: 'https://fake.example/feed/shared' } })).json().preview;
    const schedule = (await app.inject('/api/schedule')).json().schedule;
    const pacingBody = (await app.inject('/api/pacing')).json();
    const patched = (await app.inject({ method: 'PATCH', url: '/api/subscriptions/fake/shared', payload: { enabled: false } })).json();
    const checks = (await app.inject({ method: 'POST', url: '/api/subscription-checks', payload: { subscriptions: [{ type: 'fake', id: 'shared' }] } })).json();

    const fields = new Set([
      ...Object.keys(list), ...Object.keys(list.subscriptions[0]), ...Object.keys(detail),
      ...detail.collection.flatMap((entry: object) => Object.keys(entry)),
      ...Object.keys(preview), ...Object.keys(preview.target),
      ...Object.keys(schedule), ...Object.keys(schedule.lastCheck), ...Object.keys(schedule.nextCheck),
      ...Object.keys(pacingBody), ...Object.keys(pacingBody.groups[0]),
      ...Object.keys(patched), ...Object.keys(checks),
    ]);
    const storedRecordFields = ['title', 'url', 'id', 'addedAt', 'updatedAt'];
    const unnamed = [...fields].filter((field) => !skill.includes(`\`${field}\``) && !storedRecordFields.includes(field));
    expect(unnamed).toEqual([]);
  });
});
