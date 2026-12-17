// Broken, switching Vaults keeps showing the previous Vault's subscriptions in the source catalog.
import { describe, expect, it } from 'vitest';
import { SourceCatalog, type CatalogSubscriptionRegistry, type CatalogSubscriptions } from '../../../src/domain/sources/source-catalog.js';
import type { Subscription } from '../../../src/shared/subscriptions/subscription-types.js';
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
    checkJobs: () => [],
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
    const catalog = new SourceCatalog(PRODUCT_SOURCES, registry, EMPTY_LISTING);

    expect((await catalog.list()).subscriptions.map((entry) => entry.id)).toEqual(['UC-first']);
    expect((await catalog.detail('youtube', 'UC-first')).subscription.title).toBe('第一個知識庫');

    active = [collection('youtube', [subscription('UC-second', '第二個知識庫')])];

    expect((await catalog.list()).subscriptions.map((entry) => entry.id)).toEqual(['UC-second']);
    expect((await catalog.detail('youtube', 'UC-second')).subscription.title).toBe('第二個知識庫');
    await expect(catalog.detail('youtube', 'UC-first')).rejects.toMatchObject({ code: 'subscription_not_found' });
  });
});
