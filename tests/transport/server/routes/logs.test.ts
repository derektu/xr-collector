// Broken, device log routes accept malformed query parameters or page-log bodies, fail to forward
// valid reads and 202 page writes, or expose POST /api/device/log when pageLog is omitted.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogPage, LogQuery } from '../../../../src/shared/log/log-types.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('device log HTTP routes', () => {
  it('accepts valid page log writes with 202 and forwards parsed queries to log.read', async () => {
    const base = recordingLog();
    const page: LogPage = {
      records: [{ time: '2026-11-26T01:00:00.000Z', level: 'warn', source: 'page', message: 'Unable to save theme preference', stack: 'at App' }],
      nextCursor: 'cursor-1',
    };
    const read = vi.fn(async (_query: LogQuery) => page);
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: null,
      device: { log: { write: base.write, read }, pageLog: base },
    });
    cleanups.push(() => app.close());

    const write = await app.inject({
      method: 'POST',
      url: '/api/device/log',
      payload: { level: 'warn', message: 'Unable to save theme preference', stack: 'at App' },
    });
    expect(write.statusCode).toBe(202);
    expect(base.records).toEqual([
      { level: 'warn', source: 'page', message: 'Unable to save theme preference', stack: 'at App' },
    ]);

    const response = await app.inject('/api/device/logs?level=warn,error&since=2026-11-26T00:00:00Z&until=2026-11-26T02:00:00Z&limit=10&cursor=cur-0');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(page);
    expect(read).toHaveBeenCalledWith({
      level: ['warn', 'error'],
      since: '2026-11-26T00:00:00Z',
      until: '2026-11-26T02:00:00Z',
      limit: 10,
      cursor: 'cur-0',
    });
  });

  it('answers 404 to POST /api/device/log when pageLog is omitted', async () => {
    const log = recordingLog();
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: null, device: { log } });
    cleanups.push(() => app.close());

    const response = await app.inject({
      method: 'POST',
      url: '/api/device/log',
      payload: { level: 'error', message: 'from an Agent' },
    });
    expect(response.statusCode).toBe(404);
    expect(log.records).toEqual([]);
  });

  it('rejects malformed GET /api/device/logs queries and POST /api/device/log bodies with 400 invalid_request', async () => {
    const base = recordingLog();
    const read = vi.fn(async () => ({ records: [], nextCursor: null }));
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: null,
      device: { log: { write: base.write, read }, pageLog: base },
    });
    cleanups.push(() => app.close());

    for (const query of [
      'level=fatal', 'since=2026-11-26T01:00:00', 'until=yesterday', 'limit=0', 'limit=101',
      'cursor=', 'source=page', '=1', '=1&bogus=2',
    ]) {
      const response = await app.inject(`/api/device/logs?${query}`);
      expect([response.statusCode, response.json().error.code], query).toEqual([400, 'invalid_request']);
    }

    for (const payload of [
      { level: 'info', message: 'x' }, { level: 'warn', message: '' }, { level: 'warn', message: 'x', source: 'jobs' },
      { level: 'warn', message: 'x', stack: 1 }, { '': 1 }, { '': 1, bogus: 2 }, { '': 1, level: 'warn', message: 'x' },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/device/log', payload });
      expect([response.statusCode, response.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }

    expect(read).not.toHaveBeenCalled();
    expect(base.records).toEqual([]);
  });
});
