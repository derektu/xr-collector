import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import type { JobOverview, JobPage, JobSubmission, JobSummary, JobView } from '../../../shared/jobs/job-types.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type { SourceTypeDeclaration } from '../../../domain/sources/index.js';
import { serve } from '../api-route.js';
import { ownedAddress, requiredUrl } from './addresses.js';
import type { NetworkGuard } from './network.js';
import { isInstant, pagination, requestedStatus, singleValues } from './query-params.js';
import type { SubscriptionRegistry } from './subscriptions.js';

export interface CollectionJobs {
  submitItem(type: string, url: string, documentStatus: DocumentStatus): Promise<JobSubmission>;
  get(id: string): JobView;
  list(query: { state?: 'active' | 'all'; limit?: number; cursor?: string }): JobPage;
  summary(since: string): JobSummary;
  retry(id: string): Promise<JobSubmission>;
  overview(): Promise<JobOverview>;
  dismiss(id: string): Promise<JobView>;
}

export interface JobRouteOptions {
  jobs: CollectionJobs;
  sources: SourceRegistry;
  recognizers: readonly SourceTypeDeclaration[];
  network: NetworkGuard;
  subscriptions?: SubscriptionRegistry;
}

export function registerJobRoutes(app: FastifyInstance, options: JobRouteOptions): void {
  const { jobs, sources, recognizers, network, subscriptions } = options;

  serve(app, API_ROUTES.submitAddress, async (request: FastifyRequest<{ Body: { url?: unknown; status?: unknown } }>) => {
    const { type, input } = ownedAddress(recognizers, requiredUrl(request.body?.url, '請貼上要加入的網址。'));
    const status = itemStatus(request.body?.status);
    network.requireOnline();
    const collection = sources.urlCollectionDefinition(type);
    if (!collection) throw new CollectorError('unsupported_url', '目前還不支援這個網站的網址。');
    const classified = collection.classify(input);
    if (classified.kind === 'item') return await jobs.submitItem(type, classified.ref.url, status);
    const service = subscriptions?.of(type);
    if (!service) throw new CollectorError('invalid_subscription', collection.prompts.subscriptionInputHint);
    return await service.add(classified.url);
  });

  serve(app, API_ROUTES.collectItem, async (request: FastifyRequest<{ Body: { url?: unknown; status?: unknown } }>) => {
    const { type, input } = ownedAddress(recognizers, requiredUrl(request.body?.url, '請貼上要收集的網址。'), 'collect');
    const status = itemStatus(request.body?.status);
    network.requireOnline();
    return await jobs.submitItem(type, input, status);
  });

  serve(app, API_ROUTES.jobs, async (request: FastifyRequest<{ Querystring: { state?: string; limit?: string; cursor?: string } }>) => {
    const { state, cursor } = request.query;
    if (state !== undefined && state !== 'active' && state !== 'all') {
      throw new CollectorError('invalid_request', 'state 只能是 active 或 all。');
    }
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 100)) {
      throw new CollectorError('invalid_request', '分頁位置無效。');
    }
    const { limit } = pagination({ limit: request.query.limit ?? '20' });
    const page = jobs.list({ ...(state ? { state } : {}), limit, ...(cursor ? { cursor } : {}) });
    return page;
  });

  serve(app, API_ROUTES.jobSummary, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    const { since } = singleValues(request.query);
    if (since !== undefined && !isInstant(since)) throw new CollectorError('invalid_request', 'since 必須是 ISO 時間。');
    return { summary: jobs.summary(since ?? new Date(Date.now() - 86_400_000).toISOString()) };
  });

  serve(app, API_ROUTES.jobOverview, async () => ({ overview: await jobs.overview() }));

  serve(app, API_ROUTES.job, async (request: FastifyRequest<{ Params: { id: string } }>) => ({
    job: jobs.get(request.params.id),
  }));

  serve(app, API_ROUTES.retryJob, async (request: FastifyRequest<{ Params: { id: string } }>) => {
    network.requireOnline();
    return await jobs.retry(request.params.id);
  });

  serve(app, API_ROUTES.dismissJob, async (request: FastifyRequest<{ Params: { id: string } }>) => ({
    job: await jobs.dismiss(request.params.id),
  }));
}

function itemStatus(value: unknown): DocumentStatus {
  return value === undefined ? 'published' : requestedStatus(value);
}
