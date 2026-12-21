import { startChecks, type CheckEntry } from '../../src/domain/subscriptions/subscription-services.js';
import type { SourceDeclarations } from '../../src/shared/sources/source-registry.js';
import type { SubscriptionRegistry, SubscriptionServiceView } from '../../src/transport/server/routes/subscriptions.js';
import { PRODUCT_SOURCES } from './product-sources.js';

export type SubscriptionCollectionStub = SubscriptionServiceView & CheckEntry;

function unused(name: string): () => never {
  return () => { throw new Error(`${name} is not used by this test`); };
}

/**
 * The subscriptions of `type` as the HTTP routes reach them: `methods` answers, and every other
 * required method fails the request that calls it.
 */
export function subscriptionCollection(type: string, methods: Partial<Omit<SubscriptionCollectionStub, 'type'>> = {}): SubscriptionCollectionStub {
  return {
    type,
    list: unused('list'),
    listSubscriptions: unused('listSubscriptions'),
    itemFailures: async () => [],
    pendingSubscriptions: async () => [],
    listRemovals: async () => [],
    preview: unused('preview'),
    add: unused('add'),
    setEnabled: unused('setEnabled'),
    updateSettings: unused('updateSettings'),
    applySettingsToAll: unused('applySettingsToAll'),
    remove: unused('remove'),
    checkable: unused('checkable'),
    startRun: unused('startRun'),
    checkJobs: unused('checkJobs'),
    ...methods,
  };
}

/** Wraps stub or real subscription services into the registry interface accepted by HTTP routes. */
export function subscriptionRegistry(
  collections: readonly SubscriptionCollectionStub[],
  sources: SourceDeclarations = PRODUCT_SOURCES,
): SubscriptionRegistry {
  const byType = new Map(collections.map((collection) => [collection.type, collection]));
  return {
    of: (type) => byType.get(type) ?? null,
    all: () => [...byType.values()],
    startChecks: (listed) => startChecks(sources, (type) => byType.get(type) ?? null, listed),
  };
}
