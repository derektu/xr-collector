import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { ActivityAccess, ActivityQuery, EventSeverity } from '../../../shared/activity/activity-types.js';
import { isEventSeverity } from '../../../shared/activity/event-catalog.js';
import { serve } from '../api-route.js';
import { allowedQuery, optionalCursor, optionalInstant, pagination } from './query-params.js';

export function registerActivityRoutes(app: FastifyInstance, activity: ActivityAccess): void {
  serve(app, API_ROUTES.activity, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    const query = activityQuery(allowedQuery(request.query, ACTIVITY_PARAMETERS));
    return query.view === 'summary' && !query.jobId
      ? activity.summary(query) : activity.query({ ...query, view: 'raw' });
  });
  serve(app, API_ROUTES.activityGroup, async (request: FastifyRequest<{ Params: { groupId: string }; Querystring: Record<string, unknown> }>) => {
    const query = allowedQuery(request.query, ACTIVITY_GROUP_PARAMETERS);
    const { limit } = pagination({ limit: query.limit ?? '50' });
    const cursor = optionalCursor(query.cursor);
    const severity = parseSeverity(query.severity);
    return activity.group(request.params.groupId, limit, cursor, severity);
  });
}

const ACTIVITY_PARAMETERS = new Set(['view', 'severity', 'eventType', 'jobId', 'subscriptionId', 'sourceType', 'since', 'until', 'limit', 'cursor']);
const ACTIVITY_GROUP_PARAMETERS = new Set(['limit', 'cursor', 'severity']);

function list(value: string | undefined): string[] | undefined {
  return value?.split(',').map((item) => item.trim()).filter(Boolean);
}

function parseSeverity(value: string | undefined): EventSeverity[] | undefined {
  const severity = list(value);
  if (!severity) return undefined;
  if (severity.length === 0 || !severity.every(isEventSeverity)) {
    throw new CollectorError('invalid_request', 'severity 只能是 debug、info、warning、error，以逗號分隔。');
  }
  return severity;
}

function activityQuery(query: Record<string, string | undefined>): ActivityQuery {
  const view = query.view;
  if (view !== undefined && view !== 'raw' && view !== 'summary') {
    throw new CollectorError('invalid_request', 'view 只能是 raw 或 summary。');
  }
  const severity = parseSeverity(query.severity);
  const eventType = list(query.eventType);
  if (eventType && (eventType.length === 0 || !eventType.every((value) => /^[a-z_.]{1,60}$/u.test(value)))) {
    throw new CollectorError('invalid_request', 'eventType 格式無效。');
  }
  for (const key of ['jobId', 'subscriptionId', 'sourceType'] as const) {
    const value = query[key];
    if (value !== undefined && (value === '' || value.length > 200)) throw new CollectorError('invalid_request', `${key} 長度須在 1 到 200 之間。`);
  }
  const since = optionalInstant(query.since, 'since');
  const until = optionalInstant(query.until, 'until');
  const cursor = optionalCursor(query.cursor);
  const { limit } = pagination({ limit: query.limit ?? '50' });
  return {
    ...(view ? { view } : {}),
    ...(severity ? { severity } : {}),
    ...(eventType ? { eventType } : {}),
    ...(query.jobId ? { jobId: query.jobId } : {}),
    ...(query.subscriptionId ? { subscriptionId: query.subscriptionId } : {}),
    ...(query.sourceType ? { sourceType: query.sourceType } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(cursor ? { cursor } : {}),
    limit,
  };
}
