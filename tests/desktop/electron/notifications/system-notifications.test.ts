// Broken, collection stalls waiting on the OS, a notification failure goes unreported, or a secret reaches the OS.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { protectSecret } from '../../../../src/shared/lib/redact.js';
import type { AutoPauseNotification } from '../../../../src/shared/api/device-types.js';

const created = vi.hoisted(() => [] as Array<{ title: string; body: string; instance: EventEmitter }>);
const showOverride = vi.hoisted(() => ({ current: null as (() => void) | null }));
vi.mock('electron', () => ({
  Notification: class extends EventEmitter {
    static isSupported() { return true; }
    constructor(options: { title: string; body: string }) { super(); created.push({ title: options.title, body: options.body, instance: this }); }
    show() { showOverride.current?.(); }
  },
}));

const { attemptDelivery, ElectronSystemNotifications } = await import('../../../../src/desktop/electron/notifications/system-notifications.js');

describe('system notification delivery (#136)', () => {
  it('does not wait when the OS emits neither show nor failed', () => {
    const notification = Object.assign(new EventEmitter(), { show: vi.fn() });
    const shown = vi.fn();
    const failed = vi.fn();
    expect(() => attemptDelivery(notification, shown, failed)).not.toThrow();
    expect(notification.show).toHaveBeenCalledOnce();
    expect(shown).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it('reports a later failure without changing the synchronous attempt', () => {
    const notification = Object.assign(new EventEmitter(), { show: vi.fn() });
    const failed = vi.fn();
    attemptDelivery(notification, vi.fn(), failed);
    notification.emit('failed', {}, 'blocked');
    expect(failed).toHaveBeenCalledWith('系統通知發送失敗：blocked');
  });
});

describe('secrets in system notifications (#254)', () => {
  const agentToken = 'd'.repeat(64);
  protectSecret(agentToken);

  it('masks secrets in the failure the OS reports', () => {
    const notification = Object.assign(new EventEmitter(), { show: vi.fn() });
    const failed = vi.fn();
    attemptDelivery(notification, vi.fn(), failed);
    notification.emit('failed', {}, `denied ${agentToken} Authorization: Bearer os-bearer`);
    expect(failed).toHaveBeenCalledWith('系統通知發送失敗：denied [已遮蔽] Authorization: [已遮蔽]');
  });

  it('masks secrets in the title and body handed to the OS', async () => {
    const observed: Array<{ title: string; content: string }> = [];
    const adapter = new ElectronSystemNotifications(() => undefined, (notification) => observed.push(notification));
    const event: AutoPauseNotification = {
      id: 'n1', vaultId: 'vault-a', sourceType: 'rss', subscriptionId: 'feed', title: `Feed ${agentToken}`, failureCount: 5,
      error: { code: 'network_error', message: `GET https://feed.test/rss?token=feed-secret agent ${agentToken}` },
      autoPausedAt: '2026-10-28T01:00:00.000Z',
    };
    await adapter.show(event);
    const shown = JSON.stringify([
      { title: created.at(-1)!.title, body: created.at(-1)!.body },
      observed.at(-1),
    ]);
    for (const secret of [agentToken, 'feed-secret']) expect(shown).not.toContain(secret);
    expect(created.at(-1)!.body).toContain('token=[已遮蔽] agent [已遮蔽]');
  });
});

describe('live notification release', () => {
  const sampleEvent = (id: string): AutoPauseNotification => ({
    id, vaultId: 'vault-a', sourceType: 'rss', subscriptionId: 'feed', title: 'Feed', failureCount: 5,
    error: { code: 'network_error', message: 'offline' },
    autoPausedAt: '2026-10-28T01:00:00.000Z',
  });

  it('releases retention listeners on close or failed without affecting a newer notification with the same id', async () => {
    const activated: unknown[] = [];
    const adapter = new ElectronSystemNotifications((target) => activated.push(target));

    await adapter.show(sampleEvent('n-same'));
    const first = created.at(-1)!.instance;
    expect(first.listenerCount('close')).toBe(1);
    expect(first.listenerCount('failed')).toBe(2);

    await adapter.show(sampleEvent('n-same'));
    const second = created.at(-1)!.instance;
    expect(second.listenerCount('close')).toBe(1);
    expect(second.listenerCount('failed')).toBe(2);

    first.emit('close');
    expect(first.listenerCount('close')).toBe(0);
    expect(first.listenerCount('failed')).toBe(1);
    expect(second.listenerCount('close')).toBe(1);
    expect(second.listenerCount('failed')).toBe(2);

    second.emit('failed', {}, 'blocked');
    expect(second.listenerCount('close')).toBe(0);
    expect(second.listenerCount('failed')).toBe(0);
    expect(adapter.availability().state).toBe('failed');
  });

  it('cleans up retention listeners when notification.show throws synchronously', async () => {
    const adapter = new ElectronSystemNotifications(() => undefined);
    showOverride.current = () => { throw new Error('os denied'); };
    try {
      await expect(adapter.show(sampleEvent('n-throw'))).rejects.toThrow('os denied');
    } finally {
      showOverride.current = null;
    }
    const thrown = created.at(-1)!.instance;
    expect(thrown.listenerCount('close')).toBe(0);
    expect(thrown.listenerCount('failed')).toBe(1);
    expect(adapter.availability().state).toBe('failed');
  });
});
