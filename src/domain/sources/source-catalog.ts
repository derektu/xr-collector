import type { SourceDeclarations, SourceRegistry } from '../../shared/sources/source-registry.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { ActivityCheckSummary } from '../../shared/activity/activity-types.js';
import type { JobView, SkipReason } from '../../shared/jobs/job-types.js';
import type { DocumentMetadata, DocumentSourcePublisher, DocumentSources } from '../../shared/documents/document-types.js';
import type { PublisherCounts, PublisherDocuments } from '../../shared/documents/document-vault.js';
import { MAX_CHECK_ATTEMPTS } from '../../shared/subscriptions/subscription-limits.js';
import type {
  ItemFailureEntry,
  PendingSubscription,
  SubscriptionCollectionEntry,
  SubscriptionEntry,
  SubscriptionList,
  Subscription,
  SubscriptionDetail,
  SubscriptionRecord,
} from '../../shared/subscriptions/subscription-types.js';

export const COLLECTION_LIMIT = 30;

const UNLISTED_SKIPS: ReadonlySet<SkipReason> = new Set(['subscription_paused', 'subscription_removed']);

export interface CatalogSubscriptions {
  readonly type: string;
  listSubscriptions(): Promise<Subscription[]>;
  itemFailures(id: string): Promise<readonly ItemFailureEntry[]>;
  checkJobs(id: string): JobView[];
  pendingSubscriptions?(): Promise<PendingSubscription[]>;
}

export interface CatalogSubscriptionRegistry {
  of(type: string): CatalogSubscriptions | null;
  all(): readonly CatalogSubscriptions[];
}

export class SourceCatalog {
  constructor(
    private readonly sources: SourceRegistry,
    private readonly subscriptions: CatalogSubscriptionRegistry,
    private readonly documents: PublisherCounts,
    private readonly checkSummaries?: (type: string, id: string) => Promise<ActivityCheckSummary[]>,
  ) {}

  async list(type?: string): Promise<SubscriptionList> {
    const all = this.subscriptions.all();
    const collections = type === undefined ? all : all.filter((collection) => collection.type === type);
    const subscribing = this.sources.subscribing;
    const declarations = type === undefined ? subscribing : subscribing.filter((declaration) => declaration.id === type);
    const collected = new Set(this.sources.urlCollecting.map((declaration) => declaration.id));
    const publishers = await this.documents.publishers();
    const [listed, pendingLists] = await Promise.all([
      Promise.all(collections.map(async (collection) => ({ collection, list: await collection.listSubscriptions() }))),
      Promise.all(collections.map((collection) => collection.pendingSubscriptions?.() ?? Promise.resolve([]))),
    ]);
    const subscribed = new Map(listed.map(({ collection, list }) =>
      [collection.type, new Set(list.map((subscription) => subscription.id))]));
    let documentCount = 0;
    let lastCollectedAt: string | null = null;
    for (const { sourceType, publisher, count, latestCollectedAt } of publishers) {
      if (!collected.has(sourceType) || (type !== undefined && sourceType !== type)) continue;
      if (publisher?.id && subscribed.get(sourceType)?.has(publisher.id)) continue;
      documentCount += count;
      if (!lastCollectedAt || latestCollectedAt > lastCollectedAt) lastCollectedAt = latestCollectedAt;
    }
    const subscriptions = listed.flatMap(({ collection, list }) =>
      list.map((subscription) => this.entry(collection.type, subscription)));
    return {
      subscriptions,
      pending: pendingLists.flat(),
      unsubscribed: { documentCount, lastCollectedAt },
      types: declarations.map((declaration) => ({
        type: declaration.id,
        count: subscriptions.filter((subscription) => subscription.type === declaration.id).length,
      })),
    };
  }

  async detail(type: string, id: string): Promise<SubscriptionDetail> {
    const collection = this.subscriptions.of(type);
    if (!collection) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
    const subscription = (await collection.listSubscriptions()).find((candidate) => candidate.id === id);
    if (!subscription) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
    const [documents, failures, summaries] = await Promise.all([
      this.documents.publisherDocuments(type, id),
      collection.itemFailures(id),
      this.checkSummaries?.(type, id),
    ]);
    return {
      subscription: this.entry(type, subscription),
      collection: collectionRecord(this.sources, type, failures, documents, collection.checkJobs(id), summaries),
    };
  }

  private entry(type: string, subscription: Subscription): SubscriptionEntry {
    const kind = this.sources.urlCollection(type)?.kinds.find((candidate) => candidate.capability === 'subscription');
    return { ...subscription, type, kind: kind?.id ?? type, kindLabel: this.sources.subscriptionKindLabel(type) };
  }
}

export function collectionRecord(
  sources: SourceRegistry, type: string, failures: readonly ItemFailureEntry[], documents: readonly DocumentMetadata[], checks: readonly JobView[],
  summaries?: readonly ActivityCheckSummary[],
): SubscriptionCollectionEntry[] {
  const definition = sources.requireSubscribing(type);
  const collection = definition.urlCollection;
  const keyField = collection.subscription.storage.outOfRangeKeyField;
  const entries: SubscriptionCollectionEntry[] = documents.map((document) => ({
    kind: 'collected', at: document.collectedAt, key: document.sourceId, title: document.title, documentId: document.id,
  }));
  const collected = new Set(documents.map((document) => document.sourceId));
  for (const failure of failures) {
    const key = String(failure[keyField]);
    if (collected.has(key)) continue;
    const reason = definition.failureLabels?.[failure.errorCode] ?? '收集失敗';
    const common = {
      at: failure.failedAt, key, title: failure.title, url: failure.url ?? definition.item.urlForKey?.(key) ?? '', errorCode: failure.errorCode, reason,
      attempts: failure.attempts,
    };
    entries.push(failure.skipped
      ? { kind: 'skipped', ...common, skippedBy: collection.classifyFailure({ code: failure.errorCode }) === 'skip' ? 'failure' : 'limit' }
      : { kind: 'failed', ...common, maxAttempts: MAX_CHECK_ATTEMPTS });
  }
  for (const summary of summaries ?? []) {
    if (summary.count === 1) {
      entries.push({
        kind: 'check', at: summary.lastFinishedAt, jobId: summary.jobId, groupId: summary.groupId,
        trigger: summary.trigger, created: summary.created, failed: summary.failed,
        error: summary.severity === 'error' || summary.errorCode
          ? { code: summary.errorCode ?? 'collection_failed', message: summary.message } : null,
      });
    } else entries.push({
      kind: 'check-group', at: summary.lastFinishedAt, firstAt: summary.firstFinishedAt, groupId: summary.groupId,
      trigger: summary.trigger, result: summary.result, count: summary.count,
      ...(summary.errorCode ? { errorCode: summary.errorCode } : {}), message: summary.message,
    });
  }
  for (const job of summaries === undefined ? checks : []) {
    if (!job.finishedAt || (job.state !== 'completed' && job.state !== 'failed')) continue;
    if (job.result?.outcome === 'skipped' && UNLISTED_SKIPS.has(job.result.skipReason)) continue;
    entries.push({
      kind: 'check', at: job.finishedAt, jobId: job.id, trigger: job.scope?.trigger ?? null,
      created: job.progress?.created ?? 0, failed: job.progress?.failed ?? 0,
      error: job.state === 'failed' ? job.error : null,
    });
  }
  return entries
    .sort((left, right) => right.at.localeCompare(left.at) || Number(isCheckRow(right)) - Number(isCheckRow(left)))
    .slice(0, COLLECTION_LIMIT);
}

function isCheckRow(entry: SubscriptionCollectionEntry): boolean {
  return entry.kind === 'check' || entry.kind === 'check-group';
}

export interface TypeSubscriptions {
  subscriptions: readonly Pick<SubscriptionRecord, 'id' | 'title'>[];
  removals?: readonly { id: string; title: string }[];
}

export function documentSources(
  sources: SourceDeclarations,
  publishers: readonly PublisherDocuments[],
  byType: Readonly<Record<string, TypeSubscriptions>>,
): DocumentSources {
  const groups = new Map<string, { count: number; publishers: DocumentSourcePublisher[] }>();
  let total = 0;
  for (const row of publishers) {
    const group = groups.get(row.sourceType) ?? { count: 0, publishers: [] };
    groups.set(row.sourceType, group);
    group.count += row.count;
    total += row.count;
    if (row.publisher) group.publishers.push({ id: row.publisher.id, name: row.publisher.name, count: row.count, subscribed: false, removed: false });
  }
  return {
    total,
    groups: [...groups.entries()].map(([sourceType, { count, publishers: groupPublishers }]) => {
      const declaration = sources.get(sourceType);
      const subscribed = new Map((byType[sourceType]?.subscriptions ?? []).map((record) => [record.id, record]));
      const removals = new Map((byType[sourceType]?.removals ?? []).map((record) => [record.id, record]));
      const unknown = `未知${sources.subscription(sourceType)?.targetNoun ?? '發布者'}`;
      const list = groupPublishers.map((publisher) => {
        const subscription = publisher.id ? subscribed.get(publisher.id) : undefined;
        if (publisher.id === null) return { ...publisher, name: unknown, subscribed: null };
        if (subscription) return { ...publisher, name: subscription.title || publisher.name, subscribed: true };
        const removal = publisher.id ? removals.get(publisher.id) : undefined;
        return removal ? { ...publisher, name: removal.title || publisher.name, removed: true } : publisher;
      }).sort(comparePublishers);
      return {
        sourceType,
        label: declaration?.label ?? sourceType,
        count,
        publishers: list,
      };
    }),
  };
}

function comparePublishers(left: DocumentSourcePublisher, right: DocumentSourcePublisher): number {
  if ((left.id === null) !== (right.id === null)) return left.id === null ? 1 : -1;
  return left.name.localeCompare(right.name, 'zh-Hant') || (left.id ?? '').localeCompare(right.id ?? '');
}
