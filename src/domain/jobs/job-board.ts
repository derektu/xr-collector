import { jobKey, jobView, roleView, type RoleView } from '../../shared/jobs/job-role.js';
import { isActiveJobState } from '../../shared/jobs/job-values.js';
import { workStatus } from '../../shared/jobs/work-status.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  ActiveJobOverviewEntry, CollectionJob, FailedJobOverviewEntry, JobError, JobOverview, JobPage, JobSummary, JobView, WorkStatus,
} from '../../shared/jobs/job-types.js';
import type { JobListQuery } from '../../shared/api/api-routes.js';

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
  if (query.state === 'active') jobs = jobs.filter((job) => isActiveJobState(job.state));
  if (query.cursor) {
    const index = jobs.findIndex((job) => job.id === query.cursor);
    if (index < 0) throw new CollectorError('invalid_request', '分頁位置已失效，請重新讀取第一頁。');
    jobs = jobs.slice(index + 1);
  }
  const page = jobs.slice(0, limit).map((job) => live(jobView(job)));
  const last = page.at(-1);
  return { jobs: page, nextCursor: jobs.length > limit && last ? last.id : null };
}

export function jobSummary(stored: readonly CollectionJob[], since: string): JobSummary {
  const bound = new Date(since).toISOString();
  const summary: JobSummary = { active: 0, completed: 0, failed: 0, since: bound };
  for (const job of stored) {
    if (job.parentId !== null) continue;
    if (isActiveJobState(job.state)) summary.active += 1;
    else if (!job.finishedAt || job.finishedAt < bound) continue;
    else if (job.state === 'completed') summary.completed += 1;
    else if (job.state === 'failed' && !job.retriedBy && !job.dismissedAt) summary.failed += 1;
  }
  return summary;
}

export async function jobOverview(jobs: readonly JobView[], context: JobBoardContext): Promise<JobOverview> {
  const running: ActiveJobOverviewEntry[] = [];
  const queued: Array<{ entry: ActiveJobOverviewEntry; position: number }> = [];
  for (const job of jobs) {
    const view = roleView(context.sources, job);
    if (!view || job.parentId !== null || !isActiveJobState(job.state)) continue;
    const status = workStatus(context.sources, job);
    const entry = activeEntryOf(job, view, status);
    if (status.state === 'queued') queued.push({ entry, position: context.queueJoinOrder(job) ?? Number.MAX_SAFE_INTEGER });
    else running.push(entry);
  }
  queued.sort((left, right) => left.position - right.position);
  return {
    running,
    queued: queued.map(({ entry }) => entry),
    failed: await failedJobs(jobs, context),
  };
}

type FailedJob = JobView & { error: JobError; finishedAt: string };

function isFailedJob(job: JobView): job is FailedJob {
  return job.state === 'failed' && !job.retriedBy && !job.dismissedAt && job.error !== null && job.finishedAt !== null;
}

export async function failedJobs(
  jobs: readonly JobView[],
  context: Pick<JobBoardContext, 'sources' | 'now' | 'hasDocument'>,
): Promise<FailedJobOverviewEntry[]> {
  const newest = new Map<string, { job: JobView; view: RoleView }>();
  for (const job of jobs) {
    const view = roleView(context.sources, job);
    if (job.parentId !== null || !view || (view.role !== 'item' && view.role !== 'add')) continue;
    const key = jobKey(context.sources, job);
    const current = newest.get(key);
    if (!current || job.createdAt > current.job.createdAt) newest.set(key, { job, view });
  }
  const bound = context.now.getTime() - FAILED_RETENTION_MS;
  const failed: FailedJobOverviewEntry[] = [];
  for (const { job, view } of newest.values()) {
    if (!isFailedJob(job)) continue;
    if (new Date(job.finishedAt).getTime() < bound) continue;
    if (view.role === 'item' && view.key && await context.hasDocument(view.type, view.key)) continue;
    failed.push(failedEntryOf(job, view));
  }
  return failed.sort((left, right) => right.failedAt.localeCompare(left.failedAt));
}

function overviewBase(job: JobView, view: RoleView) {
  return {
    jobId: job.id,
    type: view.type,
    role: view.role,
    title: job.source.title || null,
    url: job.source.url,
    publisher: view.role === 'item' ? view.publisher : null,
  };
}

function activeEntryOf(job: JobView, view: RoleView, status: WorkStatus): ActiveJobOverviewEntry {
  return {
    ...overviewBase(job, view),
    progress: view.role === 'check' && view.progress ? { done: view.progress.done, total: view.progress.total } : null,
    status,
  };
}

function failedEntryOf(job: FailedJob, view: RoleView): FailedJobOverviewEntry {
  return {
    ...overviewBase(job, view),
    error: job.error,
    failedAt: job.finishedAt,
  };
}
