import type { NewJobEvent, VaultEvent } from '../../shared/activity/activity-types.js';
import type { CollectionJob, JobError, JobPhase, JobResult, JobRole, JobStopKind, SkipReason } from '../../shared/jobs/job-types.js';
import type { PacingEvent } from '../pacing/index.js';
import { resumeMessage } from './job-recovery.js';

export type JobEventEntry = Omit<NewJobEvent, 'vaultPath' | 'jobId'>;

export interface SourceWords {
  noun: string;
  measureWord: string;
  targetNoun: string | undefined;
}

export interface SettledJob {
  job: Pick<CollectionJob, 'parentId' | 'progress' | 'scope'>;
  role: JobRole | null;
  words: SourceWords | undefined;
  state: 'completed' | 'failed';
  result: JobResult;
  error: JobError | null;
  detail?: string | undefined;
}

const SKIP_MESSAGES: Record<SkipReason, string> = {
  out_of_range: '超出收集範圍', subscription_paused: '訂閱已暫停', subscription_removed: '訂閱已移除', deleted: '文件已刪除',
};

export function rateLimitedEvent(group: string, label: string, event: Extract<PacingEvent, { type: 'rate_limited' }>): VaultEvent {
  return {
    severity: 'warning', eventType: `${group}.rate_limited`,
    message: `${label} 暫時限制連線，${clockTime(event.until)} 前暫停所有 ${label} 請求。`,
    until: event.until, level: event.level, ...(event.detail ? { detail: event.detail } : {}),
  };
}

export function cooldownEndedEvent(group: string, label: string): VaultEvent {
  return { severity: 'info', eventType: `${group}.cooldown_ended`, message: `${label} 限制已解除，繼續收集。` };
}

export function deferredEvent(label: string, until: string, phase: JobPhase | null): JobEventEntry {
  return {
    eventType: 'job.deferred',
    message: `${label} 暫時限制連線，約 ${clockTime(until)} 自動繼續。`,
    until, ...(phase ? { phase } : {}),
  };
}

export function retryRequestedEvent(retryOf: string, deduplicated: boolean): JobEventEntry {
  return {
    eventType: 'job.retry_requested', retryOf,
    message: deduplicated ? '已手動重試，併入進行中的工作。' : '已手動重試，重新排入收集。',
  };
}

export function retryScheduledEvent(
  error: JobError, attempt: number, nextAttemptAt: string, phase: JobPhase | null, detail: string | undefined,
): JobEventEntry {
  return {
    eventType: 'job.retry_scheduled',
    message: `第 ${attempt} 次嘗試失敗，稍後自動重試：${error.message}`,
    errorCode: error.code, attempt, nextAttemptAt, ...(phase ? { phase } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function attemptsExhaustedError(error: JobError, attempts: number): JobError {
  return { code: error.code, message: attempts > 1 ? `${error.message}（已嘗試 ${attempts} 次）` : error.message };
}

export function resumedEvent(parentId: string | null, stopReason: JobStopKind): JobEventEntry {
  return { severity: parentId ? 'debug' : 'info', eventType: 'job.resumed', stopReason, message: resumeMessage(stopReason) };
}

export function startedEvent(role: JobRole | null, parentId: string | null, firstStart: boolean, phase: JobPhase): JobEventEntry {
  const majorStart = firstStart && role !== 'add' && !(role === 'item' && parentId !== null);
  return { severity: majorStart ? 'info' : 'debug', eventType: 'job.started', message: '開始執行收集工作。', phase };
}

export function discoveredEvent(count: number, words: Pick<SourceWords, 'noun' | 'measureWord'>): JobEventEntry {
  return { eventType: 'channel.discovered', message: `發現 ${count} ${words.measureWord}${words.noun}。`, phase: 'discover' };
}

export function settledEvent({ job, role, words, state, result, error, detail }: SettledJob): JobEventEntry {
  const progress = job.progress ?? { total: 0, done: 0, created: 0, existing: 0, failed: 0, skipped: 0 };
  const check = role === 'check' && job.scope ? {
    trigger: job.scope.trigger,
    result: (state === 'failed' && error?.code === 'network_error' ? 'network_error'
      : state === 'completed' && result.outcome !== 'skipped'
        && progress.created === 0 && progress.failed === 0 && progress.skipped === 0
        ? 'empty' : 'other') as 'empty' | 'network_error' | 'other',
    created: progress.created, existing: progress.existing, failed: progress.failed, skipped: progress.skipped,
  } : undefined;
  if (state === 'failed') {
    return {
      eventType: 'job.failed', message: error?.message ?? '收集工作失敗。', outcome: result.outcome,
      ...(check ? { check } : {}),
      ...(error ? { errorCode: error.code } : {}), ...(detail ? { detail } : {}),
    };
  }
  const severity = role === 'check'
    ? (result.outcome === 'partial' || progress.failed > 0 ? 'warning' : result.outcome === 'skipped' ? 'debug' : 'info')
    : role === 'add' || job.parentId !== null || result.outcome === 'created' || result.outcome === 'skipped'
      ? 'debug' : 'info';
  return {
    severity, eventType: 'job.completed', message: completionMessage(job, role, words, result), outcome: result.outcome,
    ...(check ? { check } : {}),
    ...(result.skipReason ? { skipReason: result.skipReason } : {}),
    ...(result.documentId ? { documentId: result.documentId } : {}),
    ...(role === 'item' && result.indexed === false ? { indexed: false as const } : {}),
  };
}

function completionMessage(job: Pick<CollectionJob, 'progress'>, role: JobRole | null, words: SourceWords | undefined, result: JobResult): string {
  if (result.outcome === 'skipped') return `略過：${SKIP_MESSAGES[result.skipReason ?? 'out_of_range']}。`;
  if (role === 'item') {
    const stored = result.outcome === 'created' ? '收集完成' : '文件已存在';
    return result.indexed === false ? `${stored}，搜尋更新失敗。` : `${stored}。`;
  }
  if (role === 'add') {
    return result.outcome === 'created' ? '已新增訂閱。' : `這個${words?.targetNoun ?? '訂閱'}已在訂閱清單中。`;
  }
  if (result.outcome === 'empty') return `收集完成，沒有新${words?.noun ?? '項目'}。`;
  const progress = job.progress;
  if (!progress) return '收集完成。';
  const count = (value: number) => `${value}${words ? ` ${words.measureWord}${words.noun}` : ''}`;
  const parts = progress.created ? [`新增 ${count(progress.created)}`] : [];
  if (progress.existing) parts.push(`已存在 ${count(progress.existing)}`);
  if (progress.skipped) parts.push(`略過 ${count(progress.skipped)}`);
  if (progress.failed) parts.push(`失敗 ${count(progress.failed)}`);
  if (parts.length === 0) return '收集完成。';
  return `收集完成：${parts.join('・')}。`;
}

function clockTime(value: string): string {
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
