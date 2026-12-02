import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import type { ActivityCheckSummary } from '../../../shared/activity/activity-types.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { Collector } from '../../../domain/vault/index.js';
import type { PublisherCounts } from '../../../shared/documents/document-vault.js';
import type { JobSubmission, JobView } from '../../../shared/jobs/job-types.js';
import type { ItemPreview, ItemRef, SubscriptionDeclaration } from '../../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type {
  PendingSubscription,
  Subscription,
  SubscriptionPreview,
  SubscriptionRecord,
  SubscriptionSettings,
} from '../../../shared/subscriptions/subscription-types.js';
import { SourceCatalog, recognizeUrl, sourceTypeInfo, type ItemPreviewer, type SourceTypeDeclaration } from '../../../domain/sources/index.js';
import { startChecks } from '../../../domain/subscriptions/index.js';
import { serve } from '../api-route.js';
import type { ActivityAccess } from '../../../shared/activity/activity-types.js';
import { ownedAddress, requestedIntent, requiredUrl } from './addresses.js';
import type { NetworkGuard } from './network.js';
import { singleValues } from './query-params.js';
import type { ScheduleManagement } from './schedule.js';

export interface SubscriptionCollection {
  readonly type: string;
  list(): Promise<SubscriptionRecord[]>;
  listSubscriptions(): Promise<Subscription[]>;
  preview(url: string, cancel?: AbortSignal): Promise<SubscriptionPreview>;
  add(url: string, settings?: Partial<SubscriptionSettings>): Promise<JobSubmission>;
  setEnabled(id: string, enabled: boolean): Promise<{ subscription: SubscriptionRecord; submission: JobSubmission | null }>;
  updateSettings(id: string, patch: Partial<SubscriptionSettings>): Promise<SubscriptionRecord>;
  applySettingsToAll(id: string): Promise<{ updated: number; paused: number }>;
  remove(id: string, options?: { documents?: 'keep' | 'delete' }): Promise<{ documentsKept: number; documentsDeleted: number; documentsFailed: number }>;
  pendingSubscriptions?(): Promise<PendingSubscription[]>;
  listRemovals?(): Promise<Array<{ id: string; title: string }>>;
  checkable(ids: readonly string[]): Promise<SubscriptionRecord[]>;
  startRun(request: { trigger: 'manual'; subscriptionIds?: string[] }): Promise<JobSubmission[]>;
  checkJobs(id: string): JobView[];
}

export interface SubscriptionRouteOptions {
  sources: SourceRegistry;
  subscriptions: readonly SubscriptionCollection[];
  recognizers: readonly SourceTypeDeclaration[];
  previewItem?: ItemPreviewer;
  network: NetworkGuard;
  closing: AbortSignal;
  schedule?: ScheduleManagement;
  collector?: Collector;
  activity?: ActivityAccess;
}

const NO_DOCUMENTS: PublisherCounts = { publishers: async () => [], publisherDocuments: async () => [] };

export function registerSubscriptionRoutes(app: FastifyInstance, options: SubscriptionRouteOptions): void {
  const { sources, subscriptions, recognizers, network, closing } = options;

  const collectionOf = (type: string): { collection: SubscriptionCollection; subscription: SubscriptionDeclaration; targetNoun: string } => {
    const collection = subscriptions.find((candidate) => candidate.type === type);
    const subscription = sources.subscription(type);
    if (!collection || !subscription) throw new CollectorError('subscription_not_found', '找不到這個訂閱。');
    return { collection, subscription, targetNoun: subscription.targetNoun };
  };

  const subscriptionAddress = (url: unknown): { type: string; input: string } & ReturnType<typeof collectionOf> => {
    const { type, input } = ownedAddress(recognizers, requiredUrl(url, '請貼上要訂閱的網址。'), 'subscribe');
    if (!subscriptions.some((candidate) => candidate.type === type)) {
      throw new CollectorError('invalid_subscription', '這個網址不能訂閱。');
    }
    return { type, input, ...collectionOf(type) };
  };

  if (subscriptions.length > 0) {
    serve(app, API_ROUTES.previewSubscription, async (request: FastifyRequest<{ Body: { url?: unknown } }>) => {
      const { collection, input } = subscriptionAddress(request.body?.url);
      network.requireOnline();
      return { preview: await network.confirmingNetwork(() => collection.preview(input, closing)) };
    });

    serve(app, API_ROUTES.subscribe, async (request: FastifyRequest<{ Body: { url?: unknown; settings?: unknown } }>) => {
      const { collection, subscription, input } = subscriptionAddress(request.body?.url);
      const settings = request.body.settings === undefined ? {} : subscription.parseSettingsPatch(request.body.settings, { allowEmpty: true });
      network.requireOnline();
      return await collection.add(input, settings);
    });

    serve(app, API_ROUTES.updateSubscription, async (request: FastifyRequest<{
      Params: { type: string; id: string };
      Body: { enabled?: unknown; settings?: unknown } | null;
    }>) => {
      const { collection, subscription, targetNoun } = collectionOf(request.params.type);
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CollectorError('invalid_request', `${targetNoun}設定必須是 JSON 物件。`);
      const unknown = Object.keys(body).find((key) => key !== 'enabled' && key !== 'settings');
      if (unknown) throw new CollectorError('invalid_request', `不支援的欄位：${unknown}`);
      if (body.enabled === undefined && body.settings === undefined) throw new CollectorError('invalid_request', '請提供 enabled 或 settings。');
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new CollectorError('invalid_request', `${targetNoun}啟用設定無效。`);
      if (typeof body.enabled !== 'boolean') {
        return { subscription: await collection.updateSettings(request.params.id, subscription.parseSettingsPatch(body.settings)), submission: null };
      }
      if (body.settings !== undefined) await collection.updateSettings(request.params.id, subscription.parseSettingsPatch(body.settings));
      const { subscription: record, submission } = await collection.setEnabled(request.params.id, body.enabled);
      return { subscription: record, submission };
    });

    serve(app, API_ROUTES.applySubscriptionSettings, async (request: FastifyRequest<{ Params: { type: string; id: string } }>) =>
      collectionOf(request.params.type).collection.applySettingsToAll(request.params.id));

    serve(app, API_ROUTES.removeSubscription, async (request: FastifyRequest<{ Params: { type: string; id: string }; Querystring: Record<string, unknown> }>) => {
      const { collection } = collectionOf(request.params.type);
      const { documents = 'keep' } = singleValues(request.query);
      if (documents !== 'keep' && documents !== 'delete') throw new CollectorError('invalid_request', 'documents 只接受 keep 或 delete。');
      const { documentsKept, documentsDeleted, documentsFailed } = await collection.remove(request.params.id, { documents });
      return { removed: true, documentsKept, documentsDeleted, documentsFailed };
    });

    serve(app, API_ROUTES.checkSubscriptions, async (request: FastifyRequest<{ Body?: { subscriptions?: unknown } | null }>) => {
      const body = request.body ?? {};
      if (typeof body !== 'object' || Array.isArray(body)) throw new CollectorError('invalid_request', '檢查範圍必須是 JSON 物件。');
      const unknown = Object.keys(body).find((key) => key !== 'subscriptions');
      if (unknown) throw new CollectorError('invalid_request', `不支援的欄位：${unknown}`);
      const listed = body.subscriptions;
      if (listed !== undefined && (!Array.isArray(listed) || listed.length === 0 || !listed.every(isSubscriptionKey))) {
        throw new CollectorError('invalid_request', 'subscriptions 必須是非空的 {type, id} 清單。');
      }
      await network.confirmOnline();
      if (listed === undefined) {
        if (!options.schedule) throw new CollectorError('invalid_request', '沒有可檢查的訂閱。');
        const submissions = await options.schedule.runNow();
        return { submissions };
      }
      const submissions = await startChecks(sources, (type) => collectionOf(type).collection, listed);
      return { submissions };
    });
  }

  serve(app, API_ROUTES.sourceTypes, async () => ({ sourceTypes: sources.list.map(sourceTypeInfo) }));

  if (subscriptions.length > 0) {
    const activity = options.activity;
    const summarize = activity?.summary?.bind(activity);
    const catalog = new SourceCatalog(sources, subscriptions, options.collector ?? NO_DOCUMENTS,
      summarize ? async (type, id) => {
        const summaries: ActivityCheckSummary[] = [];
        let cursor: string | undefined;
        do {
          const page = await summarize({ view: 'summary', sourceType: type, subscriptionId: id, limit: 100, ...(cursor ? { cursor } : {}) });
          summaries.push(...page.entries.filter((entry) => entry.kind === 'check'));
          cursor = page.nextCursor ?? undefined;
        } while (cursor && summaries.length < 30);
        return summaries.slice(0, 30);
      } : undefined);
    const previewSubscription = (type: string, url: string): Promise<SubscriptionPreview> =>
      network.confirmingNetwork(() => collectionOf(type).collection.preview(url, closing));

    const previewItem = async (type: string, ref: ItemRef): Promise<ItemPreview | null> => {
      const preview = options.previewItem;
      return preview ? network.confirmingNetwork(() => preview(type, ref, closing)) : null;
    };

    serve(app, API_ROUTES.recognizeUrl, async (request: FastifyRequest<{ Body: { url?: unknown; intent?: unknown } }>) => {
      if (typeof request.body?.url !== 'string' || request.body.url.trim() === '') {
        throw new CollectorError('invalid_request', '請貼上要加入的網址。');
      }
      const intent = requestedIntent(request.body.intent);
      network.requireOnline();
      return { recognition: await recognizeUrl(request.body.url, recognizers, { previewSubscription, previewItem }, intent) };
    });

    serve(app, API_ROUTES.subscriptions, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
      const query = singleValues(request.query);
      const unknown = Object.keys(query).find((key) => key !== 'type');
      if (unknown) throw new CollectorError('invalid_request', `不支援的查詢參數：${unknown}`);
      if (query.type !== undefined && !subscriptions.some((collection) => collection.type === query.type)) {
        throw new CollectorError('invalid_request', '不支援的 type。');
      }
      return catalog.list(query.type);
    });

    serve(app, API_ROUTES.subscription, async (request: FastifyRequest<{ Params: { type: string; id: string } }>) =>
      catalog.detail(request.params.type, request.params.id));
  }
}

function isSubscriptionKey(value: unknown): value is { type: string; id: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, id } = value as Record<string, unknown>;
  return Object.keys(value).every((key) => key === 'type' || key === 'id')
    && typeof type === 'string' && type.length > 0 && typeof id === 'string' && id.length > 0;
}
