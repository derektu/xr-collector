import { EVENT_SEVERITIES, type EventType } from '../../../shared/activity/event-catalog.js';
import { localClock, localMonthDay, pad2 } from '../../../shared/lib/date-format.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type { ActivityCheckResult, ActivityQuery, ActivitySummaryEntry, EventSeverity, JobEvent } from '../../../shared/activity/activity-types.js';
import type { JobError, JobPhase, JobState, JobView } from '../../../shared/jobs/job-types.js';
import { jobKind, jobKindLabel, jobTitle } from '../jobs/job-presentation.js';
import { isOneOf } from '../../../shared/lib/guards.js';
import { failureLabel, itemCount, itemNoun } from '../sources/subscription-presentation.js';

export const RECORD_TYPES = ['all', 'documents'] as const;
export const RANGES = ['today', '7d', '30d'] as const;

export type ActivityRecordType = (typeof RECORD_TYPES)[number];
export type ActivityRange = (typeof RANGES)[number];

export interface ActivityViewState {
  mode: 'summary' | 'raw';
  recordType: ActivityRecordType;
  minLevel: EventSeverity;
  subscriptionId: string | null;
  range: ActivityRange;
  jobId: string | null;
  group: string | null;
  returnTo: string | null;
}

const RECORD_TYPE_LABELS: Record<ActivityRecordType, string> = { all: '全部', documents: '新增文件' };
const MIN_LEVEL_LABELS: Record<EventSeverity, string> = {
  debug: 'DEBUG 以上', info: 'INFO 以上', warning: 'WARN 以上', error: 'ERROR',
};
const RANGE_LABELS: Record<ActivityRange, string> = { today: '今天', '7d': '最近 7 天', '30d': '30 天內' };

export const RECORD_TYPE_OPTIONS: Array<{ value: ActivityRecordType; label: string }> =
  RECORD_TYPES.map((value) => ({ value, label: RECORD_TYPE_LABELS[value] }));
export const MIN_LEVEL_OPTIONS: Array<{ value: EventSeverity; label: string }> =
  EVENT_SEVERITIES.map((value) => ({ value, label: MIN_LEVEL_LABELS[value] }));
export const RANGE_OPTIONS: Array<{ value: ActivityRange; label: string }> =
  RANGES.map((value) => ({ value, label: RANGE_LABELS[value] }));

export function parseActivityState(search: string): ActivityViewState {
  const parameters = new URLSearchParams(search);
  const recordType = parameters.get('type');
  const minLevel = parameters.get('minLevel');
  const range = parameters.get('range');
  return {
    mode: parameters.get('mode') === 'raw' ? 'raw' : 'summary',
    recordType: isOneOf(recordType, RECORD_TYPES) ? recordType : 'all',
    minLevel: isOneOf(minLevel, EVENT_SEVERITIES) ? minLevel : 'info',
    subscriptionId: parameters.get('source') || null,
    range: isOneOf(range, RANGES) ? range : '30d',
    jobId: parameters.get('job') || null,
    group: parameters.get('group') || null,
    returnTo: parameters.get('return') || null,
  };
}

export function activityStateSearch(state: ActivityViewState): string {
  const parameters = new URLSearchParams();
  if (state.mode === 'raw') parameters.set('mode', 'raw');
  if (state.recordType !== 'all') parameters.set('type', state.recordType);
  if (state.minLevel !== 'info') parameters.set('minLevel', state.minLevel);
  if (state.subscriptionId) parameters.set('source', state.subscriptionId);
  if (state.range !== '30d') parameters.set('range', state.range);
  if (state.jobId) parameters.set('job', state.jobId);
  if (state.group) parameters.set('group', state.group);
  if (state.returnTo) parameters.set('return', state.returnTo);
  const search = parameters.toString();
  return search ? `?${search}` : '';
}

export function localDayStart(now: Date, daysBack = 0): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
}

const DOCUMENT_EVENTS: readonly EventType[] = ['document.saved'];

export function severityAtLeast(minLevel: EventSeverity): readonly EventSeverity[] {
  return EVENT_SEVERITIES.slice(EVENT_SEVERITIES.indexOf(minLevel));
}

export function activityQuery(state: ActivityViewState, now: Date): ActivityQuery {
  const query: ActivityQuery = {};
  query.severity = [...severityAtLeast(state.minLevel)];
  if (state.recordType === 'documents') query.eventType = [...DOCUMENT_EVENTS];
  if (state.subscriptionId) query.subscriptionId = state.subscriptionId;
  if (state.jobId) query.jobId = state.jobId;
  if (state.range === 'today') query.since = localDayStart(now).toISOString();
  if (state.range === '7d') query.since = localDayStart(now, 6).toISOString();
  return query;
}

export type EventLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const EVENT_LEVELS: Record<EventSeverity, EventLevel> = {
  debug: 'DEBUG',
  info: 'INFO',
  warning: 'WARN',
  error: 'ERROR',
};

export function eventLevel(event: Pick<JobEvent, 'severity'>): EventLevel {
  return EVENT_LEVELS[event.severity];
}

export type EventLine =
  | { line: 'accepted' | 'started'; source: string | null; subscriptionRequest: boolean }
  | { line: 'document_saved' | 'subscribed'; source: string | null }
  | { line: 'subscription_added'; source: string | null }
  | { line: 'collected'; source: string | null; collected: Collected }
  | { line: 'failed' | 'completed' | 'message'; source: string | null; message: string };

export type Collected =
  | { result: 'stored'; indexed: boolean }
  | { result: 'nothing_new' }
  | { result: 'counts'; created: number; existing: number; skipped: number; failed: number };

type LineEvent = Pick<JobEvent, 'sourceTitle' | 'eventType' | 'message' | 'jobRole' | 'outcome' | 'check' | 'indexed' | 'namesSource'>;

function collected(event: LineEvent): Collected | null {
  if (event.jobRole === 'item') return event.outcome === 'created' ? { result: 'stored', indexed: event.indexed !== false } : null;
  if (event.jobRole !== 'check' || !event.check || event.outcome === undefined || event.outcome === 'skipped') return null;
  if (event.outcome === 'empty') return { result: 'nothing_new' };
  const { created, existing, skipped, failed } = event.check;
  return { result: 'counts', created, existing, skipped, failed };
}

export function eventLine(event: LineEvent): EventLine {
  const source = event.sourceTitle || null;
  const subscriptionRequest = event.jobRole === 'add';
  if (event.eventType === 'job.accepted') return { line: 'accepted', source, subscriptionRequest };
  if (event.eventType === 'job.started') return { line: 'started', source, subscriptionRequest };
  if (event.eventType === 'document.saved') return { line: 'document_saved', source };
  if (event.eventType === 'subscription.added') return { line: 'subscription_added', source };
  if (event.eventType === 'job.failed') return { line: 'failed', source, message: event.message };
  if (event.eventType === 'job.completed') {
    if (subscriptionRequest) return { line: 'subscribed', source };
    const result = collected(event);
    return result ? { line: 'collected', source, collected: result } : { line: 'completed', source, message: event.message };
  }
  return { line: 'message', source: event.namesSource ? null : source, message: event.message };
}

export interface CollectionCounts {
  created?: number;
  existing?: number;
  skipped?: number;
  failed?: number;
}

function collectionCountsText(
  declarations: SourceDeclarations,
  sourceType: string | undefined,
  counts: CollectionCounts,
): string {
  const parts = [
    ...(counts.created ? [`新增 ${itemCount(declarations, sourceType, counts.created)}`] : []),
    ...(counts.existing ? [`已存在 ${itemCount(declarations, sourceType, counts.existing)}`] : []),
    ...(counts.skipped ? [`略過 ${itemCount(declarations, sourceType, counts.skipped)}`] : []),
    ...(counts.failed ? [`失敗 ${itemCount(declarations, sourceType, counts.failed)}`] : []),
  ];
  return parts.join('・');
}

interface CheckTitleInput {
  sourceType: string;
  result: ActivityCheckResult;
  count?: number;
  counts?: CollectionCounts;
  failed?: boolean;
  errorCode?: string | null;
  message: string;
}

export function checkTitle(declarations: SourceDeclarations, input: CheckTitleInput): string {
  const base = checkBaseTitle(declarations, input);
  return input.count !== undefined && input.count > 1 ? `${base}・${input.count} 次` : base;
}

function checkBaseTitle(declarations: SourceDeclarations, input: CheckTitleInput): string {
  switch (input.result) {
    case 'empty':
      return `完成檢查：沒有新${itemNoun(declarations, input.sourceType)}`;
    case 'network_error':
      return '發生錯誤：網路錯誤';
    case 'other': {
      if (input.failed) {
        const label = input.errorCode
          ? failureLabel(declarations, input.sourceType, { code: input.errorCode, message: input.message })
          : input.message;
        return `發生錯誤：${label}`;
      }
      if (input.counts) {
        const summary = collectionCountsText(declarations, input.sourceType, input.counts);
        return summary ? `完成收集：${summary}` : '完成收集';
      }
      return input.message ? `完成收集：${input.message}` : '完成收集';
    }
  }
}

function collectedText(declarations: SourceDeclarations, sourceType: string | undefined, result: Collected): string {
  if (result.result === 'stored') return result.indexed ? '。' : '，搜尋更新失敗。';
  if (result.result === 'nothing_new') return `，沒有新${itemNoun(declarations, sourceType) || '項目'}。`;
  const summary = collectionCountsText(declarations, sourceType, result);
  return summary ? `：${summary}。` : '。';
}

export function eventText(declarations: SourceDeclarations, event: LineEvent & Pick<JobEvent, 'sourceType'>): string {
  const line = eventLine(event);
  const prefix = line.source ? `${line.source}：` : '';
  switch (line.line) {
    case 'accepted': return line.subscriptionRequest ? `${prefix}訂閱請求已排入佇列。` : `${prefix}加入收集佇列。`;
    case 'started': return line.subscriptionRequest ? `${prefix}開始新增訂閱。` : `${prefix}開始收集。`;
    case 'document_saved': return `${prefix}已新增文件。`;
    case 'subscription_added': return `新增訂閱${line.source ? `：${line.source}` : ''}。`;
    case 'failed': return `${prefix}發生錯誤：${line.message}`;
    case 'subscribed': return `${prefix}已新增訂閱。`;
    case 'collected': return `${prefix}完成收集${collectedText(declarations, event.sourceType, line.collected)}`;
    case 'completed': return `${prefix}${line.message}`;
    case 'message': return `${prefix}${line.message}`;
  }
}

export function logTime(value: string): string {
  const date = new Date(value);
  return `${localMonthDay(date)} ${localClock(date)}:${pad2(date.getSeconds())}`;
}

export function summaryRange(first: string, last: string): string {
  if (first === last) return logTime(last);
  return `${logTime(first)}–${logTime(last)}`;
}

export function jobBadge(declarations: SourceDeclarations, job: JobView): string {
  return jobKind(declarations, job).kind === 'item' ? '單篇' : jobKindLabel(declarations, job);
}

export interface Diagnostics {
  id: string;
  kind: string;
  url: string;
  state: JobState;
  phase: JobPhase | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: JobError | null;
  retry: { attempts: number; maxAttempts: number } | null;
  resumedCount: number | null;
  retryOf: string | null;
  retriedBy: string | null;
  events: Array<{ timestamp: string; level: EventLevel; eventType: string; errorCode: string | null; message: string; detail: string[] }>;
}

export function diagnostics(job: JobView, events: JobEvent[]): Diagnostics {
  return {
    id: job.id,
    kind: job.kind,
    url: job.source.url,
    state: job.state,
    phase: job.phase,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    retry: job.retry ? { attempts: job.retry.attempts, maxAttempts: job.retry.maxAttempts } : null,
    resumedCount: job.recovery ? job.recovery.resumedCount : null,
    retryOf: job.retryOf,
    retriedBy: job.retriedBy,
    events: [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map((event) => ({
      timestamp: event.timestamp,
      level: eventLevel(event),
      eventType: event.eventType,
      errorCode: event.errorCode || null,
      message: event.message,
      detail: event.detail ? event.detail.split('\n') : [],
    })),
  };
}

export function diagnosticsText(declarations: SourceDeclarations, job: JobView, events: JobEvent[]): string {
  const data = diagnostics(job, events);
  const lines = [
    'XR Collector 工作診斷資訊',
    `工作：${data.id}`,
    `類型：${jobBadge(declarations, job)}（${data.kind}）`,
    `對象：${jobTitle(job)}`,
    `網址：${data.url}`,
    `狀態：${data.state}${data.phase ? `／${data.phase}` : ''}`,
    `建立：${data.createdAt}`,
    `開始：${data.startedAt ?? '—'}`,
    `結束：${data.finishedAt ?? '—'}`,
  ];
  if (data.error) lines.push(`錯誤：${data.error.code}：${data.error.message}`);
  if (data.retry) lines.push(`自動重試：已嘗試 ${data.retry.attempts}／${data.retry.maxAttempts} 次`);
  if (data.resumedCount !== null) lines.push(`重新啟動後接續：${data.resumedCount} 次`);
  if (data.retryOf) lines.push(`重試自：${data.retryOf}`);
  if (data.retriedBy) lines.push(`已重試為：${data.retriedBy}`);
  lines.push('', '記錄：');
  for (const event of data.events) {
    lines.push(`${event.timestamp} ${event.level} ${event.eventType}${event.errorCode ? ` [${event.errorCode}]` : ''} ${event.message}`);
    lines.push(...event.detail.map((line) => `    ${line}`));
  }
  return lines.join('\n');
}

export function mergeNewest(loaded: JobEvent[], fresh: JobEvent[]): JobEvent[] {
  const seen = new Set(fresh.map((event) => event.eventId));
  return [...fresh, ...loaded.filter((event) => !seen.has(event.eventId))];
}

export interface SummaryList {
  entries: ActivitySummaryEntry[];
  nextCursor: string | null;
}

export function mergeSummary(loaded: SummaryList, fresh: SummaryList): SummaryList {
  const boundary = fresh.entries[fresh.entries.length - 1];
  if (!fresh.nextCursor || !boundary) return fresh;
  const shown = new Set(fresh.entries.map(summaryKey));
  const older = loaded.entries.filter((entry) => summaryTime(entry) <= summaryTime(boundary) && !shown.has(summaryKey(entry)));
  return older.length > 0 ? { entries: [...fresh.entries, ...older], nextCursor: loaded.nextCursor } : fresh;
}

function summaryKey(entry: ActivitySummaryEntry): string {
  return entry.kind === 'event' ? entry.event.eventId : entry.groupId;
}

function summaryTime(entry: ActivitySummaryEntry): string {
  return entry.kind === 'event' ? entry.event.timestamp : entry.lastFinishedAt;
}
