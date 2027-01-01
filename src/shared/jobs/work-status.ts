import { assertNever } from '../lib/guards.js';
import type { SourceDeclarations } from '../sources/source-registry.js';
import { roleView } from './job-role.js';
import type { JobView, WorkStatus } from './job-types.js';
import { isActiveJobState } from './job-values.js';

export function workStatus(sources: SourceDeclarations, job: JobView): WorkStatus {
  if (!job.startedAt) return { state: 'queued' };
  const own = retryOf(job);
  if (own) return own;
  const unfinished = (job.items ?? []).filter((item) => isActiveJobState(item.state));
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

type NonEmpty<T> = [T, ...T[]];

function isNonEmpty<T>(values: T[]): values is NonEmpty<T> {
  return values.length > 0;
}

function earliest<T>([first, ...rest]: NonEmpty<T>, at: (value: T) => string): T {
  return rest.reduce((best, value) => at(value) < at(best) ? value : best, first);
}
