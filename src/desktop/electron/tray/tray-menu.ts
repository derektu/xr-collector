import type { CollectionScheduleView } from '../../../shared/subscriptions/subscription-types.js';
import type { DeviceUpdateStatus } from '../../../shared/api/update-types.js';
import { downloadPercent, updateStepText } from '../../../shared/api/update-step.js';
import type { ActiveJobOverviewEntry, JobOverview } from '../../../shared/jobs/job-types.js';
import type { Change } from '../../../shared/api/changes.js';
import type { AutoPauseNotification } from '../../../shared/api/device-types.js';
import { upcomingTime, upcomingTimeText, type UpcomingTime } from '../../../shared/subscriptions/upcoming-time.js';

const MENU_STALE_AFTER: ReadonlySet<Change['kind']> = new Set(['job', 'pacing', 'connectivity', 'schedule', 'subscription', 'update', 'notifications', 'vault']);

export function menuStaleAfter(changes: readonly Change[]): boolean {
  return changes.some((change) => MENU_STALE_AFTER.has(change.kind));
}

export type TrayIcon = 'attention' | 'offline' | 'collecting' | 'idle' | 'auto_check_off';

export type TrayAction = 'open' | 'check_now' | 'toggle_auto_check' | 'jobs' | 'activity' | 'check_app_update' | 'quit'
  | `subscription:${string}`;

type MenuItem<Label> =
  | { kind: 'status'; label: Label }
  | { kind: 'action'; action: TrayAction; label: Label; checked?: boolean }
  | { kind: 'submenu'; label: Label; items: Array<{ action: TrayAction; label: Label }> }
  | { kind: 'separator' };

export type TrayMenuItem = MenuItem<string>;

export interface TrayMenu {
  icon: TrayIcon;
  updateBadge?: boolean;
  tooltip: string;
  items: TrayMenuItem[];
}

export type RunningActivity = 'collecting' | 'checking' | 'retrying';

export type TrayLabel =
  | { text: 'open' }
  | { text: 'quit' }
  | { text: 'check_now' }
  | { text: 'auto_check' }
  | { text: 'jobs'; failed: number }
  | { text: 'activity' }
  | { text: 'offline' }
  | { text: 'offline_waiting'; waiting: number }
  | { text: 'check_on_reconnect' }
  | { text: 'auto_check_off' }
  | { text: 'running'; activity: RunningActivity; name: string; progress: { done: number; total: number } | null }
  | { text: 'queued'; count: number }
  | { text: 'no_work' }
  | { text: 'next_check'; at: UpcomingTime }
  | { text: 'attention'; count: number }
  | { text: 'subscription'; title: string }
  | { text: 'app_version'; version: string }
  | { text: 'app_update'; phase: DeviceUpdateStatus['phase']; version: string | null; percent: number | null };

export type TrayWork = { state: 'offline' | 'auto_check_off' | 'idle' } | { state: 'collecting'; progress: { done: number; total: number } | null };

export interface TrayTooltip {
  attention: number;
  work: TrayWork | null;
  newVersion: string | null;
}

export interface TrayModel {
  icon: TrayIcon;
  updateBadge?: boolean;
  tooltip: TrayTooltip;
  items: Array<MenuItem<TrayLabel>>;
}

export interface TrayState {
  overview?: JobOverview;
  schedule?: CollectionScheduleView;
  update?: DeviceUpdateStatus;
  actionable?: AutoPauseNotification[];
}

const separator = { kind: 'separator' } as const;
const open = { kind: 'action', action: 'open', label: { text: 'open' } } as const;
const quit = { kind: 'action', action: 'quit', label: { text: 'quit' } } as const;

export function trayMenu(state: TrayState | null, now: Date = new Date()): TrayMenu {
  return trayMenuText(trayModel(state, now));
}

export function trayMenuText(model: TrayModel): TrayMenu {
  const label = (value: TrayLabel) => trayLabelText(value);
  return {
    icon: model.icon,
    tooltip: trayTooltipText(model.tooltip),
    items: model.items.map((item): TrayMenuItem => {
      switch (item.kind) {
        case 'separator': return item;
        case 'status': return { kind: 'status', label: label(item.label) };
        case 'action': return { ...item, label: label(item.label) };
        case 'submenu': return { kind: 'submenu', label: label(item.label), items: item.items.map((child) => ({ action: child.action, label: label(child.label) })) };
      }
    }),
    ...(model.updateBadge ? { updateBadge: true } : {}),
  };
}

export function trayModel(state: TrayState | null, now: Date = new Date()): TrayModel {
  if (!state) return { icon: 'idle', tooltip: { attention: 0, work: null, newVersion: null }, items: [open, separator, quit] };
  const actionable = state.actionable ?? [];
  if (!state.overview || !state.schedule) return withUpdateBadge({
    icon: actionable.length > 0 ? 'attention' : 'idle',
    tooltip: { attention: actionable.length, work: null, newVersion: null },
    items: [open, ...actionableItems(actionable), separator, ...updateItems(state.update), quit],
  }, state.update);
  const { overview, schedule } = state;
  const [current] = overview.running;
  const waiting = overview.running.length + overview.queued.length;
  const offline = schedule.connectivity.state === 'offline';
  const status = offline ? offlineLines(waiting, schedule.enabled) : workLines(overview, schedule, now);
  const operational: TrayIcon = offline ? 'offline' : waiting > 0 ? 'collecting' : schedule.enabled ? 'idle' : 'auto_check_off';
  const icon: TrayIcon = actionable.length > 0 ? 'attention' : operational;
  const shown = actionable.length > 0 || operational !== 'idle';
  return withUpdateBadge({
    icon,
    tooltip: { attention: actionable.length, work: shown ? workOf(operational, current) : null, newVersion: null },
    items: [
      ...status.map((label) => ({ kind: 'status' as const, label })),
      ...actionableItems(actionable),
      separator,
      open,
      { kind: 'action', action: 'check_now', label: { text: 'check_now' } },
      { kind: 'action', action: 'toggle_auto_check', label: { text: 'auto_check' }, checked: schedule.enabled },
      separator,
      { kind: 'action', action: 'jobs', label: { text: 'jobs', failed: overview.failed.length } },
      { kind: 'action', action: 'activity', label: { text: 'activity' } },
      separator,
      ...updateItems(state.update),
      quit,
    ],
  }, state.update);
}

function offlineLines(waiting: number, autoCheck: boolean): TrayLabel[] {
  if (waiting > 0) return [{ text: 'offline' }, { text: 'offline_waiting', waiting }];
  return [{ text: 'offline' }, autoCheck ? { text: 'check_on_reconnect' } : { text: 'auto_check_off' }];
}

function workLines(overview: JobOverview, schedule: CollectionScheduleView, now: Date): TrayLabel[] {
  const [current] = overview.running;
  const lines: TrayLabel[] = [];
  if (current) lines.push(runningLine(current));
  if (overview.queued.length > 0) lines.push({ text: 'queued', count: overview.queued.length });
  if (overview.running.length === 0 && overview.queued.length === 0) {
    lines.push({ text: 'no_work' });
    if (!schedule.enabled) lines.push({ text: 'auto_check_off' });
    else if (schedule.nextCheck) lines.push({ text: 'next_check', at: upcomingTime(schedule.nextCheck.at, now) });
  }
  return lines;
}

function updateTargetVersion(update: DeviceUpdateStatus): string | null {
  switch (update.phase) {
    case 'ready':
    case 'installing':
      return update.ready.version;
    case 'available':
    case 'downloading':
      return update.offer.version;
    case 'checking':
    case 'error':
      return update.offer?.version ?? null;
    case 'idle':
    case 'up_to_date':
      return null;
  }
}

function withUpdateBadge(menu: TrayModel, update: DeviceUpdateStatus | undefined): TrayModel {
  const version = update ? updateTargetVersion(update) : null;
  if (['attention', 'offline'].includes(menu.icon) || !version || version === update?.currentVersion) return menu;
  return { ...menu, updateBadge: true, tooltip: { ...menu.tooltip, newVersion: version } };
}

function actionableItems(actionable: AutoPauseNotification[]): Array<MenuItem<TrayLabel>> {
  if (actionable.length === 0) return [];
  return [{ kind: 'submenu', label: { text: 'attention', count: actionable.length },
    items: actionable.map((event) => ({ action: `subscription:${event.id}` as const, label: { text: 'subscription', title: event.title } })) }];
}

function updateMenuVersion(update: DeviceUpdateStatus): string | null {
  switch (update.phase) {
    case 'available': return update.offer.version;
    case 'ready': return update.ready.version;
    case 'idle':
    case 'up_to_date':
    case 'checking':
    case 'downloading':
    case 'installing':
    case 'error':
      return null;
  }
}

function updateItems(update: DeviceUpdateStatus | undefined): Array<MenuItem<TrayLabel>> {
  if (!update) return [];
  const version = updateMenuVersion(update);
  const percent = update.phase === 'downloading' ? downloadPercent(update.progress) : null;
  return [
    { kind: 'status', label: { text: 'app_version', version: update.currentVersion } },
    { kind: 'action', action: 'check_app_update', label: { text: 'app_update', phase: update.phase, version, percent } },
    separator,
  ];
}

function runningLine(entry: ActiveJobOverviewEntry): TrayLabel {
  const name = entry.title ?? displayAddress(entry.url);
  if (entry.status.state === 'retrying') return { text: 'running', activity: 'retrying', name, progress: null };
  if (entry.progress) return { text: 'running', activity: 'collecting', name, progress: entry.progress };
  if (entry.status.state === 'checking') return { text: 'running', activity: 'checking', name, progress: null };
  return { text: 'running', activity: 'collecting', name, progress: null };
}

function workOf(icon: TrayIcon, current: ActiveJobOverviewEntry | undefined): TrayWork {
  if (icon === 'offline' || icon === 'auto_check_off') return { state: icon };
  if (icon === 'collecting') return { state: 'collecting', progress: current?.progress ?? null };
  return { state: 'idle' };
}

function displayAddress(url: string): string {
  return url.replace(/^https?:\/\//u, '').replace(/^www\./u, '');
}

function progressText(progress: { done: number; total: number } | null): string {
  return progress ? `${progress.done}/${progress.total}` : '';
}

function updatePhaseText(phase: DeviceUpdateStatus['phase'], percent: number | null): string {
  switch (phase) {
    case 'idle':
    case 'up_to_date':
      return '檢查 App 更新';
    case 'checking':
      return 'App 更新：正在檢查';
    case 'error':
      return 'App 更新：錯誤';
    case 'available':
    case 'downloading':
    case 'ready':
    case 'installing':
      return `App 更新：${updateStepText(phase, percent)}`;
  }
}

export function trayLabelText(label: TrayLabel): string {
  switch (label.text) {
    case 'open': return '開啟 XR Collector';
    case 'quit': return '結束 XR Collector';
    case 'check_now': return '立即檢查所有訂閱';
    case 'auto_check': return '自動檢查';
    case 'jobs': return label.failed > 0 ? `工作（${label.failed} 項失敗）` : '工作';
    case 'activity': return '記錄';
    case 'offline': return '目前沒有網路';
    case 'offline_waiting': return `${label.waiting} 項工作等待中，恢復後自動接續`;
    case 'check_on_reconnect': return '恢復後自動檢查';
    case 'auto_check_off': return '自動檢查已關閉';
    case 'running': {
      if (label.activity === 'retrying') return `等待重試：${label.name}`;
      if (label.activity === 'checking') return `正在檢查：${label.name}`;
      return label.progress ? `正在收集：${label.name}　${progressText(label.progress)}` : `正在收集：${label.name}`;
    }
    case 'queued': return `排隊中 ${label.count} 項`;
    case 'no_work': return '沒有進行中的工作';
    case 'next_check': return `下次檢查 ${upcomingTimeText(label.at)}`;
    case 'attention': return `需要處理的訂閱（${label.count}）`;
    case 'subscription': return label.title;
    case 'app_version': return `版本 ${label.version}`;
    case 'app_update': {
      const text = updatePhaseText(label.phase, label.percent);
      return label.version ? `${text} ${label.version}` : text;
    }
  }
}

function workText(work: TrayWork): string {
  switch (work.state) {
    case 'offline': return '沒有網路';
    case 'auto_check_off': return '自動檢查已關閉';
    case 'collecting': return work.progress ? `收集中 ${progressText(work.progress)}` : '收集中';
    case 'idle': return '沒有進行中的工作';
  }
}

export function trayTooltipText(tooltip: TrayTooltip): string {
  const parts = ['XR Collector'];
  if (tooltip.attention > 0) parts.push(`${tooltip.attention} 個訂閱需要處理`);
  if (tooltip.work) parts.push(workText(tooltip.work));
  const text = parts.join('・');
  return tooltip.newVersion ? `${text} · 有新版本 ${tooltip.newVersion}` : text;
}
