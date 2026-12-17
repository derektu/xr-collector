import { jobKey, jobView, roleView, type RoleView } from '../../shared/jobs/job-role.js';
import { workStatus } from '../../shared/jobs/work-status.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  CollectionJob, JobOverview, JobOverviewEntry, JobPage, JobSummary, JobView, WorkStatus,
} from '../../shared/jobs/job-types.js';
import type { JobListQuery } from '../../shared/api/api-routes.js';
import { ACTIVE } from './check-items.js';

export const FAILED_RETENTION_MS = 7 * 86_400_000;

export interface JobBoardContext {
  sources: SourceDeclarations;
  now: Date;
  queueJoinOrder(job: JobView): number | undefined;
  hasDocument(type: string, key: string): Promise<boolean>;
}

type Live = <T extends JobView>(job: T) => T;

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
