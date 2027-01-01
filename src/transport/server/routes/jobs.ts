import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JobManager } from '../../../domain/jobs/index.js';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import type { SourceTypeDeclaration } from '../../../domain/sources/index.js';
import { serve } from '../api-route.js';
import { ownedAddress, requiredUrl } from './addresses.js';
import type { NetworkGuard } from './network.js';
import { allowedQuery, optionalCursor, optionalInstant, pagination, requestedStatus } from './query-params.js';
import type { SubscriptionRegistry } from './subscriptions.js';

const JOB_LIST_PARAMETERS = new Set(['state', 'limit', 'cursor']);
const JOB_SUMMARY_PARAMETERS = new Set(['since']);

export type CollectionJobs = Pick<JobManager, 'submitItem' | 'get' | 'list' | 'summary' | 'retry' | 'overview' | 'dismiss'>;

export interface JobRouteOptions {
  jobs: CollectionJobs;
  sources: SourceRegistry;
  recognizers: readonly SourceTypeDeclaration[];
  network: NetworkGuard;
  subscriptions: SubscriptionRegistry;
}

export function registerJobRoutes(app: FastifyInstance, options: JobRouteOptions): void {
  const { jobs, sources, recognizers, network, subscriptions } = options;

  serve(app, API_ROUTES.submitAddress, async (request: FastifyRequest<{ Body: { url?: unknown; status?: unknown } | undefined }>) => {
    const { type, input } = ownedAddress(recognizers, requiredUrl(request.body?.url, '請貼上要加入的網址。'));
    const status = requestedStatus(request.body?.status, 'published');
    network.requireOnline();
    const collection = sources.urlCollectionDefinition(type);
    if (!collection) throw new CollectorError('unsupported_url', '目前還不支援這個網站的網址。');
    const classified = collection.classify(input);
    if (classified.kind === 'item') return await jobs.submitItem(type, classified.ref.url, status);
    const service = subscriptions.of(type);
    if (!service) throw new CollectorError('invalid_subscription', collection.prompts.subscriptionInputHint);
    return await service.add(classified.url);
  });

  serve(app, API_ROUTES.collectItem, async (request: FastifyRequest<{ Body: { url?: unknown; status?: unknown } | undefined }>) => {
    const { type, input } = ownedAddress(recognizers, requiredUrl(request.body?.url, '請貼上要收集的網址。'), 'collect');
    const status = requestedStatus(request.body?.status, 'published');
    network.requireOnline();
    return await jobs.submitItem(type, input, status);
  });

  serve(app, API_ROUTES.jobs, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    const query = allowedQuery(request.query, JOB_LIST_PARAMETERS);
    const { state } = query;
    if (state !== undefined && state !== 'active' && state !== 'all') {
      throw new CollectorError('invalid_request', 'state 只能是 active 或 all。');
    }
    const cursor = optionalCursor(query.cursor);
    const { limit } = pagination({ limit: query.limit ?? '20' });
    return jobs.list({ ...(state ? { state } : {}), limit, ...(cursor ? { cursor } : {}) });
  });

  serve(app, API_ROUTES.jobSummary, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    const query = allowedQuery(request.query, JOB_SUMMARY_PARAMETERS);
    const since = optionalInstant(query.since, 'since');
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
