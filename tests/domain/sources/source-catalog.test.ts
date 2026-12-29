// Broken, switching Vaults keeps showing the previous Vault's subscriptions, unsubscribed summaries
// miscount documents, detail history misorders or drops entries, or internal fields leak publicly.
import { describe, expect, it } from 'vitest';
import {
  COLLECTION_LIMIT,
  SourceCatalog,
  type CatalogSubscriptionRegistry,
  type CatalogSubscriptions,
} from '../../../src/domain/sources/source-catalog.js';
import { subscriptionList } from '../../../src/domain/subscriptions/subscription-list.js';
import type { ActivityCheckSummary } from '../../../src/shared/activity/activity-types.js';
import type { DocumentMetadata } from '../../../src/shared/documents/document-types.js';
import type { PublisherCounts, PublisherDocuments } from '../../../src/shared/documents/document-vault.js';
import type { ItemFailureEntry, Subscription, SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import { EMPTY_LISTING } from '../../support/document-vault-stubs.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

function subscription(id: string, title: string): Subscription {
  return {
    id,
    title,
    url: `https://www.youtube.com/channel/${id}/videos`,
    enabled: true,
    addedAt: '2026-10-15T04:00:00.000Z',
    updatedAt: '2026-10-15T04:00:00.000Z',
    settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
    nextCheckAt: '2026-10-15T05:00:00.000Z',
    lastDispatchedAt: null,
    lastCheckedAt: null,
    checkFailures: null,
    autoPausedAt: null,
    status: 'tracking',
    checkStatus: { state: 'scheduled', nextCheckAt: '2026-10-15T05:00:00.000Z' },
    capturing: false,
    lastError: null,
    activeJob: null,
    documentCount: 0,
    lastCollectedAt: null,
  };
}

function collection(type: string, items: Subscription[]): CatalogSubscriptions {
  return {
    type,
    listSubscriptions: async () => items,
    itemFailures: async () => [],
    pendingSubscriptions: async () => [],
  };
}

describe('SourceCatalog', () => {
  it('reads current subscriptions dynamically on each list and detail call after the active Vault switches', async () => {
    let active: CatalogSubscriptions[] = [collection('youtube', [subscription('UC-first', '第一個知識庫')])];
    const registry: CatalogSubscriptionRegistry = {
      of: (type) => active.find((candidate) => candidate.type === type) ?? null,
      all: () => active,
    };
    const catalog = new SourceCatalog(PRODUCT_SOURCES, registry, EMPTY_LISTING, async () => []);

    expect((await catalog.list()).subscriptions.map((entry) => entry.id)).toEqual(['UC-first']);
    expect((await catalog.detail('youtube', 'UC-first')).subscription.title).toBe('第一個知識庫');

    active = [collection('youtube', [subscription('UC-second', '第二個知識庫')])];

    expect((await catalog.list()).subscriptions.map((entry) => entry.id)).toEqual(['UC-second']);
    expect((await catalog.detail('youtube', 'UC-second')).subscription.title).toBe('第二個知識庫');
    await expect(catalog.detail('youtube', 'UC-first')).rejects.toMatchObject({ code: 'subscription_not_found' });
  });

  it('aggregates unsubscribed document counts and latest collection time, and reports empty when all belong to subscriptions', async () => {
    const publishers: PublisherDocuments[] = [
      { sourceType: 'youtube', publisher: { id: 'UC-alpha', name: '頻道 A' }, count: 3, latestCollectedAt: '2026-10-15T04:15:00.000Z' },
      { sourceType: 'youtube', publisher: { id: 'UC-beta', name: '單支頻道' }, count: 1, latestCollectedAt: '2026-10-15T04:10:00.000Z' },
      { sourceType: 'youtube', publisher: { id: 'UC-removed', name: '已移除頻道' }, count: 3, latestCollectedAt: '2026-10-15T04:00:00.000Z' },
      { sourceType: 'youtube', publisher: { id: null, name: '未知頻道' }, count: 1, latestCollectedAt: '2026-01-01T00:00:00.000Z' },
      { sourceType: 'note', publisher: null, count: 4, latestCollectedAt: '2026-10-16T00:00:00.000Z' },
    ];
    const documents: PublisherCounts = {
      publishers: async () => publishers,
      publisherDocuments: async () => [],
    };
    const yt = collection('youtube', [{ ...subscription('UC-alpha', '頻道 A'), documentCount: 3, lastCollectedAt: '2026-10-15T04:15:00.000Z' }]);
    const registry: CatalogSubscriptionRegistry = {
      of: (type) => (type === 'youtube' ? yt : null),
      all: () => [yt],
    };
    const catalog = new SourceCatalog(PRODUCT_SOURCES, registry, documents, async () => []);

    const listed = await catalog.list();
    expect(listed.subscriptions).toEqual([expect.objectContaining({
      type: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道', id: 'UC-alpha', documentCount: 3,
    })]);
    expect(listed.unsubscribed).toEqual({ documentCount: 5, lastCollectedAt: '2026-10-15T04:10:00.000Z' });
    expect(listed.types).toEqual([{ type: 'youtube', count: 1 }, { type: 'rss', count: 0 }]);

    const onlySubscribed: PublisherCounts = {
      publishers: async () => [publishers[0]!],
      publisherDocuments: async () => [],
    };
    const allSubscribedCatalog = new SourceCatalog(PRODUCT_SOURCES, registry, onlySubscribed, async () => []);
    expect((await allSubscribedCatalog.list()).unsubscribed).toEqual({ documentCount: 0, lastCollectedAt: null });
  });

  it('merges collected documents, item failures and check summaries newest first with checks ahead on ties, capped at 30', async () => {
    const doc = (sourceId: string, collectedAt: string): DocumentMetadata => ({
      id: `youtube:${sourceId}`,
      type: 'Transcript',
      sourceType: 'youtube',
      sourceId,
      sourceUrl: `https://www.youtube.com/watch?v=${sourceId}`,
      title: `影片 ${sourceId}`,
      publisher: { id: 'UC-alpha', name: '頻道 A' },
      publishedAt: collectedAt,
      collectedAt,
      status: 'published',
      contentExtent: 'full',
      details: null,
    });
    const docs: DocumentMetadata[] = [
      doc('vid-new', '2026-10-15T04:05:00.000Z'),
      ...Array.from({ length: 28 }, (_, index) => doc(`vid-${String(index).padStart(2, '0')}`, `2026-10-15T03:${String(index).padStart(2, '0')}:00.000Z`)),
    ];
    const failures: ItemFailureEntry[] = [
      { key: 'vid-new', title: '已補收', url: null, failedAt: '2026-10-15T04:04:00.000Z', errorCode: 'no_subtitles', attempts: 1, skipped: false },
      { key: 'vid-fail', title: '無字幕', url: null, failedAt: '2026-10-15T04:03:00.000Z', errorCode: 'no_subtitles', attempts: 1, skipped: false },
      { key: 'vid-skip', title: '已下架', url: null, failedAt: '2026-10-15T04:02:00.000Z', errorCode: 'video_unavailable', attempts: 1, skipped: true },
      { key: 'vid-limit', title: '滿三次', url: null, failedAt: '2026-10-15T04:01:00.000Z', errorCode: 'no_subtitles', attempts: 3, skipped: true },
    ];
    const summaries: ActivityCheckSummary[] = [
      {
        kind: 'check', groupId: 'g-1', jobId: 'job-1', sourceType: 'youtube', subscriptionId: 'UC-alpha', sourceTitle: '頻道 A',
        trigger: 'manual', result: 'other', severity: 'info', count: 1, created: 1, existing: 0, skipped: 0, failed: 0,
        errorCode: null, message: '收集 1 支影片。', firstFinishedAt: '2026-10-15T04:05:00.000Z', lastFinishedAt: '2026-10-15T04:05:00.000Z',
      },
      {
        kind: 'check', groupId: 'g-2', jobId: 'job-2', sourceType: 'youtube', subscriptionId: 'UC-alpha', sourceTitle: '頻道 A',
        trigger: 'scheduled', result: 'empty', severity: 'info', count: 3, created: 0, existing: 0, skipped: 0, failed: 0,
        errorCode: null, message: '沒有新影片。', firstFinishedAt: '2026-10-15T03:50:00.000Z', lastFinishedAt: '2026-10-15T04:04:00.000Z',
      },
    ];
    const storedRecord: SubscriptionRecord = {
      id: 'UC-alpha',
      title: '頻道 A',
      url: 'https://www.youtube.com/channel/UC-alpha/videos',
      enabled: true,
      addedAt: '2026-10-15T00:00:00.000Z',
      updatedAt: '2026-10-15T00:00:00.000Z',
      settings: { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' },
      nextCheckAt: '2026-10-15T05:00:00.000Z',
      lastDispatchedAt: null,
      lastCheckedAt: null,
      checkFailures: null,
      autoPausedAt: null,
      outOfRange: [{ key: 'vid-old', before: '2026-09-15T00:00:00.000Z' }],
      failures,
    };
    const projected = subscriptionList({
      type: 'youtube',
      records: [storedRecord],
      publishers: [],
      work: new Map(),
      autoCheck: true,
      now: new Date('2026-10-15T04:05:00.000Z'),
      loginRequired: () => false,
    });
    const yt: CatalogSubscriptions = {
      type: 'youtube',
      listSubscriptions: async () => projected,
      itemFailures: async () => failures,
      pendingSubscriptions: async () => [],
    };
    const documents: PublisherCounts = {
      publishers: async () => [],
      publisherDocuments: async () => docs,
    };
    const catalog = new SourceCatalog(
      PRODUCT_SOURCES,
      { of: (type) => (type === 'youtube' ? yt : null), all: () => [yt] },
      documents,
      async () => summaries,
    );

    const listed = await catalog.list();
    expect(listed.subscriptions[0]).not.toHaveProperty('outOfRange');
    expect(listed.subscriptions[0]).not.toHaveProperty('failures');

    const detail = await catalog.detail('youtube', 'UC-alpha');
    expect(detail.subscription).not.toHaveProperty('outOfRange');
    expect(detail.subscription).not.toHaveProperty('failures');
    expect(detail.collection).toHaveLength(COLLECTION_LIMIT);
    expect(detail.collection.slice(0, 6)).toMatchObject([
      { kind: 'check', trigger: 'manual', at: '2026-10-15T04:05:00.000Z', created: 1, error: null },
      { kind: 'collected', key: 'vid-new', title: '影片 vid-new', at: '2026-10-15T04:05:00.000Z' },
      { kind: 'check-group', count: 3, at: '2026-10-15T04:04:00.000Z' },
      { kind: 'failed', key: 'vid-fail', errorCode: 'no_subtitles', at: '2026-10-15T04:03:00.000Z' },
      { kind: 'skipped', key: 'vid-skip', errorCode: 'video_unavailable', skippedBy: 'failure', at: '2026-10-15T04:02:00.000Z' },
      { kind: 'skipped', key: 'vid-limit', errorCode: 'no_subtitles', skippedBy: 'limit', at: '2026-10-15T04:01:00.000Z' },
    ]);
    expect(detail.collection.filter((entry) => 'key' in entry && entry.key === 'vid-new')).toHaveLength(1);
    expect([...detail.collection].sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.at))
      .toEqual(detail.collection.map((entry) => entry.at));
  });
});
