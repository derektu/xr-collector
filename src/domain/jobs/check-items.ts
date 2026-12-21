import type { CheckJobResult, CollectionJob, JobItem, JobProgress, JobState, JobView, SkippedJobResult } from '../../shared/jobs/job-types.js';

export const ACTIVE: ReadonlySet<JobState> = new Set(['queued', 'running']);

export interface CheckItemsHost {
  unfinished(id: string): CollectionJob | undefined;
  isRunning(id: string): boolean;
  update(job: CollectionJob, patch: Partial<CollectionJob>): void;
  complete(check: CollectionJob, result: CheckJobResult | SkippedJobResult): void;
}

export class CheckItems {
  private readonly watchers = new Map<string, Set<string>>();

  constructor(private readonly host: CheckItemsHost) {}

  follow(check: CollectionJob, items: JobItem[]): Pick<CollectionJob, 'items' | 'progress'> {
    for (const item of items) {
      if (!item.jobId) continue;
      const watching = this.watchers.get(item.jobId) ?? new Set<string>();
      watching.add(check.id);
      this.watchers.set(item.jobId, watching);
    }
    return { items, progress: progressOf(items) };
  }

  waitChanged(child: CollectionJob): void {
    this.updateItem(child, (item) => ({ ...item, wait: child.wait }));
  }

  retryChanged(child: CollectionJob): void {
    const retry = child.retry;
    if (!retry) return;
    this.updateItem(child, (item) => ({ ...item, retry }));
  }

  settled(child: CollectionJob): void {
    const watching = this.watchers.get(child.id);
    if (!watching) return;
    this.watchers.delete(child.id);
    for (const checkId of watching) {
      const check = this.host.unfinished(checkId);
      if (!check?.items) continue;
      const items = check.items.map((item) => item.jobId === child.id ? settledItem(item, child) : item);
      this.host.update(check, { items, progress: progressOf(items) });
      this.completeIfDone(check);
    }
  }

  completeIfDone(check: CollectionJob): void {
    const items = check.items ?? [];
    if (items.some((item) => ACTIVE.has(item.state))) return;
    this.host.complete(check, checkResult(items));
  }

  live<T extends JobView>(job: T): T {
    if (!job.items) return job;
    return {
      ...job,
      items: job.items.map((item) => item.state === 'queued' && item.jobId && this.host.isRunning(item.jobId)
        ? { ...item, state: 'running' } : item),
    };
  }

  private updateItem(child: CollectionJob, change: (item: JobItem) => JobItem): void {
    for (const checkId of this.watchers.get(child.id) ?? []) {
      const check = this.host.unfinished(checkId);
      if (!check?.items) continue;
      this.host.update(check, { items: check.items.map((item) => item.jobId === child.id ? change(item) : item) });
    }
  }
}

function checkResult(items: JobItem[]): CheckJobResult | SkippedJobResult {
  if (items.length === 0) return { kind: 'check', outcome: 'empty' };
  const progress = progressOf(items);
  if (progress.failed > 0) return { kind: 'check', outcome: 'partial' };
  if (progress.created > 0) return { kind: 'check', outcome: 'created' };
  if (progress.existing > 0) return { kind: 'check', outcome: 'existing' };
  const skipped = items.find((item) => item.outcome === 'skipped');
  return skipped ? { kind: 'skipped', outcome: 'skipped', skipReason: skipped.skipReason } : { kind: 'check', outcome: 'empty' };
}

function settledItem(item: JobItem, child: CollectionJob): JobItem {
  const base = {
    sourceId: item.sourceId,
    title: item.title,
    url: item.url,
    jobId: item.jobId,
    state: child.state,
    error: child.error,
    retry: child.retry,
    wait: null,
  };
  if (child.result?.outcome === 'skipped') {
    return { ...base, outcome: 'skipped', skipReason: child.result.skipReason };
  }
  const outcome = child.result?.outcome === 'created' || child.result?.outcome === 'existing' ? child.result.outcome : null;
  return { ...base, outcome };
}

function progressOf(items: JobItem[]): JobProgress {
  const progress: JobProgress = { total: items.length, done: 0, created: 0, existing: 0, failed: 0, skipped: 0 };
  for (const item of items) {
    if (ACTIVE.has(item.state)) continue;
    progress.done += 1;
    if (item.state === 'completed' && item.outcome) progress[item.outcome] += 1;
    else progress.failed += 1;
  }
  return progress;
}
