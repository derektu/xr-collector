import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { findUnknownKey, isRecord } from '../../../shared/lib/records.js';
import { isLogLevel } from '../../../shared/log/log-fields.js';
import type { LogLevel, LogQuery, LogReader, LogWriter } from '../../../shared/log/log-types.js';
import { serve } from '../api-route.js';
import { allowedQuery, optionalCursor, optionalInstant, pagination } from './query-params.js';

const LOG_PARAMETERS = new Set(['level', 'since', 'until', 'limit', 'cursor']);
const PAGE_LOG_FIELDS = new Set(['level', 'message', 'stack']);

export function registerLogRoutes(app: FastifyInstance, log: LogReader): void {
  serve(app, API_ROUTES.logs, async (request: FastifyRequest<{ Querystring: Record<string, unknown> }>) => log.read(logQuery(allowedQuery(request.query, LOG_PARAMETERS))));
}

export function registerPageLogRoute(app: FastifyInstance, log: LogWriter): void {
  serve(app, API_ROUTES.writePageLog, async (request: FastifyRequest<{ Body: unknown }>) => {
    const body: unknown = request.body;
    if (!isRecord(body) || findUnknownKey(body, PAGE_LOG_FIELDS) !== null) {
      throw new CollectorError('invalid_request', '請只提供 level、message 與 stack。');
    }
    const { level, message, stack } = body;
    if (level !== 'warn' && level !== 'error') throw new CollectorError('invalid_request', 'level 只能是 warn 或 error。');
    if (typeof message !== 'string' || message === '') throw new CollectorError('invalid_request', 'message 必須是非空字串。');
    if (stack !== undefined && typeof stack !== 'string') throw new CollectorError('invalid_request', 'stack 必須是字串。');
    log.write({ level, source: 'page', message, ...(stack === undefined ? {} : { stack }) });
    return {};
  });
}

function levels(value: string | undefined): LogLevel[] | undefined {
  if (value === undefined) return undefined;
  const items = value.split(',').map((item) => item.trim());
  if (!items.every(isLogLevel)) throw new CollectorError('invalid_request', 'level 只能是 debug、info、warn、error，以逗號分隔。');
  return items;
}

function logQuery(query: Record<string, string | undefined>): LogQuery {
  const level = levels(query.level);
  const since = optionalInstant(query.since, 'since');
  const until = optionalInstant(query.until, 'until');
  const cursor = optionalCursor(query.cursor);
  const { limit } = pagination({ limit: query.limit ?? '50' });
  return {
    ...(level ? { level } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(cursor ? { cursor } : {}),
    limit,
  };
}
