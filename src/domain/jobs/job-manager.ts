import type { JobListQuery } from '../../shared/api/api-routes.js';
import type { DocumentStatus } from '../../shared/documents/document-types.js';
import type { CollectionPause } from '../../shared/jobs/collection-pause.js';
import { isRetryable, roleOf, subscriptionOf, workKey } from '../../shared/jobs/job-role.js';
import type {
  ChannelJobTrigger,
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
import type { Timers } from '../../shared/lib/time.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type { ItemRef, SubscriptionTarget, UrlCollectionDefinition } from '../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type { SubscriptionSettings } from '../../shared/subscriptions/subscription-types.js';
import type { Pacing } from '../pacing/index.js';
import type { Connectivity } from './connectivity.js';
import { retryRequestedEvent } from './job-activity.js';
import {
  checkJobsBySubscription,
  failedJobs,
  isRole,
  jobOverview,
  jobPage,
  jobSummary,
  jobView,
  subscriptionWork,
  type SubscriptionWorkReport,
} from './job-board.js';
import type { JobExecutor } from './job-executor.js';
import { JobRunner, type JobLimits, type RetryPolicy } from './job-runner.js';
import type { JobStore } from './job-store.js';
import type { SubscriptionPort } from './subscription-port.js';
import { SubscriptionReports } from './subscription-reports.js';

export type { JobLimits, RetryPolicy } from './job-runner.js';
export { DEFAULT_JOB_LIMITS, DEFAULT_RETRY_POLICY } from './job-runner.js';

export interface JobManagerOptions {
  vaultPath: string;
  vaultId: string;
  store: JobStore;
  sources: SourceRegistry;
  executors: ReadonlyMap<string, JobExecutor>;
  log: LogWriter;
  /** Checks whether a document already exists in the Vault, used by failed-job board filtering. */
  hasDocument: (type: string, key: string) => Promise<boolean>;
  subscriptions?: SubscriptionPort;
  limits?: Partial<JobLimits>;
  retry?: Partial<RetryPolicy>;
  now?: () => Date;
  createId?: () => string;
  timers?: Timers;
  pacing?: readonly Pacing[];
  recentTarget?: (type: string, url: string) => SubscriptionTarget | undefined;
  pause?: CollectionPause;
  connectivity?: Pick<Connectivity, 'confirm'>;
}

export class JobManager {
  private readonly runner: JobRunner;
  private readonly reports: SubscriptionReports;

  constructor(private readonly options: JobManagerOptions) {
    this.reports = new SubscriptionReports({
      sources: options.sources,
      log: options.log,
      port: () => this.subscriptions,
      parentOf: (id) => this.runner.parentOf(id),
      classify: (job, error) => this.runner.classify(job, error),
      failureLabel: (type, code) => options.sources.get(type)?.failureLabels?.[code],
      stoppedCheck: (id) => this.runner.isStopped(id),
      event: (job, entry) => this.runner.emitEvent(job, entry),
    });
    this.runner = new JobRunner({
      vaultPath: options.vaultPath,
      vaultId: options.vaultId,
      store: options.store,
      sources: options.sources,
      executors: options.executors,
      log: options.log,
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.createId ? { createId: options.createId } : {}),
      ...(options.timers ? { timers: options.timers } : {}),
      ...(options.pacing ? { pacing: options.pacing } : {}),
      ...(options.pause ? { pause: options.pause } : {}),
      ...(options.connectivity ? { connectivity: options.connectivity } : {}),
      hooks: {
        onJobCompleted: async (job, result) => {
          if (roleOf(options.sources, job) !== 'item') return;
          if (result.outcome === 'created' || result.outcome === 'existing') {
            await this.reports.collected(job);
          } else if (result.outcome === 'skipped' && result.skipReason === 'out_of_range') {
            await this.reports.outOfRange(job);
          }
        },
        onJobFailed: async (job, error, failureClass) => {
          await this.reports.failed(job, error, failureClass);
        },
        onChildrenStopped: (job, reason) => {
          if (roleOf(options.sources, job) === 'check' && job.source.id) {
            this.stopSubscription(job.source.type, job.source.id, reason);
          }
        },
        beforeSettle: (job, state, result, error, finishedAt) => {
          const end = this.reports.checkEnd({ ...job, state, result, error, finishedAt });
          if (!end) return null;
          return async () => {
            try {
              await this.subscriptions.checkEnded(job.source.type, job.source.id!, end);
            } catch (reason: unknown) {
              this.options.log.write({ level: 'error', source: 'jobs', message: 'Subscription check record update failed', error: reason });
            }
          };
        },
      },
    });
  }

  get vaultPath(): string { return this.runner.vaultPath; }

  /** `documentStatus` applies to a single item's address; a subscription address starts with the source type's defaults. */
  async submit(type: string, url: string, documentStatus: DocumentStatus = 'published'): Promise<JobSubmission> {
    const input = this.requireUrlCollection(type).classify(url);
    return input.kind === 'item' ? this.submitItem(type, input.ref.url, documentStatus) : this.submitSubscriptionAdd(type, input.url);
  }

  async submitItem(type: string, url: string, documentStatus: DocumentStatus = 'published'): Promise<JobSubmission> {
    const collection = this.requireUrlCollection(type);
    const submission = this.enqueueItem(type, collection.parseItem(url), { parentId: null, documentStatus });
    await this.runner.flushThenPump();
    return submission;
  }

  /**
   * A new subscription starts with `settings`, the source type's defaults when omitted; an existing
   * subscription keeps its own state and settings.
   */
  async submitSubscriptionAdd(type: string, url: string, settings?: SubscriptionSettings): Promise<JobSubmission> {
    const collection = this.requireUrlCollection(type);
    const input = collection.classify(url);
    const kind = this.options.sources.jobKind(type, 'add');
    const declared = this.options.sources.subscription(type);
    if (input.kind !== 'subscription' || !kind || !declared) {
      throw new CollectorError('invalid_subscription', collection.prompts.subscriptionInputHint);
    }
    const accepted = settings ?? declared.defaults;
    const target = this.options.recentTarget?.(type, input.url);
    const submission = this.runner.enqueue({
      kind,
      type,
      source: { id: null, url: input.url, title: target?.title ?? null },
      parentId: null,
      scope: { trigger: 'subscribe' },
      checkpoint: { settings: { ...accepted }, ...(target ? { target: { id: target.id, title: target.title, url: target.url } } : {}) },
    });
    await this.runner.flushThenPump();
    return submission;
  }

  /** Only the subscriptions dispatch checks. */
  async submitCheck(type: string, subscription: SubscriptionTarget, trigger: ChannelJobTrigger): Promise<JobSubmission> {
    const kind = this.options.sources.jobKind(type, 'check');
    if (!kind) throw new Error(`Source type ${type} has no check jobs`);
    return this.runner.submit({
      kind,
      type,
      source: { id: subscription.id, url: subscription.url, title: subscription.title },
      parentId: null,
      scope: { trigger },
    });
  }

  get(id: string): JobView {
    return this.runner.get(id);
  }

  list(query: JobListQuery = {}): JobPage {
    return jobPage(this.runner.stored(), query, (job) => this.runner.live(job));
  }

  /** Grouped by subscription ID, each group newest first. */
  checkJobs(type: string): Map<string, JobView[]> {
    return checkJobsBySubscription(this.options.sources, this.runner.stored(), type);
  }

  /** `adds` are the subscription requests still resolving or subscribing, oldest first. */
  subscriptionWork(type: string): SubscriptionWorkReport {
    return subscriptionWork(this.runner.unfinished(), type, {
      sources: this.options.sources,
      stopped: (id) => this.runner.isStopped(id),
      live: (job) => this.runner.live(job),
      parentOf: this.runner.parentOf,
    });
  }

  stopSubscription(type: string, id: string, reason: SkipReason): void {
    for (const job of this.runner.unfinished()) {
      if (!isRole(this.options.sources, job, type, 'check') || job.source.id !== id) continue;
      this.runner.stop(job.id, reason);
    }
    for (const item of this.runner.unfinished()) {
      if (!isRole(this.options.sources, item, type, 'item') || subscriptionOf(this.options.sources, item, this.runner.parentOf) !== id) continue;
      this.runner.stop(item.id, reason, { running: reason === 'subscription_removed' });
    }
    this.runner.yieldKey(workKey(type, 'check', id));
    this.runner.flushAsync();
  }

  async retry(id: string): Promise<JobSubmission> {
    const job = this.options.store.get(id);
    if (!job || !this.runner.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const type = job.source.type;
    const role = roleOf(this.options.sources, job);
    const definition = this.options.sources.definition(type);
    const collection = definition?.urlCollection;
    if (!role || !definition || !collection || !this.runner.hasExecutor(job.kind)) {
      throw new CollectorError('job_not_retryable', '這個工作無法重試。');
    }
    const { noun } = definition.item;
    const target = collection.subscription?.targetNoun ?? '訂閱';
    if (job.parentId !== null) {
      throw new CollectorError('job_not_retryable', `${target}收集中的${noun}隨${target}工作處理，請重試${target}工作。`);
    }
    if (!isRetryable(this.options.sources, job)) throw new CollectorError('job_not_retryable', `只有失敗或有${noun}失敗的工作可以重試。`);
    let submission: JobSubmission;
    if (role === 'item') {
      const ref = job.source.id
        ? { key: job.source.id, url: job.source.url, title: job.source.title }
        : collection.parseItem(job.source.url);
      submission = this.enqueueItem(type, ref, {
        parentId: null, documentStatus: job.documentStatus ?? 'published', retryOf: job.id, title: job.source.title,
      });
    } else if (role === 'add') {
      const settings = this.acceptedSettings(job);
      submission = this.runner.enqueue({
        kind: job.kind,
        type,
        source: { id: null, url: job.source.url, title: null },
        parentId: null,
        scope: { trigger: 'subscribe' },
        checkpoint: { settings: { ...settings } },
        retryOf: job.id,
      });
    } else {
      if (!this.options.subscriptions || !job.source.id) throw new CollectorError('job_not_retryable', '這個工作無法重試。');
      submission = await this.subscriptions.checkNow(type, job.source.id);
      const started = this.runner.unfinishedJob(submission.job.id);
      if (started && !submission.deduplicated) {
        this.runner.updateActive(started.id, { retryOf: job.id });
        submission = { ...submission, job: this.get(started.id) };
      }
    }
    this.updateStored(job, { retriedBy: submission.job.id, updatedAt: this.runner.now().toISOString() });
    const retried = this.runner.unfinishedJob(submission.job.id) ?? this.requireStored(submission.job.id);
    this.runner.emitEvent(retried, retryRequestedEvent(job.id, submission.deduplicated));
    await this.runner.flushThenPump();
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

  async dismiss(id: string): Promise<JobView> {
    const job = this.options.store.get(id);
    if (!job || !this.runner.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const listed = await failedJobs(this.runner.stored(), {
      sources: this.options.sources, now: this.runner.now(), hasDocument: (type, key) => this.options.hasDocument(type, key),
    });
    if (!listed.some((candidate) => candidate.id === id)) {
      throw new CollectorError('job_not_dismissable', '只有失敗清單中的工作可以移除。');
    }
    const timestamp = this.runner.now().toISOString();
    this.updateStored(job, { dismissedAt: timestamp, updatedAt: timestamp });
    this.runner.emitEvent(job, { eventType: 'job.dismissed', message: '已從失敗清單移除。' });
    await this.options.store.flush();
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

  private get subscriptions(): SubscriptionPort {
    const port = this.options.subscriptions;
    if (!port) throw new Error('This job manager runs no subscription work');
    return port;
  }

  private requireUrlCollection(type: string): UrlCollectionDefinition<SubscriptionSettings> {
    const collection = this.options.sources.urlCollectionDefinition(type);
    const itemKind = this.options.sources.jobKind(type, 'item');
    if (!collection || !itemKind || !this.runner.hasExecutor(itemKind)) {
      throw new Error(`Source type ${type} does not collect by address or is not assembled`);
    }
    return collection;
  }

  private enqueueItem(
    type: string,
    ref: Pick<ItemRef, 'key' | 'url'>,
    { parentId, title = null, documentStatus, publishedNotBefore, retryOf }: {
      parentId: string | null;
      documentStatus: DocumentStatus;
      title?: string | null;
      publishedNotBefore?: string;
      retryOf?: string;
    },
  ): JobSubmission {
    const kind = this.options.sources.jobKind(type, 'item');
    if (!kind) throw new Error(`Source type ${type} has no item jobs`);
    return this.runner.enqueue({
      kind,
      type,
      source: { id: ref.key, url: ref.url, title },
      parentId,
      documentStatus,
      ...(publishedNotBefore !== undefined ? { publishedNotBefore } : {}),
      ...(retryOf !== undefined ? { retryOf } : {}),
    });
  }

  private acceptedSettings(job: CollectionJob): SubscriptionSettings {
    const declared = this.options.sources.subscription(job.source.type);
    if (!declared) throw new Error(`Source type ${job.source.type} has no subscriptions`);
    return job.checkpoint?.settings ?? { ...declared.defaults };
  }

  private requireStored(id: string): CollectionJob {
    const job = this.options.store.get(id);
    if (!job) throw new Error(`Job ${id} is missing from the job store`);
    return job;
  }

  private updateStored(job: CollectionJob, patch: Partial<CollectionJob>): void {
    Object.assign(job, patch);
    this.options.store.put(job);
  }
}
