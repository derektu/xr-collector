// Broken, subscription settings saves race out of order, drop failed fields, misreport saved state on partial confirmation, or drop queued edits / emit UI updates after unmount.
import { describe, expect, it, vi } from 'vitest';
import type { SubscriptionBase, SubscriptionSettings } from '../../../../src/shared/subscriptions/subscription-types.js';
import {
  SubscriptionSettingsControl,
  type SubscriptionSettingsPort,
} from '../../../../src/transport/web/sources/subscription-settings-control.js';
import { PRODUCT_DECLARATIONS } from '../../../support/product-sources.js';
import { flushMicrotasks } from '../../../support/wait.js';

const INITIAL: SubscriptionSettings = {
  intervalMinutes: 60,
  backfillDays: 7,
  backfillMaxItems: 30,
  documentStatus: 'published',
};

function mergeSettings(base: SubscriptionSettings, patch: Partial<SubscriptionSettings>): SubscriptionSettings {
  const next: SubscriptionSettings = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function updatedRecord(id: string, settings: SubscriptionSettings): SubscriptionBase {
  return {
    id,
    title: 'Feed One',
    url: 'https://example.test/feed.xml',
    enabled: true,
    addedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    settings,
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    checkFailures: null,
    autoPausedAt: null,
  };
}

interface PendingSave {
  type: string;
  id: string;
  patch: Partial<SubscriptionSettings>;
  resolve(settings?: SubscriptionSettings): void;
  reject(error: Error): void;
}

function createHarness(initial: SubscriptionSettings = INITIAL) {
  let serverSettings: SubscriptionSettings = { ...initial };
  const calls: PendingSave[] = [];
  const onSaved = vi.fn();
  const notifications = vi.fn();
  const port: SubscriptionSettingsPort = {
    fields: (type) => PRODUCT_DECLARATIONS.subscription(type)?.fields ?? [],
    parsePatch: (type, draft) => PRODUCT_DECLARATIONS.subscription(type)?.parseSettingsPatch(draft, { allowEmpty: true }) ?? null,
    save: (type, id, patch) => new Promise<SubscriptionBase>((resolve, reject) => {
      calls.push({
        type,
        id,
        patch,
        resolve: (override) => {
          serverSettings = override ? { ...override } : mergeSettings(serverSettings, patch);
          resolve(updatedRecord(id, { ...serverSettings }));
        },
        reject,
      });
    }),
    onSaved,
  };
  const control = new SubscriptionSettingsControl(port);
  control.subscribe(notifications);
  control.mount();
  control.open('rss', 'rss-1', initial);
  return { control, calls, onSaved, notifications, serverSettings: () => serverSettings };
}

describe('SubscriptionSettingsControl', () => {
  it('sends queued edits strictly in order with incremental patches', async () => {
    const { control, calls, onSaved } = createHarness();

    control.edit({ intervalMinutes: 30 });
    control.edit({ documentStatus: 'draft' });
    await flushMicrotasks();

    expect(calls.map((call) => call.patch)).toEqual([{ intervalMinutes: 30 }]);
    expect(control.snapshot().saving).toEqual({ kind: 'saving' });
    expect(control.snapshot().showSaved).toBe(false);

    calls[0]!.resolve();
    await flushMicrotasks();

    expect(calls.map((call) => call.patch)).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);
    expect(control.snapshot().saving).toEqual({ kind: 'saving' });
    expect(onSaved).toHaveBeenCalledTimes(1);

    calls[1]!.resolve();
    await flushMicrotasks();

    expect(control.snapshot()).toMatchObject({
      shown: { ...INITIAL, intervalMinutes: 30, documentStatus: 'draft' },
      saving: { kind: 'saved' },
      unsaved: false,
      showSaved: true,
    });
    expect(onSaved).toHaveBeenCalledTimes(2);

    control.edit({ documentStatus: 'published' });
    await flushMicrotasks();
    expect(calls[2]?.patch).toEqual({ documentStatus: 'published' });
  });

  it('retains failed edits for the next commit and withholds saved state on partial server confirmation', async () => {
    const { control, calls } = createHarness();

    control.edit({ intervalMinutes: 30 });
    await flushMicrotasks();
    calls[0]!.reject(new Error('network error'));
    await flushMicrotasks();

    expect(control.snapshot()).toMatchObject({
      saving: { kind: 'error', message: 'network error' },
      unsaved: true,
      showSaved: false,
    });

    control.edit({ backfillDays: 2 });
    expect(control.snapshot().saving).toEqual({ kind: 'idle' });
    expect(calls).toHaveLength(1);

    control.commit();
    await flushMicrotasks();
    expect(calls[1]?.patch).toEqual({ intervalMinutes: 30, backfillDays: 2 });

    calls[1]!.resolve({ ...INITIAL, backfillDays: 2 });
    await flushMicrotasks();

    expect(control.snapshot()).toMatchObject({
      shown: { ...INITIAL, intervalMinutes: 30, backfillDays: 2 },
      saving: { kind: 'idle' },
      unsaved: true,
      showSaved: false,
    });

    control.commit();
    await flushMicrotasks();
    expect(calls[2]?.patch).toEqual({ intervalMinutes: 30 });
  });

  it('merges only sent fields on confirmation so concurrent server edits to untouched fields stay untouched', async () => {
    const { control, calls } = createHarness();

    control.edit({ intervalMinutes: 30 });
    await flushMicrotasks();
    calls[0]!.resolve({ ...INITIAL, intervalMinutes: 30, backfillMaxItems: 99 });
    await flushMicrotasks();

    expect(control.snapshot()).toMatchObject({
      shown: { ...INITIAL, intervalMinutes: 30 },
      unsaved: false,
      showSaved: true,
    });

    control.edit({ documentStatus: 'draft' });
    await flushMicrotasks();
    expect(calls[1]?.patch).toEqual({ documentStatus: 'draft' });
  });

  it('clears error without sending a request when a failed edit is reverted and keeps saved state on duplicate commits', async () => {
    const { control, calls } = createHarness();

    control.edit({ intervalMinutes: 30 });
    await flushMicrotasks();
    calls[0]!.reject(new Error('save failed'));
    await flushMicrotasks();
    expect(control.snapshot().saving).toEqual({ kind: 'error', message: 'save failed' });

    control.edit({ intervalMinutes: 60 });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    expect(control.snapshot()).toMatchObject({
      saving: { kind: 'idle' },
      unsaved: false,
      showSaved: false,
    });

    control.edit({ backfillDays: 2 });
    control.commit();
    control.commit();
    await flushMicrotasks();
    calls[1]!.resolve();
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(control.snapshot()).toMatchObject({
      saving: { kind: 'saved' },
      unsaved: false,
      showSaved: true,
    });
  });

  it('finishes sending queued saves after unmount without notifying listeners or calling onSaved', async () => {
    const { control, calls, onSaved, notifications, serverSettings } = createHarness();

    control.edit({ intervalMinutes: 30 });
    control.edit({ documentStatus: 'draft' });
    await flushMicrotasks();
    expect(calls.map((call) => call.patch)).toEqual([{ intervalMinutes: 30 }]);

    control.unmount();
    notifications.mockClear();

    calls[0]!.resolve();
    await flushMicrotasks();

    expect(calls.map((call) => call.patch)).toEqual([{ intervalMinutes: 30 }, { documentStatus: 'draft' }]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();

    calls[1]!.resolve();
    await flushMicrotasks();

    expect(serverSettings()).toMatchObject({ intervalMinutes: 30, documentStatus: 'draft' });
    expect(onSaved).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();
  });

  it('continues working across StrictMode mount-unmount-remount cycles without dropping opened form state', async () => {
    const { control, calls } = createHarness();

    control.unmount();
    control.mount();
    control.open('rss', 'rss-1', INITIAL);

    control.edit({ intervalMinutes: 30 });
    await flushMicrotasks();
    expect(calls.map((call) => call.patch)).toEqual([{ intervalMinutes: 30 }]);

    calls[0]!.resolve();
    await flushMicrotasks();
    expect(control.snapshot()).toMatchObject({
      shown: { ...INITIAL, intervalMinutes: 30 },
      saving: { kind: 'saved' },
      unsaved: false,
      showSaved: true,
    });
  });
});
