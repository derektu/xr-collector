// Broken, the tray shows the wrong status, icon or update entry, or stays outdated after a change.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CollectionScheduleView } from '../../../../src/shared/subscriptions/subscription-types.js';
import type { DeviceUpdateStatus, DeviceUpdateStatusBase, UpdateOffer } from '../../../../src/shared/api/update-types.js';
import type { ActiveJobOverviewEntry, FailedJobOverviewEntry, JobOverview } from '../../../../src/shared/jobs/job-types.js';
import { menuStaleAfter, trayModel } from '../../../../src/desktop/electron/tray/tray-menu.js';
import type { TrayModel } from '../../../../src/desktop/electron/tray/tray-menu.js';
import type { AutoPauseNotification } from '../../../../src/shared/api/device-types.js';

const now = new Date('2026-10-24T10:24:00+08:00');
const entry = (overrides: Partial<ActiveJobOverviewEntry>): ActiveJobOverviewEntry => ({
  jobId: 'j', type: 'youtube', role: 'check', title: 'Acquired', url: 'https://www.youtube.com/@acquired', publisher: null,
  progress: null, status: { state: 'queued' }, ...overrides,
});
const failedEntry = (overrides: Partial<FailedJobOverviewEntry> = {}): FailedJobOverviewEntry => ({
  jobId: 'j', type: 'youtube', role: 'item', title: 'Acquired', url: 'https://www.youtube.com/watch?v=dQ8vR2kLm4E', publisher: null,
  error: { code: 'not_found', message: 'gone' }, failedAt: '2026-10-24T09:00:00+08:00', ...overrides,
});
const overview = (overrides: Partial<JobOverview> = {}): JobOverview => ({ running: [], queued: [], failed: [], ...overrides });
type ScheduleOverrides = {
  enabled?: boolean;
  lastCheck?: CollectionScheduleView['lastCheck'];
  nextCheck?: Extract<CollectionScheduleView, { enabled: true }>['nextCheck'];
  connectivity?: CollectionScheduleView['connectivity'];
};
const schedule = (overrides: ScheduleOverrides = {}): CollectionScheduleView => {
  const lastCheck = overrides.lastCheck ?? null;
  const connectivity = overrides.connectivity ?? { state: 'online', checkedAt: null };
  if (overrides.enabled === false) return { enabled: false, lastCheck, connectivity };
  return {
    enabled: true,
    lastCheck,
    connectivity,
    nextCheck: overrides.nextCheck === undefined
      ? { type: 'youtube', subscriptionId: 's', title: 'Acquired', at: '2026-10-24T18:52:00+08:00' }
      : overrides.nextCheck,
  };
};
const updateBase: DeviceUpdateStatusBase = {
  currentVersion: '0.1.0', target: 'darwin-arm64', installerAvailable: true, lastAttempt: null,
  lastCheckAttemptAt: '2026-10-24T00:00:00.000Z', checkedAt: '2026-10-24T00:00:00.000Z', message: '',
};
type UpdateVariant =
  | { phase: 'idle' | 'up_to_date' }
  | { phase: 'checking'; offer: UpdateOffer | null }
  | { phase: 'available'; offer: UpdateOffer }
  | { phase: 'downloading'; offer: UpdateOffer; progress: { transferred: number; total: number; percent: number } }
  | { phase: 'ready'; ready: UpdateOffer; offer?: UpdateOffer | null; checkError?: { code: string; detail: string } | null }
  | { phase: 'installing'; ready: UpdateOffer }
  | { phase: 'error'; error: { code: string; detail: string }; offer?: UpdateOffer | null };
const update = (variant: UpdateVariant = { phase: 'up_to_date' }): DeviceUpdateStatus => {
  if (variant.phase === 'ready') return { ...updateBase, ...variant, offer: variant.offer ?? null, checkError: variant.checkError ?? null };
  if (variant.phase === 'error') return { ...updateBase, ...variant, offer: variant.offer ?? null };
  return { ...updateBase, ...variant };
};

const status = (menu: TrayModel) => menu.items.flatMap((item) => item.kind === 'status' ? [item.label] : []);
const actions = (menu: TrayModel) => menu.items.flatMap((item) => item.kind === 'action' ? [item.action] : []);
const action = (menu: TrayModel, id: string) => menu.items.find((item) => item.kind === 'action' && item.action === id);
const alert = (id: string, title: string): AutoPauseNotification => ({
  id, title, vaultId: 'vault', sourceType: 'youtube', subscriptionId: id, failureCount: 5,
  error: { code: 'network_error', message: 'unreachable' }, autoPausedAt: `2026-10-24T0${id.length}:00:00.000Z`,
});
const offline = { state: 'offline' as const, checkedAt: '2026-10-24T02:20:00.000Z' };
const quiet = { attention: 0, work: null, newVersion: null };

describe('tray menu (#32 T1)', () => {
  const timeZone = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'Asia/Taipei'; });
  afterEach(() => { if (timeZone === undefined) delete process.env.TZ; else process.env.TZ = timeZone; });

  it('offers only opening and quitting while the App\'s state cannot be read', () => {
    const menu = trayModel(null, now);
    expect(menu).toMatchObject({ icon: 'idle', tooltip: quiet });
    expect(status(menu)).toEqual([]);
    expect(actions(menu)).toEqual(['open', 'quit']);
  });

  it('shows when the next check runs while idle, today, tomorrow or later', () => {
    const menu = trayModel({ overview: overview(), schedule: schedule() }, now);
    expect(menu).toMatchObject({ icon: 'idle', tooltip: quiet });
    expect(status(menu)).toEqual([{ text: 'no_work' }, { text: 'next_check', at: { day: 'today', time: '18:52' } }]);
    expect(actions(menu)).toEqual(['open', 'check_now', 'toggle_auto_check', 'jobs', 'activity', 'quit']);
    expect(action(menu, 'toggle_auto_check')).toMatchObject({ checked: true });
    const at = (value: string) => status(trayModel({ overview: overview(), schedule: schedule({ nextCheck: { type: 'youtube', subscriptionId: 's', title: 'A', at: value } }) }, now))[1];
    expect(at('2026-10-24T09:00:00+08:00')).toEqual({ text: 'next_check', at: { day: 'today', time: '09:00' } });
    expect(at('2026-10-25T08:00:00+08:00')).toEqual({ text: 'next_check', at: { day: 'tomorrow', time: '08:00' } });
    expect(at('2026-10-26T08:00:00+08:00')).toEqual({ text: 'next_check', at: { day: 'later', date: '10-26', time: '08:00' } });
    expect(status(trayModel({ overview: overview(), schedule: schedule({ nextCheck: null }) }, now))).toEqual([{ text: 'no_work' }]);
  });

  it('says automatic checks are off, with its own icon and an unchecked switch', () => {
    const menu = trayModel({ overview: overview(), schedule: schedule({ enabled: false }) }, now);
    expect(menu).toMatchObject({ icon: 'auto_check_off', tooltip: { attention: 0, work: { state: 'auto_check_off' } } });
    expect(status(menu)).toEqual([{ text: 'no_work' }, { text: 'auto_check_off' }]);
    expect(action(menu, 'toggle_auto_check')).toMatchObject({ checked: false });
  });

  it('names the running work with its progress, and counts the queue', () => {
    const running = entry({ progress: { done: 3, total: 10 }, status: { state: 'downloading' } });
    const menu = trayModel({ overview: overview({ running: [running], queued: [entry({}), entry({})] }), schedule: schedule({ enabled: false }) }, now);
    expect(menu).toMatchObject({ icon: 'collecting', tooltip: { work: { state: 'collecting', progress: { done: 3, total: 10 } } } });
    expect(status(menu)).toEqual([
      { text: 'running', activity: 'collecting', name: running.title, progress: { done: 3, total: 10 } },
      { text: 'queued', count: 2 },
    ]);
  });

  it('describes a check that is listing, work waiting for a retry, untitled work, and work that only waits', () => {
    const line = (running: ActiveJobOverviewEntry[], queued: ActiveJobOverviewEntry[] = []) => status(trayModel({ overview: overview({ running, queued }), schedule: schedule() }, now));
    expect(line([entry({ status: { state: 'checking' } })])).toEqual([{ text: 'running', activity: 'checking', name: 'Acquired', progress: null }]);
    expect(line([entry({ status: { state: 'checking' }, progress: { done: 1, total: 2 } })])).toEqual([{ text: 'running', activity: 'collecting', name: 'Acquired', progress: { done: 1, total: 2 } }]);
    expect(line([entry({ status: { state: 'retrying', at: '2026-10-24T10:30:00+08:00', cause: { reason: 'rate_limited' } }, progress: { done: 1, total: 2 } })]))
      .toEqual([{ text: 'running', activity: 'retrying', name: 'Acquired', progress: null }]);
    expect(line([entry({ role: 'item', title: null, url: 'https://www.youtube.com/watch?v=dQ8vR2kLm4E', status: { state: 'downloading' } })]))
      .toEqual([{ text: 'running', activity: 'collecting', name: 'youtube.com/watch?v=dQ8vR2kLm4E', progress: null }]);
    const queuedOnly = trayModel({ overview: overview({ queued: [entry({})] }), schedule: schedule() }, now);
    expect(queuedOnly).toMatchObject({ icon: 'collecting', tooltip: { work: { state: 'collecting', progress: null } } });
    expect(status(queuedOnly)).toEqual([{ text: 'queued', count: 1 }]);
  });

  it('shows the offline icon and says what resumes once the network is back (#128, #179)', () => {
    const idle = trayModel({ overview: overview(), schedule: schedule({ connectivity: offline }) }, now);
    expect(idle).toMatchObject({ icon: 'offline', tooltip: { work: { state: 'offline' } } });
    expect(status(idle)).toEqual([{ text: 'offline' }, { text: 'check_on_reconnect' }]);
    const off = trayModel({ overview: overview(), schedule: schedule({ enabled: false, connectivity: offline }) }, now);
    expect(off).toMatchObject({ icon: 'offline', tooltip: { work: { state: 'offline' } } });
    expect(status(off)).toEqual([{ text: 'offline' }, { text: 'auto_check_off' }]);
    const running = entry({ progress: { done: 3, total: 10 }, status: { state: 'downloading' } });
    const waiting = trayModel({ overview: overview({ running: [running], queued: [entry({}), entry({})] }), schedule: schedule({ connectivity: offline }) }, now);
    expect(waiting).toMatchObject({ icon: 'offline', tooltip: { work: { state: 'offline' } } });
    expect(status(waiting)).toEqual([{ text: 'offline' }, { text: 'offline_waiting', waiting: 3 }]);
    expect(actions(waiting)).toContain('check_now');
    const back = trayModel({ overview: overview({ running: [running], queued: [entry({}), entry({})] }), schedule: schedule() }, now);
    expect(back).toMatchObject({ icon: 'collecting', tooltip: { work: { state: 'collecting', progress: { done: 3, total: 10 } } } });
    expect(status(back)).toEqual([{ text: 'running', activity: 'collecting', name: 'Acquired', progress: { done: 3, total: 10 } }, { text: 'queued', count: 2 }]);
  });

  it('ranks offline below attention and above an available update, without an update badge (#179)', () => {
    const offered = update({ phase: 'available', offer: { version: '0.1.1' } });
    const withAttention = trayModel({ overview: overview({ queued: [entry({})] }), schedule: schedule({ connectivity: offline }), actionable: [alert('a', 'A')], update: offered }, now);
    expect(withAttention).toMatchObject({ icon: 'attention', tooltip: { attention: 1, work: { state: 'offline' }, newVersion: null } });
    expect(withAttention.updateBadge).toBeUndefined();
    expect(status(withAttention).slice(0, 2)).toEqual([{ text: 'offline' }, { text: 'offline_waiting', waiting: 1 }]);
    const withUpdate = trayModel({ overview: overview(), schedule: schedule({ connectivity: offline }), update: offered }, now);
    expect(withUpdate).toMatchObject({ icon: 'offline', tooltip: { work: { state: 'offline' }, newVersion: null } });
    expect(withUpdate.updateBadge).toBeUndefined();
    expect(action(withUpdate, 'check_app_update')).toMatchObject({ label: { text: 'app_update', phase: 'available', version: '0.1.1' } });
  });

  it('counts failed work on the jobs item', () => {
    const failed = failedEntry();
    const menu = trayModel({ overview: overview({ failed: [failed, failed] }), schedule: schedule() }, now);
    expect(action(menu, 'jobs')).toMatchObject({ label: { text: 'jobs', failed: 2 } });
    expect(action(trayModel({ overview: overview(), schedule: schedule() }, now), 'jobs')).toMatchObject({ label: { text: 'jobs', failed: 0 } });
    expect(menu.icon).toBe('idle');
  });

  it('keeps each work-state icon while adding a persistent update shape and menu entry', () => {
    const available = update({ phase: 'available', offer: { version: '0.1.1' } });
    const cases = [
      { overview: overview(), schedule: schedule(), icon: 'idle' },
      { overview: overview({ running: [entry({ status: { state: 'downloading' } })] }), schedule: schedule(), icon: 'collecting' },
      { overview: overview(), schedule: schedule({ enabled: false }), icon: 'auto_check_off' },
    ] as const;
    for (const state of cases) {
      const menu = trayModel({ ...state, update: available }, now);
      expect(menu.icon).toBe(state.icon);
      expect(menu.updateBadge).toBe(true);
      expect(menu.tooltip.newVersion).toBe('0.1.1');
      expect(action(menu, 'check_app_update')).toMatchObject({ label: { text: 'app_update', phase: 'available', version: '0.1.1' } });
      expect(actions(menu).at(-1)).toBe('quit');
    }
    expect(trayModel({ update: available }, now).updateBadge).toBe(true);
    expect(trayModel({ update: update() }, now).updateBadge).toBeUndefined();
    expect(trayModel({ update: update({ phase: 'ready', ready: { version: '0.1.0' } }) }, now).updateBadge).toBeUndefined();
  });

  it('puts App version and its distinct update action immediately before Quit', () => {
    const menu = trayModel({ overview: overview(), schedule: schedule(), update: update() }, now);
    expect(status(menu).at(-1)).toEqual({ text: 'app_version', version: '0.1.0' });
    expect(actions(menu).slice(-2)).toEqual(['check_app_update', 'quit']);
    expect(actions(trayModel({ update: update() }, now))).toEqual(['open', 'check_app_update', 'quit']);
  });

  it('describes each active App update phase without starting another check', () => {
    const label = (value: UpdateVariant) => action(trayModel({ update: update(value) }, now), 'check_app_update');
    const offer: UpdateOffer = { version: '0.1.1' };
    const progress = { transferred: 62, total: 100, percent: 62 };
    expect(label({ phase: 'downloading', offer, progress })).toMatchObject({ label: { phase: 'downloading', version: null, percent: 62 } });
    expect(label({ phase: 'downloading', offer, progress: { transferred: 0, total: 0, percent: 0 } })).toMatchObject({ label: { phase: 'downloading', percent: null } });
    expect(label({ phase: 'ready', ready: offer })).toMatchObject({ label: { phase: 'ready', version: '0.1.1', percent: null } });
    expect(label({ phase: 'available', offer })).toMatchObject({ label: { phase: 'available', version: '0.1.1' } });
    expect(label({ phase: 'installing', ready: offer })).toMatchObject({ label: { phase: 'installing', version: null, percent: null } });
    expect(label({ phase: 'error', error: { code: 'update_failed', detail: 'failed' } })).toMatchObject({ label: { phase: 'error' } });
  });

  it('shows 0→1→2→1→0 actionable subscriptions and attention overrides operational icons and the update badge (#136)', () => {
    const make = (actionable: AutoPauseNotification[], overrides: Parameters<typeof overview>[0] = {}, enabled = true) =>
      trayModel({ overview: overview(overrides), schedule: schedule({ enabled }), actionable }, now);
    expect(make([]).items.some((item) => item.kind === 'submenu')).toBe(false);
    const one = make([alert('a', 'A')], {}, false);
    expect(one.icon).toBe('attention');
    expect(one.tooltip).toEqual({ attention: 1, work: { state: 'auto_check_off' }, newVersion: null });
    expect(one.items).toContainEqual({ kind: 'submenu', label: { text: 'attention', count: 1 }, items: [{ action: 'subscription:a', label: { text: 'subscription', title: 'A' } }] });
    const busy = entry({ progress: { done: 3, total: 10 }, status: { state: 'downloading' } });
    const two = make([alert('a', 'A'), alert('bb', 'B')], { running: [busy] });
    expect(two.icon).toBe('attention');
    expect(two.tooltip).toEqual({ attention: 2, work: { state: 'collecting', progress: { done: 3, total: 10 } }, newVersion: null });
    expect(two.items).toContainEqual(expect.objectContaining({ kind: 'submenu', label: { text: 'attention', count: 2 } }));
    expect(make([]).icon).toBe('idle');
    const offered = update({ phase: 'available', offer: { version: '0.1.1' } });
    const attentionWithUpdate = trayModel({ overview: overview(), schedule: schedule(), actionable: [alert('a', 'A')], update: offered }, now);
    expect(attentionWithUpdate.icon).toBe('attention');
    expect(attentionWithUpdate.updateBadge).toBeUndefined();
    expect(actions(attentionWithUpdate)).toContain('check_app_update');
  });

  it('counts subscriptions that need attention while the Vault\'s work is unknown', () => {
    expect(trayModel({ actionable: [alert('a', 'A'), alert('b', 'B')] }, now)).toMatchObject({ icon: 'attention', tooltip: { attention: 2, work: null } });
  });

  it('names idle work in the tooltip only beside subscriptions that need attention', () => {
    const idle = { overview: overview(), schedule: schedule() };
    expect(trayModel(idle, now).tooltip).toEqual(quiet);
    expect(trayModel({ ...idle, actionable: [alert('a', 'A')] }, now).tooltip).toEqual({ attention: 1, work: { state: 'idle' }, newVersion: null });
  });
});

describe('tray menu refresh', () => {
  it('reads again after changes to what the menu shows, not after document, search or activity changes', () => {
    expect(menuStaleAfter([{ kind: 'job', id: 'j', parentId: null, state: 'running' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'connectivity' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'pacing', group: 'youtube' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'subscription', type: 'rss', id: 's' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'schedule' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'update' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'notifications' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'vault', scope: 'contents' }])).toBe(true);
    expect(menuStaleAfter([{ kind: 'document', id: 'd' }, { kind: 'search' }, { kind: 'activity' }])).toBe(false);
  });
});
