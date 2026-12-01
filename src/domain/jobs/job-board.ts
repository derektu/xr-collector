import { assertNever, jobKey, roleOf, roleView, subscriptionOf, type RoleView } from '../../shared/jobs/job-role.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  CollectionJob, JobOverview, JobOverviewEntry, JobPage, JobRole, JobSummary, JobView,
} from '../../shared/jobs/job-types.js';
import type { JobListQuery } from '../../shared/api/api-routes.js';
import type { WorkStatus } from '../../shared/subscriptions/subscription-types.js';
import { ACTIVE } from './check-items.js';

export const FAILED_RETENTION_MS = 7 * 86_400_000;

export interface JobBoardContext {
  sources: SourceDeclarations;
  now: Date;
  queueJoinOrder(job: JobView): number | undefined;
  hasDocument(type: string, key: string): Promise<boolean>;
}

export interface CheckActivity {
  jobId: string;
  status: WorkStatus;
  done: number;
  total: number;
}

export interface SubscriptionWork {
  check: CheckActivity | null;
  capturing: boolean;
}

interface SubscriptionRequestWork {
  jobId: string;
  url: string;
  targetId: string | null;
  title: string | null;
  status: WorkStatus;
}

export interface SubscriptionWorkReport {
  subscriptions: Map<string, SubscriptionWork>;
  adds: SubscriptionRequestWork[];
}

type Live = <T extends JobView>(job: T) => T;

interface UnfinishedWorkContext {
  sources: SourceDeclarations;
  stopped(id: string): boolean;
  live: Live;
  parentOf(id: string): CollectionJob | undefined;
}

export function jobView(job: CollectionJob): JobView {
  const { checkpoint: _checkpoint, ...view } = job;
  return view;
}

export function isRole(sources: SourceDeclarations, job: CollectionJob, type: string, role: JobRole): boolean {
  return job.source.type === type && roleOf(sources, job) === role;
}

export function jobPage(stored: readonly CollectionJob[], query: JobListQuery, live: Live): JobPage {
  const limit = query.limit ?? 20;
  let jobs = stored.filter((job) => job.parentId === null);
  if (query.state === 'active') jobs = jobs.filter((job) => ACTIVE.has(job.state));
  if (query.cursor) {
    const index = jobs.findIndex((job) => job.id === query.cursor);
    if (index < 0) throw new CollectorError('invalid_request', '分頁位置已失效，請重新讀取第一頁。');
    jobs = jobs.slice(index + 1);
  }
  const page = jobs.slice(0, limit).map((job) => live(jobView(job)));
  return { jobs: page, nextCursor: jobs.length > limit ? page[page.length - 1]!.id : null };
}

export function checkJobsBySubscription(sources: SourceDeclarations, stored: readonly CollectionJob[], type: string): Map<string, JobView[]> {
  const bySubscription = new Map<string, JobView[]>();
  for (const job of stored) {
    if (!isRole(sources, job, type, 'check') || !job.source.id) continue;
    const jobs = bySubscription.get(job.source.id) ?? [];
    jobs.push(jobView(job));
    bySubscription.set(job.source.id, jobs);
  }
  return bySubscription;
}

function checkActivity(sources: SourceDeclarations, job: CollectionJob): CheckActivity {
  return {
    jobId: job.id,
    status: workStatus(sources, job),
    done: job.progress?.done ?? 0,
    total: job.progress?.total ?? 0,
  };
}

export function subscriptionWork(unfinished: readonly CollectionJob[], type: string, context: UnfinishedWorkContext): SubscriptionWorkReport {
  const { sources } = context;
  const subscriptions = new Map<string, SubscriptionWork>();
  const entry = (id: string): SubscriptionWork => {
    let work = subscriptions.get(id);
    if (!work) subscriptions.set(id, work = { check: null, capturing: false });
    return work;
  };
  for (const job of unfinished) {
    if (!isRole(sources, job, type, 'check') || !job.source.id) continue;
    const work = entry(job.source.id);
    if (!context.stopped(job.id) && !work.check) work.check = checkActivity(sources, context.live(job));
  }
  for (const job of unfinished) {
    if (!isRole(sources, job, type, 'item')) continue;
    const subscriptionId = subscriptionOf(sources, job, context.parentOf);
    if (subscriptionId) entry(subscriptionId).capturing = true;
  }
  const adds = unfinished
    .filter((job) => isRole(sources, job, type, 'add'))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((job): SubscriptionRequestWork => {
      const view = roleView(sources, job);
      const request = view?.role === 'add' ? view : null;
      return {
        jobId: job.id, url: job.source.url,
        targetId: request?.subscriptionId ?? null,
        title: request?.title ?? null,
        status: workStatus(sources, job),
      };
    });
  return { subscriptions, adds };
}

export function jobSummary(stored: readonly CollectionJob[], since: string): JobSummary {
  const bound = new Date(since).toISOString();
  const summary: JobSummary = { active: 0, completed: 0, failed: 0, since: bound };
  for (const job of stored) {
    if (job.parentId !== null) continue;
    if (ACTIVE.has(job.state)) summary.active += 1;
    else if (!job.finishedAt || job.finishedAt < bound) continue;
    else if (job.state === 'completed') summary.completed += 1;
    else if (job.state === 'failed' && !job.retriedBy && !job.dismissedAt) summary.failed += 1;
  }
  return summary;
}

export function workStatus(sources: SourceDeclarations, job: JobView): WorkStatus {
  if (!job.startedAt) return { state: 'queued' };
  const own = retryOf(job);
  if (own) return own;
  const unfinished = (job.items ?? []).filter((item) => item.state === 'queued' || item.state === 'running');
  const retries = unfinished.map(retryOf).filter((retry) => retry !== null);
  if (retries.length === unfinished.length && isNonEmpty(retries)) return earliest(retries, (retry) => retry.at);
  const view = roleView(sources, job);
  if (view === null) return { state: 'downloading' };
  switch (view.role) {
    case 'check': return view.progress?.total ? { state: 'downloading' } : { state: 'checking' };
    case 'add': return { state: 'checking' };
    case 'item': return { state: 'downloading' };
    default: return assertNever(view);
  }
}

function retryOf(work: Pick<JobView, 'wait' | 'retry'>): Extract<WorkStatus, { state: 'retrying' }> | null {
  if (work.wait) return { state: 'retrying', at: work.wait.until, cause: { reason: 'rate_limited' } };
  if (!work.retry?.nextAttemptAt) return null;
  const { attempts, maxAttempts, nextAttemptAt, lastError } = work.retry;
  return { state: 'retrying', at: nextAttemptAt, cause: { reason: 'failed', error: lastError, attempt: attempts + 1, maxAttempts } };
}

export async function jobOverview(jobs: readonly JobView[], context: JobBoardContext): Promise<JobOverview> {
  const running: JobOverviewEntry[] = [];
  const queued: Array<{ entry: JobOverviewEntry; position: number }> = [];
  for (const job of jobs) {
    const view = roleView(context.sources, job);
    if (!view || job.parentId !== null || (job.state !== 'queued' && job.state !== 'running')) continue;
    const status = workStatus(context.sources, job);
    const entry = entryOf(job, view, status);
    if (status.state === 'queued') queued.push({ entry, position: context.queueJoinOrder(job) ?? Number.MAX_SAFE_INTEGER });
    else running.push(entry);
  }
  queued.sort((left, right) => left.position - right.position);
  return {
    running,
    queued: queued.map(({ entry }) => entry),
    failed: (await failedJobs(jobs, context)).map((job) => entryOf(job, roleView(context.sources, job)!, null)),
  };
}

export async function failedJobs(jobs: readonly JobView[], context: Pick<JobBoardContext, 'sources' | 'now' | 'hasDocument'>): Promise<JobView[]> {
  const newest = new Map<string, JobView>();
  for (const job of jobs) {
    const role = roleView(context.sources, job)?.role;
    if (job.parentId !== null || (role !== 'item' && role !== 'add')) continue;
    const key = jobKey(context.sources, job);
    const current = newest.get(key);
    if (!current || job.createdAt > current.createdAt) newest.set(key, job);
  }
  const bound = context.now.getTime() - FAILED_RETENTION_MS;
  const failed: JobView[] = [];
  for (const job of newest.values()) {
    if (job.state !== 'failed' || job.retriedBy || job.dismissedAt) continue;
    if (!job.finishedAt || new Date(job.finishedAt).getTime() < bound) continue;
    const view = roleView(context.sources, job);
    if (view?.role === 'item' && view.key && await context.hasDocument(view.type, view.key)) continue;
    failed.push(job);
  }
  return failed.sort((left, right) => (right.finishedAt ?? '').localeCompare(left.finishedAt ?? ''));
}

function entryOf(job: JobView, view: RoleView, status: WorkStatus | null): JobOverviewEntry {
  return {
    jobId: job.id,
    type: view.type,
    role: view.role,
    title: job.source.title || null,
    url: job.source.url,
    publisher: view.role === 'item' ? view.publisher : null,
    progress: view.role === 'check' && view.progress ? { done: view.progress.done, total: view.progress.total } : null,
    status,
    error: job.state === 'failed' ? job.error : null,
    failedAt: job.state === 'failed' ? job.finishedAt : null,
  };
}

type NonEmpty<T> = [T, ...T[]];

function isNonEmpty<T>(values: T[]): values is NonEmpty<T> {
  return values.length > 0;
}

function earliest<T>([first, ...rest]: NonEmpty<T>, at: (value: T) => string): T {
  return rest.reduce((best, value) => at(value) < at(best) ? value : best, first);
}
