// Broken, device routes drop build-info immutability, accept malformed login-startup or notification payloads,
// mis-map login-startup errors, or fail to report pacing state and Retry-After headers during cooldowns.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pacing } from '../../../../src/domain/pacing/pacing-gate.js';
import type { NotificationState } from '../../../../src/shared/api/device-types.js';
import type { LoginStartupAccess } from '../../../../src/shared/api/login-startup.js';
import type { BuildInfo } from '../../../../src/shared/api/update-types.js';
import type { PacingStatus } from '../../../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { subscriptionCollection, subscriptionRegistry } from '../../../support/subscription-collection.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const BUILD_INFO: BuildInfo = {
  schemaVersion: 1,
  kind: 'packaged',
  version: '0.7.0',
  builtAt: '2026-10-25T09:00:00.000Z',
  commit: '1234567890123456789012345678901234567890',
  buildId: 'fixture-build',
  target: 'darwin-arm64',
  sourceDirty: false,
};

const notificationState = (enabled: boolean): NotificationState => ({
  enabled,
  availability: 'unavailable',
  availabilityMessage: 'desktop only',
  active: [],
});

describe('device routes HTTP contract', () => {
  it('returns an immutable build-info snapshot from GET /api/device/build-info', async () => {
    const source = { ...BUILD_INFO };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, listener: { buildInfo: source } });
    cleanups.push(() => app.close());

    source.version = '9.9.9';
    const response = await app.inject('/api/device/build-info');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ buildInfo: BUILD_INFO });
  });

  it('refuses login-startup changes in Web/dev mode when no desktop adapter is injected', async () => {
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES });
    cleanups.push(() => app.close());

    const read = await app.inject({ method: 'GET', url: '/api/device/login-startup' });
    const write = await app.inject({ method: 'PUT', url: '/api/device/login-startup', payload: { enabled: true } });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ loginStartup: { supported: false, enabled: false, state: 'unavailable' } });
    expect(write.statusCode).toBe(409);
    expect(write.json()).toMatchObject({ error: { code: 'login_startup_unavailable' } });
  });

  it('reads, updates, validates payloads, and maps 409/500 errors for /api/device/login-startup', async () => {
    let enabled = false;
    const update = vi.fn(async (next: boolean) => {
      enabled = next;
      return { supported: true, enabled: next, state: next ? 'enabled' as const : 'disabled' as const, message: 'ok' };
    });
    const loginStartup: LoginStartupAccess = {
      status: async () => ({ supported: true, enabled, state: enabled ? 'enabled' : 'disabled', message: 'ok' }),
      update,
    };
    const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, device: { loginStartup } });
    cleanups.push(() => app.close());

    expect((await app.inject('/api/device/login-startup')).json()).toEqual({
      loginStartup: { supported: true, enabled: false, state: 'disabled', message: 'ok' },
    });
    const changed = await app.inject({ method: 'PUT', url: '/api/device/login-startup', payload: { enabled: true } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({
      loginStartup: { supported: true, enabled: true, state: 'enabled', message: 'ok' },
    });
    expect(update).toHaveBeenCalledWith(true);

    for (const payload of [{}, { enabled: 'true' }, { enabled: true, extra: 1 }, { '': 1 }, { '': 1, enabled: true }]) {
      const rejected = await app.inject({ method: 'PUT', url: '/api/device/login-startup', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(update).toHaveBeenCalledTimes(1);

    for (const [code, expectedStatus] of [['login_startup_requires_approval', 409], ['login_startup_failed', 500]] as const) {
      update.mockRejectedValueOnce(new CollectorError(code, code));
      const failed = await app.inject({ method: 'PUT', url: '/api/device/login-startup', payload: { enabled: false } });
      expect([failed.statusCode, failed.json().error.code], code).toEqual([expectedStatus, code]);
    }
  });

  it('reads, updates, and validates payloads for /api/device/notifications', async () => {
    let enabled = true;
    const update = vi.fn(async (value: boolean) => {
      enabled = value;
      return notificationState(enabled);
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      device: { notifications: { read: async () => notificationState(enabled), update } },
    });
    cleanups.push(() => app.close());

    expect((await app.inject('/api/device/notifications')).json()).toEqual({ notifications: notificationState(true) });
    const changed = await app.inject({ method: 'PUT', url: '/api/device/notifications', payload: { enabled: false } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ notifications: notificationState(false) });
    expect(update).toHaveBeenCalledWith(false);

    for (const payload of [{}, { enabled: 'yes' }, { enabled: true, extra: 1 }, { '': 1 }]) {
      const rejected = await app.inject({ method: 'PUT', url: '/api/device/notifications', payload });
      expect([rejected.statusCode, rejected.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('reports pacing group states and maps rate_limited with retryAt to 503, Retry-After, and retryAt', async () => {
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    let pacingStatus: PacingStatus = {
      state: 'cooldown',
      cooldownUntil: until,
      level: 1,
      waitRangeMs: { min: 4_000, max: 12_000 },
    };
    const gate: Pacing = {
      group: 'youtube',
      status: () => pacingStatus,
      subscribe: () => () => undefined,
      close: async () => undefined,
    };
    const channels = subscriptionCollection('youtube', {
      preview: async () => {
        throw new CollectorError('rate_limited', 'YouTube 暫時限制連線，將於稍後自動繼續。', { retryAt: until });
      },
    });
    const app = await createTestHttpApp({
      sources: PRODUCT_SOURCES,
      vault: { pacing: [gate], subscriptions: subscriptionRegistry([channels]) },
    });
    cleanups.push(() => app.close());

    expect((await app.inject('/api/pacing')).json()).toEqual({
      groups: [{ group: 'youtube', label: 'YouTube', state: 'cooldown', cooldownUntil: until, level: 1, waitRangeMs: { min: 4_000, max: 12_000 } }],
    });

    const preview = await app.inject({
      method: 'POST',
      url: '/api/subscription-previews',
      payload: { url: 'https://www.youtube.com/@LennysPodcast' },
    });
    expect(preview.statusCode).toBe(503);
    expect(preview.json()).toMatchObject({
      error: { code: 'rate_limited', retryAt: until, message: expect.stringContaining('後自動繼續') },
    });
    expect(Number(preview.headers['retry-after'])).toBeGreaterThan(0);

    pacingStatus = { state: 'idle', level: 1, waitRangeMs: { min: 4_000, max: 12_000 } };
    expect((await app.inject('/api/pacing')).json()).toEqual({
      groups: [{ group: 'youtube', label: 'YouTube', state: 'idle', level: 1, waitRangeMs: { min: 4_000, max: 12_000 } }],
    });
  });
});
