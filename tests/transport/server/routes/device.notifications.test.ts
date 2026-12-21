// Broken, the UI and Agents cannot read or change the notification preference without a Vault.
import { describe, expect, it, vi } from 'vitest';
import { createTestHttpApp } from '../../../support/api-routes.js';
import type { NotificationState } from '../../../../src/shared/api/device-types.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';

const state = (enabled: boolean): NotificationState => ({
  enabled, availability: 'unavailable', availabilityMessage: 'desktop only', active: [],
});

describe('device notification API (#136)', () => {
  it('is shared by UI and authorized Agent and validates the one preference', async () => {
    let enabled = true;
    const update = vi.fn(async (value: boolean) => state(enabled = value));
    const access = { sources: PRODUCT_SOURCES, device: { notifications: { read: async () => state(enabled), update } } };
    const ui = await createTestHttpApp(access);
    const app = await createTestHttpApp({ ...access, listener: { agentAuthorize: acceptsBearer('secret') } });
    expect((await ui.inject('/api/device/notifications')).json()).toEqual({ notifications: state(true) });
    expect((await app.inject({ url: '/api/device/notifications', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/device/notifications', headers: { authorization: 'Bearer secret' } })).json()).toEqual({ notifications: state(true) });
    expect((await app.inject({ method: 'PUT', url: '/api/device/notifications', headers: { authorization: 'Bearer secret' }, payload: { enabled: false } })).json())
      .toEqual({ notifications: state(false) });
    expect(update).toHaveBeenCalledWith(false);
    for (const payload of [{}, { enabled: 'yes' }, { enabled: true, extra: 1 }]) {
      expect((await ui.inject({ method: 'PUT', url: '/api/device/notifications', payload })).statusCode).toBe(400);
    }
    await ui.close();
    await app.close();
  });
});
