import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type {
  ActiveJobOverviewEntry,
  FailedJobOverviewEntry,
  JobError,
  RetryCause,
} from '../../../shared/jobs/job-types.js';
import { displayUrl, failureLabel, retryCause, retryCauseText } from '../sources/source-presentation.js';
import type { RetryCauseView } from '../sources/source-presentation.js';
import { clockTime, retryAtText, targetNoun } from '../sources/subscription-presentation.js';

interface JobEntryIdentity {
  icon: string;
  title: string;
  named: boolean;
}

type OverviewEntryFields = Pick<ActiveJobOverviewEntry, 'type' | 'role' | 'title' | 'url' | 'publisher'>;

export type JobEntryWork =
  | { role: 'check' | 'add'; target: string | null }
  | { role: 'item'; publisher: string | null };

export type JobEntryStatus =
  | { state: 'checking'; adding: boolean }
  | { state: 'downloading' }
  | { state: 'retrying'; retryAt: string };

export interface ActiveJobEntryView extends JobEntryIdentity {
  work: JobEntryWork;
  status: JobEntryStatus | null;
  progress: { done: number; total: number } | null;
  retry: RetryCauseView | null;
}

export interface FailedJobEntryView extends JobEntryIdentity {
  work: JobEntryWork;
  failure: JobError;
}

export interface ActiveJobEntryLabel extends JobEntryIdentity {
  subtitle: string | null;
  status: { text: string; tone: 'collecting' | 'retrying' } | null;
  progress: { done: number; total: number } | null;
  retryReason: { text: string; cause: RetryCause['reason'] } | null;
}

export interface FailedJobEntryLabel extends JobEntryIdentity {
  subtitle: string | null;
  reason: string;
}

export function activeJobEntry(declarations: SourceDeclarations, entry: ActiveJobOverviewEntry): ActiveJobEntryView {
  const status = statusOf(entry);
  return {
    ...identityOf(declarations, entry),
    work: workOf(declarations, entry),
    status,
    progress: status && entry.progress?.total ? entry.progress : null,
    retry: entry.status.state === 'retrying' ? retryCause(declarations, entry.type, entry.status.cause) : null,
  };
}

export function failedJobEntry(declarations: SourceDeclarations, entry: FailedJobOverviewEntry): FailedJobEntryView {
  return {
    ...identityOf(declarations, entry),
    work: workOf(declarations, entry),
    failure: entry.error,
  };
}

export function activeJobEntryLabel(declarations: SourceDeclarations, entry: ActiveJobOverviewEntry): ActiveJobEntryLabel {
  const view = activeJobEntry(declarations, entry);
  return {
    icon: view.icon,
    title: view.title,
    named: view.named,
    subtitle: subtitleText(view.work),
    status: view.status ? { text: statusText(view.status, view.progress), tone: view.status.state === 'retrying' ? 'retrying' : 'collecting' } : null,
    retryReason: view.retry ? { text: retryCauseText(declarations, entry.type, view.retry), cause: view.retry.reason } : null,
    progress: view.progress,
  };
}

export function failedJobEntryLabel(declarations: SourceDeclarations, entry: FailedJobOverviewEntry): FailedJobEntryLabel {
  const view = failedJobEntry(declarations, entry);
  return {
    icon: view.icon,
    title: view.title,
    named: view.named,
    subtitle: subtitleText(view.work),
    reason: failureLabel(declarations, entry.type, view.failure),
  };
}

function identityOf(declarations: SourceDeclarations, entry: OverviewEntryFields): JobEntryIdentity {
  return {
    icon: declarations.get(entry.type)?.icon ?? 'file',
    title: entry.title ?? displayUrl(entry.url),
    named: Boolean(entry.title),
  };
}

function workOf(declarations: SourceDeclarations, entry: OverviewEntryFields): JobEntryWork {
  return entry.role === 'item'
    ? { role: 'item', publisher: entry.publisher }
    : { role: entry.role, target: targetNoun(declarations, entry.type) || null };
}

function statusOf(entry: ActiveJobOverviewEntry): JobEntryStatus | null {
  switch (entry.status.state) {
    case 'queued': return null;
    case 'checking': return { state: 'checking', adding: entry.role === 'add' };
    case 'downloading': return { state: 'downloading' };
    case 'retrying': return { state: 'retrying', retryAt: clockTime(entry.status.at) };
  }
}

function subtitleText(work: JobEntryWork): string | null {
  if (work.role === 'item') return work.publisher;
  const action = work.role === 'check' ? '檢查' : '新增訂閱';
  return work.target ? `${work.target}・${action}` : action;
}

function statusText(status: JobEntryStatus, progress: ActiveJobEntryView['progress']): string {
  switch (status.state) {
    case 'checking': return status.adding ? '新增中' : '檢查中';
    case 'downloading': return progress ? `下載中 ${progress.done}/${progress.total}` : '下載中';
    case 'retrying': return retryAtText(status.retryAt);
  }
}
