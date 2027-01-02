import type { JobListQuery } from '../../shared/api/api-routes.js';
import type { DocumentStatus } from '../../shared/documents/document-types.js';
import { isRetryable, jobView, roleOf } from '../../shared/jobs/job-role.js';
import type {
  CollectionJob,
  JobOverview,
  JobPage,
  JobStopKind,
  JobSubmission,
  JobSummary,
  JobView,
  SkipReason,
} from '../../shared/jobs/job-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { SerialQueue } from '../../shared/lib/serial.js';
import { retryRequestedEvent } from './job-activity.js';
import { failedJobs, jobOverview, jobPage, jobSummary } from './job-board.js';
import type { JobExecutor } from './job-executor.js';
import {
  JobRunner,
  type EnqueueJobRequest,
  type JobRunnerOptions,
  type JobSettlingListener,
} from './job-runner.js';

export type { JobLimits, RetryPolicy } from './job-runner.js';
export { DEFAULT_JOB_LIMITS, DEFAULT_RETRY_POLICY } from './job-runner.js';

export interface JobManagerOptions extends JobRunnerOptions {
  /** Checks whether a document already exists in the Vault, used by failed-job board filtering. */
  hasDocument: (type: string, key: string) => Promise<boolean>;
}

export class JobManager {
  private readonly runner: JobRunner;
  private readonly mutations = new SerialQueue();

  constructor(private readonly options: JobManagerOptions) {
    const { hasDocument: _hasDocument, ...runnerOptions } = options;
    this.runner = new JobRunner(runnerOptions);
  }

  get vaultPath(): string { return this.runner.vaultPath; }

  registerExecutor(kind: string, executor: JobExecutor): void {
    this.runner.registerExecutor(kind, executor);
  }

  onBeforeSettle(listener: JobSettlingListener): () => void {
    return this.runner.onBeforeSettle(listener);
  }

  async submitItem(type: string, url: string, documentStatus: DocumentStatus = 'published'): Promise<JobSubmission> {
    const collection = this.options.sources.urlCollectionDefinition(type);
    const kind = this.options.sources.jobKind(type, 'item');
    if (!collection || !kind || !this.runner.executor(kind)) {
      throw new Error(`Source type ${type} does not collect by address or is not assembled`);
    }
    const ref = collection.parseItem(url);
    return this.runner.submit({
      kind,
      type,
      source: { id: ref.key, url: ref.url, title: null },
      parentId: null,
      documentStatus,
    });
  }

  submitJob(request: EnqueueJobRequest): Promise<JobSubmission> {
    return this.runner.submit(request);
  }

  stopMatching(predicate: (job: CollectionJob) => boolean, reason: SkipReason, options?: { running?: boolean }): void {
    for (const job of this.runner.unfinished()) {
      if (predicate(job)) this.runner.stop(job.id, reason, options);
    }
    this.runner.flushAsync();
  }

  yieldKey(key: string): void {
    this.runner.yieldKey(key);
  }

  unfinishedJobs(): CollectionJob[] {
    return this.runner.unfinished();
  }

  liveView<T extends JobView>(job: T): T {
    return this.runner.live(job);
  }

  readonly parentOf = (id: string): CollectionJob | undefined => this.runner.parentOf(id);

  isStopped(id: string): boolean {
    return this.runner.isStopped(id);
  }

  get(id: string): JobView {
    return this.runner.get(id);
  }

  list(query: JobListQuery = {}): JobPage {
    return jobPage(this.runner.stored(), query, (job) => this.runner.live(job));
  }

  retry(id: string): Promise<JobSubmission> {
    return this.mutations.run(() => this.runRetry(id));
  }

  private async runRetry(id: string): Promise<JobSubmission> {
    const job = this.options.store.get(id);
    if (!job || !this.runner.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const type = job.source.type;
    const role = roleOf(this.options.sources, job);
    const definition = this.options.sources.definition(type);
    const collection = definition?.urlCollection;
    const executor = this.runner.executor(job.kind);
    if (!role || !definition || !collection || !executor?.retry) {
      throw new CollectorError('job_not_retryable', '這個工作無法重試。');
    }
    const { noun } = definition.item;
    const target = collection.subscription?.targetNoun ?? '訂閱';
    if (job.parentId !== null) {
      throw new CollectorError('job_not_retryable', `${target}收集中的${noun}隨${target}工作處理，請重試${target}工作。`);
    }
    if (!isRetryable(this.options.sources, job)) throw new CollectorError('job_not_retryable', `只有失敗或有${noun}失敗的工作可以重試。`);
    const staged = this.runner.beginStaging();
    const afterCommit: Array<() => Promise<void> | void> = [];
    let submission: JobSubmission;
    try {
      submission = await executor.retry(
        job,
        (request) => staged.enqueue(request),
        (callback) => { afterCommit.push(callback); },
      );
      const updatedOriginal: CollectionJob = {
        ...job,
        retriedBy: submission.job.id,
        updatedAt: this.runner.now().toISOString(),
      };
      await this.options.store.commit([...staged.pending(), updatedOriginal]);
    } catch (error) {
      staged.rollback(error);
      throw error;
    }
    const committed = staged.commit(() => {
      const retried = this.runner.unfinishedJob(submission.job.id) ?? this.requireStored(submission.job.id);
      this.runner.emitEvent(retried, retryRequestedEvent(job.id, submission.deduplicated));
    });
    if (committed) {
      for (const callback of afterCommit) {
        await callback();
      }
    }
    return submission;
  }

  async overview(): Promise<JobOverview> {
    const jobs = this.runner.stored().map((job) => this.runner.live(jobView(this.runner.unfinishedJob(job.id) ?? job)));
    return jobOverview(jobs, {
      now: this.runner.now(),
      sources: this.options.sources,
      queueJoinOrder: (job) => this.runner.queueJoinOrder(job.id),
      hasDocument: (type, key) => this.options.hasDocument(type, key),
    });
  }

  dismiss(id: string): Promise<JobView> {
    return this.mutations.run(() => this.runDismiss(id));
  }

  private async runDismiss(id: string): Promise<JobView> {
    const job = this.options.store.get(id);
    if (!job || !this.runner.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const listed = await failedJobs(this.runner.stored(), {
      sources: this.options.sources, now: this.runner.now(), hasDocument: (type, key) => this.options.hasDocument(type, key),
    });
    if (!listed.some((candidate) => candidate.jobId === id)) {
      throw new CollectorError('job_not_dismissable', '只有失敗清單中的工作可以移除。');
    }
    const timestamp = this.runner.now().toISOString();
    const dismissed: CollectionJob = { ...job, dismissedAt: timestamp, updatedAt: timestamp };
    await this.options.store.commit([dismissed]);
    this.runner.emitEvent(dismissed, { eventType: 'job.dismissed', message: '已從失敗清單移除。' });
    return jobView(this.requireStored(id));
  }

  summary(since: string): JobSummary {
    return jobSummary(this.runner.stored(), since);
  }

  /**
   * Stops starting queued steps, aborts the steps waiting for their turn, and resolves once the
   * steps already running have finished, with a function that lifts the hold. Queued jobs keep
   * their place and continue after the last hold is lifted.
   */
  hold(): Promise<() => void> {
    return this.runner.hold();
  }

  /** Number of top-level jobs that are queued, running or waiting for their items. */
  unfinishedCount(): number {
    return this.runner.unfinishedCount();
  }

  /** True while any job of this Vault is queued, running or waiting for its items. */
  isBusy(): boolean {
    return this.runner.isBusy();
  }

  /** Resolves when the job finishes, fails or is interrupted. */
  whenSettled(id: string): Promise<JobView> {
    return this.runner.whenSettled(id);
  }

  /** Called once when the Vault opens, before the scheduler starts. */
  resume(): Promise<void> {
    return this.runner.resume();
  }

  /** Waits for running steps, then records what is left as interrupted with `message`. */
  close(message?: string, stop?: JobStopKind): Promise<void> {
    return this.runner.close(message, stop);
  }

  private requireStored(id: string): CollectionJob {
    const job = this.options.store.get(id);
    if (!job) throw new Error(`Job ${id} is missing from the job store`);
    return job;
  }
}
