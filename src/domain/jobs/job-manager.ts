import { randomUUID } from 'node:crypto';
import type { DocumentCollector } from '../../shared/documents/document-collector.js';
import type { DocumentStatus } from '../../shared/documents/document-types.js';
import type { CollectionPause } from '../../shared/jobs/collection-pause.js';
import type { Connectivity } from './connectivity.js';
import { isRetryable, jobEventSubject, jobKey, roleOf, subscriptionOf, workKey } from '../../shared/jobs/job-role.js';
import { collectsByUrl, type SourceDeclarations, type SourceRegistry } from '../../shared/sources/source-registry.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type {
  ChannelJobTrigger,
  CollectionJob,
  JobError,
  JobItem,
  JobOverview,
  JobPage,
  JobPhase,
  JobResult,
  JobStopKind,
  JobSubmission,
  JobView,
  JobSummary,
  SkipReason,
} from '../../shared/jobs/job-types.js';
import type { JobListQuery } from '../../shared/api/api-routes.js';
import type { SubscriptionSettings } from '../../shared/subscriptions/subscription-types.js';
import type { Pacing, PacingEvent } from '../pacing/index.js';
import type {
  FailureClass, ItemPreview, ItemRef, SourcePlugin, SubscriptionPlugin, SubscriptionTarget, UrlCollectingPlugin,
} from '../../shared/sources/source-contract.js';
import { limitText, redact } from '../../shared/lib/redact.js';
import { systemTimers, type Timers } from '../../shared/lib/time.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import {
  checkJobsBySubscription, failedJobs, isRole, jobOverview, jobPage, jobSummary, jobView, subscriptionWork, type SubscriptionWorkReport,
} from './job-board.js';
import type { JobStore } from './job-store.js';
import type { SubscriptionPort } from './subscription-port.js';
import { JobWaits, type WaitCondition } from './job-waits.js';
import { JobQueue, type QueuePlace } from './job-queue.js';
import { type InterruptedJob, resumeInterrupted, resumedRecord } from './job-recovery.js';
import { SubscriptionReports } from './subscription-reports.js';
import { CheckItems } from './check-items.js';
import { JobKeys } from './job-keys.js';
import {
  attemptsExhaustedError, cooldownEndedEvent, deferredEvent, discoveredEvent, rateLimitedEvent, resumedEvent, retryRequestedEvent,
  retryScheduledEvent, settledEvent, startedEvent, type JobEventEntry, type SourceWords,
} from './job-activity.js';

export interface JobLimits {
  discovery: number;
  capture: number;
  /** Jobs waiting in both queues together; further submissions are refused. */
  maxQueued: number;
}

export const DEFAULT_JOB_LIMITS: JobLimits = { discovery: 1, capture: 1, maxQueued: 500 };

export interface RetryPolicy {
  /** Attempts in total, the first one included. */
  maxAttempts: number;
  /** Wait before each retry; the last value repeats when attempts outnumber it. */
  delaysMs: number[];
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 3, delaysMs: [30_000, 120_000] };

const COOLDOWN_WITHOUT_END_MS = 5 * 60_000;

export interface JobManagerOptions {
  vaultPath: string;
  vaultId: string;
  store: JobStore;
  sources: SourceRegistry;
  plugins: readonly SourcePlugin[];
  documents: DocumentCollector;
  log: LogWriter;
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
  private readonly limits: JobLimits;
  private readonly retryPolicy: RetryPolicy;
  private readonly waits: JobWaits;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly jobs = new Map<string, CollectionJob>();
  private readonly keys = new JobKeys();
  private readonly checkItems: CheckItems;
  private readonly queue = new JobQueue();
  private readonly reports: SubscriptionReports;
  private runningDiscovery = 0;
  private runningCapture = 0;
  private readonly running = new Set<Promise<void>>();
  private readonly settleWaiters = new Map<string, Array<(job: JobView) => void>>();
  private readonly stoppedRunning = new Map<string, SkipReason>();
  private closed = false;
  private resuming = false;
  private holds = 0;
  private waitingStepsAbort = new AbortController();
  private readonly plugins = new Map<string, UrlCollectingPlugin>();
  private readonly gates = new Map<string, Pacing>();
  private readonly unsubscribePacing: Array<() => void> = [];
  private readonly unsubscribePause: (() => void) | undefined;

  constructor(private readonly options: JobManagerOptions) {
    this.limits = { ...DEFAULT_JOB_LIMITS, ...options.limits };
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.waits = new JobWaits({
      now: this.now,
      timers: options.timers ?? systemTimers,
      gates: this.gates,
      groupOf: (job) => this.groupOf(job),
      held: () => this.held,
      onCooldownEnded: (group) => this.endCooldown(group),
      onRetryDue: (id) => this.retryDue(id),
    });
    this.reports = new SubscriptionReports({
      sources: options.sources,
      log: options.log,
      port: () => this.subscriptions,
      parentOf: (id) => this.parentOf(id),
      classify: (job, error) => this.classify(job, error),
      failureLabel: (type, code) => this.plugin(type)?.failureLabels?.[code],
      stoppedCheck: (id) => this.stoppedRunning.has(id),
      event: (job, entry) => this.event(job, entry),
    });
    this.checkItems = new CheckItems({
      unfinished: (id) => this.jobs.get(id),
      update: (job, patch) => this.update(job, patch),
      complete: (check, result) => this.finish(check, 'completed', result, null),
    });
    for (const plugin of options.plugins.filter(collectsByUrl)) this.plugins.set(plugin.id, plugin);
    for (const gate of options.pacing ?? []) {
      this.gates.set(gate.group, gate);
      this.unsubscribePacing.push(gate.subscribe((event) => this.onPacing(gate.group, event)));
      const until = gate.status().cooldownUntil;
      if (until) this.enterCooldown(gate.group, until);
    }
    this.unsubscribePause = options.pause?.subscribe(({ paused }) => {
      if (paused) this.stopWaitingSteps('收集已暫停。');
      else this.continueSteps();
    });
  }

  private onPacing(group: string, event: PacingEvent): void {
    if (this.closed) return;
    const label = this.options.sources.pacingLabel(group);
    if (event.type === 'rate_limited') {
      this.recordEvent(rateLimitedEvent(group, label, event));
      this.enterCooldown(group, event.until);
      return;
    }
    this.recordEvent(cooldownEndedEvent(group, label));
    this.endCooldown(group);
  }

  private plugin(type: string): UrlCollectingPlugin | undefined {
    return this.plugins.get(type);
  }

  private wordsOf(type: string): SourceWords | undefined {
    const plugin = this.plugin(type);
    return plugin && { ...plugin.item, targetNoun: plugin.urlCollection.subscription?.targetNoun };
  }

  private requirePlugin(type: string): UrlCollectingPlugin {
    const plugin = this.plugins.get(type);
    if (!plugin) throw new Error(`Source type ${type} does not collect by address or is not assembled`);
    return plugin;
  }

  private requireSubscriptions(type: string): SubscriptionPlugin {
    const subscription = this.requirePlugin(type).urlCollection.subscription;
    if (!subscription) throw new Error(`Source type ${type} has no subscriptions`);
    return subscription;
  }

  private groupOf(job: CollectionJob): string | null {
    return this.plugins.get(job.source.type)?.urlCollection.pacing?.group ?? null;
  }

  private get subscriptions(): SubscriptionPort {
    const port = this.options.subscriptions;
    if (!port) throw new Error('This job manager runs no subscription work');
    return port;
  }

  private enterCooldown(group: string, until: string): void {
    if (this.waits.extendCooldown(group, until) === 'already_later') return;
    for (const job of this.jobs.values()) {
      if (job.state === 'queued' && this.groupOf(job) === group) this.markWaiting(job);
    }
  }

  private markWaiting(job: CollectionJob): void {
    const group = this.groupOf(job);
    const until = group ? this.waits.cooldownUntil(group) : null;
    if (!until || job.wait?.until === until) return;
    this.update(job, { wait: { reason: 'rate_limited', until } });
    this.checkItems.waitChanged(job);
  }

  private endCooldown(group: string): void {
    this.waits.endCooldown(group);
    if (this.closed) return;
    for (const job of this.jobs.values()) {
      if (!job.wait || this.groupOf(job) !== group) continue;
      this.clearWait(job);
    }
    this.pump();
  }

  private clearWait(job: CollectionJob): void {
    if (!job.wait) return;
    delete job.wait;
    this.update(job, {});
    this.checkItems.waitChanged(job);
  }

  get vaultPath(): string { return this.options.vaultPath; }

  private async flushThenPump(): Promise<void> {
    try {
      await this.options.store.flush();
    } finally {
      this.pump();
    }
  }

  private get vaultId(): string { return this.options.vaultId; }

  private owns(job: CollectionJob): boolean {
    return job.vaultPath === this.options.vaultPath && job.vaultId === this.vaultId;
  }

  /** `documentStatus` applies to a single item's address; a subscription address starts with the source type's defaults. */
  async submit(type: string, url: string, documentStatus: DocumentStatus = 'published'): Promise<JobSubmission> {
    const input = this.requirePlugin(type).urlCollection.classify(url);
    return input.kind === 'item' ? this.submitItem(type, input.ref.url, documentStatus) : this.submitSubscriptionAdd(type, input.url);
  }

  async submitItem(type: string, url: string, documentStatus: DocumentStatus = 'published'): Promise<JobSubmission> {
    const submission = this.enqueueItem(type, this.requirePlugin(type).urlCollection.parseItem(url), { parentId: null, documentStatus });
    await this.flushThenPump();
    return submission;
  }

  /** Reads an item's address before it is collected, ahead of background work; null for a type that reads nothing first. */
  async previewItem(type: string, ref: ItemRef, cancel?: AbortSignal): Promise<ItemPreview | null> {
    const collection = this.requirePlugin(type).urlCollection;
    return collection.previewItem ? collection.previewItem(ref, { priority: 'interactive', ...(cancel ? { signal: cancel } : {}) }) : null;
  }

  /**
   * A new subscription starts with `settings`, the source type's defaults when omitted; an existing
   * subscription keeps its own state and settings.
   */
  async submitSubscriptionAdd(type: string, url: string, settings?: SubscriptionSettings): Promise<JobSubmission> {
    const collection = this.requirePlugin(type).urlCollection;
    const input = collection.classify(url);
    const kind = this.options.sources.jobKind(type, 'add');
    const declared = this.options.sources.subscription(type);
    if (input.kind !== 'subscription' || !kind || !declared) {
      throw new CollectorError('invalid_subscription', collection.prompts.subscriptionInputHint);
    }
    const accepted = settings ?? declared.defaults;
    const target = this.options.recentTarget?.(type, input.url);
    const submission = this.enqueue(kind, type, workKey(type, 'add', input.url), {
      id: null, url: input.url, title: target?.title ?? null,
    }, null, {
      scope: { trigger: 'subscribe' },
      checkpoint: { settings: { ...accepted }, ...(target ? { target: { id: target.id, title: target.title, url: target.url } } : {}) },
    });
    await this.flushThenPump();
    return submission;
  }

  /** Only the subscriptions dispatch checks. */
  async submitCheck(type: string, subscription: SubscriptionTarget, trigger: ChannelJobTrigger): Promise<JobSubmission> {
    const submission = this.enqueueCheck(type, subscription, trigger);
    await this.flushThenPump();
    return submission;
  }

  get(id: string): JobView {
    const job = this.options.store.get(id);
    if (!job || !this.owns(job)) {
      throw new CollectorError('job_not_found', '找不到這個收集工作。');
    }
    return jobView(job);
  }

  list(query: JobListQuery = {}): JobPage {
    return jobPage(this.stored(), query, (job) => this.checkItems.live(job));
  }

  /** Grouped by subscription ID, each group newest first. */
  checkJobs(type: string): Map<string, JobView[]> {
    return checkJobsBySubscription(this.options.sources, this.stored(), type);
  }

  /** `adds` are the subscription requests still resolving or subscribing, oldest first. */
  subscriptionWork(type: string): SubscriptionWorkReport {
    return subscriptionWork([...this.jobs.values()], type, {
      sources: this.options.sources,
      stopped: (id) => this.stoppedRunning.has(id),
      live: (job) => this.checkItems.live(job),
      parentOf: this.parentOf,
    });
  }

  private stored(): CollectionJob[] {
    return this.options.store.list(this.options.vaultPath, this.vaultId);
  }

  stopSubscription(type: string, id: string, reason: SkipReason): void {
    for (const job of [...this.jobs.values()]) {
      if (!isRole(this.options.sources, job, type, 'check') || job.source.id !== id) continue;
      if (job.state === 'queued') {
        this.queue.remove(job.id, this.placeOf(job));
        this.finish(job, 'completed', { outcome: 'skipped', skipReason: reason }, null);
        continue;
      }
      this.stoppedRunning.set(job.id, reason);
    }
    for (const item of [...this.jobs.values()]) {
      if (!isRole(this.options.sources, item, type, 'item') || subscriptionOf(this.options.sources, item, this.parentOf) !== id) continue;
      if (item.state === 'queued') {
        this.queue.remove(item.id, this.placeOf(item));
        this.finish(item, 'completed', { outcome: 'skipped', skipReason: reason }, null);
      } else if (reason === 'subscription_removed') {
        this.stoppedRunning.set(item.id, reason);
      }
    }
    this.keys.yieldStoppedCheck(workKey(type, 'check', id));
    void this.options.store.flush().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Job store flush failed', error }));
  }

  async retry(id: string): Promise<JobSubmission> {
    const job = this.options.store.get(id);
    if (!job || !this.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const type = job.source.type;
    const role = roleOf(this.options.sources, job);
    const plugin = this.plugin(type);
    if (!role || !plugin) throw new CollectorError('job_not_retryable', '這個工作無法重試。');
    const { noun } = plugin.item;
    const target = plugin.urlCollection.subscription?.targetNoun ?? '訂閱';
    if (job.parentId !== null) {
      throw new CollectorError('job_not_retryable', `${target}收集中的${noun}隨${target}工作處理，請重試${target}工作。`);
    }
    if (!isRetryable(this.options.sources, job)) throw new CollectorError('job_not_retryable', `只有失敗或有${noun}失敗的工作可以重試。`);
    let submission: JobSubmission;
    if (role === 'item') {
      submission = this.enqueueItem(type, itemRefOf(job, plugin), {
        parentId: null, documentStatus: job.documentStatus ?? 'published', retryOf: job.id, title: job.source.title,
      });
    } else if (role === 'add') {
      const settings = this.acceptedSettings(job);
      submission = this.enqueue(job.kind, type, jobKey(this.options.sources, job), { id: null, url: job.source.url, title: null }, null, {
        scope: { trigger: 'subscribe' }, checkpoint: { settings: { ...settings } }, retryOf: job.id,
      });
    } else {
      if (!this.options.subscriptions || !job.source.id) throw new CollectorError('job_not_retryable', '這個工作無法重試。');
      submission = await this.subscriptions.checkNow(type, job.source.id);
      const started = this.jobs.get(submission.job.id);
      if (started && !submission.deduplicated) {
        this.update(started, { retryOf: job.id });
        submission = { ...submission, job: this.get(started.id) };
      }
    }
    this.updateStored(job, { retriedBy: submission.job.id, updatedAt: this.now().toISOString() });
    const retried = this.jobs.get(submission.job.id) ?? this.requireStored(submission.job.id);
    this.event(retried, retryRequestedEvent(job.id, submission.deduplicated));
    await this.flushThenPump();
    return submission;
  }

  async overview(): Promise<JobOverview> {
    const jobs = this.stored().map((job) => this.checkItems.live(jobView(this.jobs.get(job.id) ?? job)));
    return jobOverview(jobs, {
      now: this.now(),
      sources: this.options.sources,
      queueJoinOrder: (job) => this.queue.joinOrder(job.id),
      hasDocument: (type, key) => this.hasDocument(type, key),
    });
  }

  async dismiss(id: string): Promise<JobView> {
    const job = this.options.store.get(id);
    if (!job || !this.owns(job)) throw new CollectorError('job_not_found', '找不到這個收集工作。');
    const listed = await failedJobs(this.stored(), {
      sources: this.options.sources, now: this.now(), hasDocument: (type, key) => this.hasDocument(type, key),
    });
    if (!listed.some((candidate) => candidate.id === id)) {
      throw new CollectorError('job_not_dismissable', '只有失敗清單中的工作可以移除。');
    }
    const timestamp = this.now().toISOString();
    this.updateStored(job, { dismissedAt: timestamp, updatedAt: timestamp });
    this.event(job, { eventType: 'job.dismissed', message: '已從失敗清單移除。' });
    await this.options.store.flush();
    return jobView(this.requireStored(id));
  }

  private async hasDocument(type: string, key: string): Promise<boolean> {
    return (await this.options.documents.findExisting({ sourceType: type, sourceId: key })) !== null;
  }

  summary(since: string): JobSummary {
    return jobSummary(this.stored(), since);
  }

  recordEvent(entry: JobEventEntry): void {
    this.options.store.event({ ...entry, vaultPath: this.options.vaultPath, vaultId: this.vaultId, jobId: null });
  }

  /**
   * Stops starting queued steps, aborts the steps waiting for their turn, and resolves once the
   * steps already running have finished, with a function that lifts the hold. Queued jobs keep
   * their place and continue after the last hold is lifted.
   */
  async hold(): Promise<() => void> {
    this.holds += 1;
    this.stopWaitingSteps('收集步驟已暫停。');
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      this.continueSteps();
    };
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
    return release;
  }

  private requireStored(id: string): CollectionJob {
    const job = this.options.store.get(id);
    if (!job) throw new Error(`Job ${id} is missing from the job store`);
    return job;
  }

  private get held(): boolean {
    return this.holds > 0 || this.options.pause?.paused === true;
  }

  private stopWaitingSteps(message: string): void {
    if (!this.waitingStepsAbort.signal.aborted) this.waitingStepsAbort.abort(new CollectorError('vault_busy', message));
  }

  private continueSteps(): void {
    if (this.held) return;
    if (this.waitingStepsAbort.signal.aborted) this.waitingStepsAbort = new AbortController();
    this.pump();
  }

  /** Number of top-level jobs that are queued, running or waiting for their items. */
  unfinishedCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) if (job.parentId === null) count += 1;
    return count;
  }

  /** True while any job of this Vault is queued, running or waiting for its items. */
  isBusy(): boolean {
    return this.jobs.size > 0;
  }

  /** Resolves when the job finishes, fails or is interrupted. */
  whenSettled(id: string): Promise<JobView> {
    if (!this.jobs.has(id) && !this.keys.awaitsRecord(id)) return Promise.resolve(this.get(id));
    return new Promise((resolve) => {
      const waiters = this.settleWaiters.get(id) ?? [];
      waiters.push(resolve);
      this.settleWaiters.set(id, waiters);
    });
  }

  /** Called once when the Vault opens, before the scheduler starts. */
  async resume(): Promise<void> {
    if (this.closed) return;
    this.resuming = true;
    try {
      await resumeInterrupted({
        sources: this.options.sources,
        log: this.options.log,
        stored: () => this.stored(),
        runs: (type) => this.plugin(type) !== undefined,
        stopped: (type, id) => this.subscriptions.stopped(type, id),
        settle: (job, state, result, error) => {
          this.jobs.set(job.id, job);
          this.finish(job, state, result, error);
        },
        restore: (job) => this.restore(job),
      });
      await this.options.store.flush().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Resumed jobs are not written', error }));
    } finally {
      this.resuming = false;
    }
    this.pump();
  }

  private restore(stored: InterruptedJob): void {
    const job = resumedRecord(this.options.sources, stored, this.now().toISOString());
    this.jobs.set(job.id, job);
    this.keys.take(job.id, jobKey(this.options.sources, job));
    const waits = this.waits.unexpiredWaitsOf(job);
    const group = this.groupOf(job);
    if (job.wait) {
      if (group && waits.cooldown) this.enterCooldown(group, waits.cooldown.until);
      else delete job.wait;
    }
    this.options.store.put(job);
    this.event(job, resumedEvent(job.parentId, job.recovery.lastStop));
    this.markWaiting(job);
    if (waits.retry) this.waitFor(job, waits.retry);
    else this.requeue(job);
  }

  private updateStored(job: CollectionJob, patch: Partial<CollectionJob>): void {
    Object.assign(job, patch);
    this.options.store.put(job);
  }

  /** Waits for running steps, then records what is left as interrupted with `message`. */
  async close(message = '服務停止時工作尚未完成；已保存的內容保留。', stop: JobStopKind = 'shutdown'): Promise<void> {
    this.closed = true;
    this.waitingStepsAbort.abort(new CollectorError('vault_busy', '服務正在停止。'));
    for (const unsubscribe of this.unsubscribePacing) unsubscribe();
    this.unsubscribePause?.();
    this.waits.close();
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
    for (const job of [...this.jobs.values()]) {
      this.options.store.interrupt(job, message, { stop });
      this.release(job);
      this.notifySettled(this.requireStored(job.id));
    }
    this.queue.clear();
    await this.options.store.flush().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Interrupted jobs are not written', error }));
  }

  private enqueueItem(
    type: string, ref: Pick<ItemRef, 'key' | 'url'>,
    { parentId, title = null, ...extra }: { parentId: string | null; documentStatus: DocumentStatus; title?: string | null }
      & Pick<CollectionJob, 'publishedNotBefore' | 'retryOf'>,
  ): JobSubmission {
    return this.enqueue(this.options.sources.jobKind(type, 'item')!, type, workKey(type, 'item', ref.key), {
      id: ref.key, url: ref.url, title,
    }, parentId, extra);
  }

  private enqueueCheck(type: string, subscription: SubscriptionTarget, trigger: ChannelJobTrigger): JobSubmission {
    const kind = this.options.sources.jobKind(type, 'check');
    if (!kind) throw new Error(`Source type ${type} has no check jobs`);
    return this.enqueue(kind, type, workKey(type, 'check', subscription.id), {
      id: subscription.id, url: subscription.url, title: subscription.title,
    }, null, { scope: { trigger } });
  }

  private enqueue(
    kind: string,
    type: string,
    key: string,
    source: Omit<CollectionJob['source'], 'type'>,
    parentId: string | null,
    extra: Pick<CollectionJob, 'scope' | 'publishedNotBefore' | 'documentStatus' | 'checkpoint' | 'retryOf'> = {},
  ): JobSubmission {
    if (this.closed) throw new CollectorError('vault_busy', '服務正在停止，無法接受新的收集工作。');
    const activeId = this.keys.holder(key);
    if (activeId) return { job: this.get(activeId), deduplicated: true };
    if (this.queue.size >= this.limits.maxQueued) {
      throw new CollectorError('queue_full', '等待中的收集工作已達上限，請等目前的工作完成後再試。');
    }
    const timestamp = this.now().toISOString();
    const job: CollectionJob = {
      id: this.createId(),
      kind,
      state: 'queued',
      phase: null,
      vaultPath: this.options.vaultPath,
      vaultId: this.vaultId,
      parentId,
      source: { type, ...source },
      createdAt: timestamp,
      startedAt: null,
      finishedAt: null,
      updatedAt: timestamp,
      progress: null,
      ...extra,
      items: null,
      result: null,
      error: null,
    };
    this.jobs.set(job.id, job);
    this.keys.take(job.id, key);
    this.requeue(job);
    this.markWaiting(job);
    this.options.store.put(job);
    this.event(job, { eventType: 'job.accepted', message: '已接受收集工作。', ...(job.retryOf ? { retryOf: job.retryOf } : {}) });
    return { job: jobView(structuredClone(job)), deduplicated: false };
  }

  private requeue(job: CollectionJob, front = false): void {
    this.queue.add(job.id, this.placeOf(job), front);
  }

  private placeOf(job: CollectionJob): QueuePlace {
    return roleOf(this.options.sources, job) === 'item' ? { line: 'capture', lane: job.parentId ?? job.id } : { line: 'discovery' };
  }

  private waitFor(job: CollectionJob, condition: WaitCondition): void {
    if (this.closed) return;
    if (condition.kind === 'retry') {
      this.waits.startRetry(job.id, condition.until);
      return;
    }
    this.checkItems.waitChanged(job);
    this.requeue(job, true);
  }

  private retryDue(id: string): void {
    const job = this.jobs.get(id);
    if (this.closed || !job) return;
    this.requeue(job);
    this.pump();
  }

  private returnToQueue(job: CollectionJob): void {
    this.update(job, { state: 'queued' });
    this.waitFor(job, { kind: 'held' });
  }

  private deferForCooldown(job: CollectionJob, retryAt: string | undefined): void {
    const group = this.groupOf(job);
    const until = retryAt ?? (group ? this.waits.cooldownUntil(group) : null)
      ?? new Date(this.now().getTime() + COOLDOWN_WITHOUT_END_MS).toISOString();
    if (group) this.enterCooldown(group, until);
    this.update(job, { state: 'queued', wait: { reason: 'rate_limited', until } });
    const label = group ? this.options.sources.pacingLabel(group) : this.plugin(job.source.type)?.label ?? job.source.type;
    this.event(job, deferredEvent(label, until, job.phase));
    this.waitFor(job, { kind: 'cooldown', until });
  }

  private async handledInterruption(job: CollectionJob, error: unknown, signal: AbortSignal): Promise<boolean> {
    if (error instanceof CollectorError && error.code === 'network_error' && !this.options.pause?.paused && !(signal.aborted && error === signal.reason)) {
      await this.options.connectivity?.confirm();
      if (this.closed) return true;
    }
    if (signal.aborted && error === signal.reason) {
      if (!this.closed) this.returnToQueue(job);
      return true;
    }
    if (this.options.pause?.paused && error instanceof CollectorError && this.classify(job, error) === 'retry_now') {
      if (!this.closed) this.returnToQueue(job);
      return true;
    }
    if (error instanceof CollectorError && this.classify(job, error) === 'rate_limited') {
      if (!this.closed) this.deferForCooldown(job, error.retryAt);
      return true;
    }
    return false;
  }

  private ready(id: string): boolean {
    const job = this.jobs.get(id);
    return !job || this.waits.conditionOf(job) === null;
  }

  private pump(): void {
    if (this.closed || this.resuming) return;
    while (this.runningDiscovery < this.limits.discovery) {
      const id = this.queue.nextDiscovery((candidate) => this.ready(candidate));
      if (!id) break;
      this.runningDiscovery += 1;
      this.track(this.runDiscovery(id).finally(() => { this.runningDiscovery -= 1; this.pump(); }));
    }
    while (this.runningCapture < this.limits.capture) {
      const id = this.queue.nextCapture((candidate) => this.ready(candidate));
      if (!id) break;
      this.runningCapture += 1;
      this.track(this.runItem(id).finally(() => { this.runningCapture -= 1; this.pump(); }));
    }
  }

  private track(work: Promise<void>): void {
    this.running.add(work);
    void work.finally(() => this.running.delete(work)).catch(() => undefined);
  }

  private async runItem(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    const savedEarlier = job.checkpoint?.savedDocumentId !== undefined || job.phase === 'save';
    if (this.stoppedRunning.get(job.id) === 'subscription_removed') {
      this.finish(job, 'completed', { outcome: 'skipped', skipReason: 'subscription_removed' }, null);
      return;
    }
    const { signal } = this.waitingStepsAbort;
    this.start(job, 'capture');
    try {
      const plugin = this.requirePlugin(job.source.type);
      const ref = itemRefOf(job, plugin);
      const key = { sourceType: plugin.id, sourceId: ref.key };
      const { documents } = this.options;
      let document = await documents.findExisting(key);
      let outcome: 'created' | 'existing' = document && savedEarlier ? 'created' : 'existing';
      if (!document && await documents.isDeletedFor(key, { explicitAt: explicitRequestTime(this.options.sources, job) })) {
        this.finish(job, 'completed', { outcome: 'skipped', skipReason: 'deleted' }, null);
        return;
      }
      if (!document) {
        const subscription = this.reports.targetOf(job);
        const captured = await plugin.urlCollection.captureItem(ref, {
          ...(job.publishedNotBefore ? { publishedNotBefore: job.publishedNotBefore } : {}),
          ...(subscription ? { subscription } : {}),
          signal,
        });
        if (this.stoppedRunning.get(job.id) === 'subscription_removed') {
          this.finish(job, 'completed', { outcome: 'skipped', skipReason: 'subscription_removed' }, null);
          return;
        }
        this.update(job, { phase: 'save', source: { ...job.source, title: captured.title, publisher: captured.publisher.name } });
        await this.options.store.flush();
        const saved = await documents.save({ sourceType: plugin.id, ...captured }, {
          explicitAt: explicitRequestTime(this.options.sources, job), status: job.documentStatus ?? 'published',
        });
        document = saved.document;
        outcome = 'created';
        this.update(job, { checkpoint: { ...job.checkpoint, savedDocumentId: document.id } });
        this.event(job, {
          eventType: 'document.saved', message: '文件已保存。', phase: 'save', documentId: document.id,
        });
      }
      this.update(job, { phase: 'index', source: { ...job.source, title: document.title } });
      const index = await documents.index(document);
      if (index.deleted) {
        this.finish(job, 'completed', { outcome: 'skipped', skipReason: 'deleted' }, null);
        return;
      }
      if (!index.indexed) {
        this.event(job, {
          eventType: 'document.index_failed', message: '文件已保存，搜尋更新失敗。',
          phase: 'index', documentId: document.id,
        });
      }
      await this.reports.collected(job);
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, 'completed', {
        outcome, documentId: document.id, saved: true, indexed: index.indexed,
        ...(index.message ? { indexMessage: index.message } : {}),
      }, null);
    } catch (error) {
      if (error instanceof CollectorError && (error.code === 'out_of_range' || error.code === 'document_deleted')) {
        if (error.code === 'out_of_range') await this.reports.outOfRange(job);
        this.finish(job, 'completed', { outcome: 'skipped', skipReason: error.code === 'out_of_range' ? 'out_of_range' : 'deleted' }, null);
        return;
      }
      if (await this.handledInterruption(job, error, signal)) return;
      await this.failOrRetry(job, redactedJobError(error), diagnosticDetail(error));
    }
  }

  private async runDiscovery(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    const { signal } = this.waitingStepsAbort;
    try {
      if (roleOf(this.options.sources, job) === 'add') await this.addSubscription(job, signal);
      else await this.discover(job, signal);
    } catch (error) {
      if (this.closed) return;
      if (await this.handledInterruption(job, error, signal)) return;
      await this.failOrRetry(job, redactedJobError(error), diagnosticDetail(error));
    }
  }

  private async failOrRetry(job: CollectionJob, error: JobError, detail?: string): Promise<void> {
    const attempts = (job.retry?.attempts ?? 0) + 1;
    const failureClass = this.classify(job, error);
    if (failureClass !== 'retry_now') {
      await this.reports.failed(job, error, failureClass);
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, 'failed', { outcome: 'failed' }, error, detail);
      return;
    }
    const maxAttempts = this.retryPolicy.maxAttempts;
    if (attempts >= maxAttempts) {
      this.update(job, { retry: { attempts, maxAttempts, nextAttemptAt: null, lastError: error } });
      this.checkItems.retryChanged(job);
      await this.reports.failed(job, error, 'retry_next_check');
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, 'failed', { outcome: 'failed' }, attemptsExhaustedError(error, attempts), detail);
      return;
    }
    const delays = this.retryPolicy.delaysMs;
    const delay = delays[Math.min(attempts - 1, delays.length - 1)] ?? 0;
    const nextAttemptAt = new Date(this.now().getTime() + delay).toISOString();
    this.update(job, { state: 'queued', retry: { attempts, maxAttempts, nextAttemptAt, lastError: error } });
    this.event(job, retryScheduledEvent(error, attempts, nextAttemptAt, job.phase, detail));
    this.checkItems.retryChanged(job);
    this.waitFor(job, { kind: 'retry', until: nextAttemptAt });
  }

  private async addSubscription(job: CollectionJob, signal: AbortSignal): Promise<void> {
    this.start(job, 'resolve');
    const target = job.checkpoint?.target ?? await this.requireSubscriptions(job.source.type).resolveTarget(job.source.url, { signal });
    if (this.closed) return;
    const result = await this.subscriptions.subscribe(job.source.type, target, this.acceptedSettings(job));
    const { subscription, check } = result;
    this.update(job, { source: { ...job.source, id: subscription.id, title: subscription.title } });
    this.finish(job, 'completed', {
      outcome: result.outcome, subscriptionId: subscription.id, ...(check ? { followUpJobId: check.job.id } : {}),
    }, null);
  }

  private acceptedSettings(job: CollectionJob): SubscriptionSettings {
    const declared = this.options.sources.subscription(job.source.type);
    if (!declared) throw new Error(`Source type ${job.source.type} has no subscriptions`);
    return job.checkpoint?.settings ?? { ...declared.defaults };
  }

  private async discover(job: CollectionJob, signal: AbortSignal): Promise<void> {
    this.start(job, 'discover');
    const type = job.source.type;
    const id = job.source.id!;
    const { item } = this.requirePlugin(type);
    const subscription = this.requireSubscriptions(type);
    const plan = await this.subscriptions.planCheck(type, id, this.now());
    if ('stopped' in plan) {
      this.finish(job, 'completed', { outcome: 'skipped', skipReason: plan.stopped }, null);
      return;
    }
    const target = { ...plan.target, title: job.source.title ?? plan.target.title, url: job.source.url };
    const discovery = await plan.select(
      subscription.listSubscriptionItems(target, { signal }),
      (key) => this.options.documents.isKnown({ sourceType: type, sourceId: key }),
    );
    if (this.closed) return;
    const reason = this.stoppedRunning.get(job.id) ?? await this.subscriptions.stopped(type, id);
    if (reason) {
      this.finish(job, 'completed', { outcome: 'skipped', skipReason: reason }, null);
      return;
    }
    this.event(job, discoveredEvent(discovery.items.length, item));
    const items: JobItem[] = discovery.items.map((found) => {
      const title = found.title ?? '';
      const item: JobItem = {
        sourceId: found.key, title, url: found.url, jobId: null, state: 'queued', outcome: null, error: null,
      };
      try {
        const submission = this.enqueueItem(type, found, {
          parentId: job.id, documentStatus: plan.documentStatus, publishedNotBefore: discovery.publishedNotBefore, title: title || null,
        });
        item.jobId = submission.job.id;
        item.state = submission.job.state;
        if (submission.job.wait) item.wait = submission.job.wait;
      } catch (error) {
        item.state = 'failed';
        item.error = redactedJobError(error);
      }
      return item;
    });
    this.update(job, { phase: 'capture', ...this.checkItems.follow(job, items) });
    await this.options.store.flush();
    if (this.stoppedRunning.has(job.id)) {
      this.checkItems.completeIfDone(job);
      return;
    }
    const stopped = await this.subscriptions.checked(type, id, {
      candidates: new Set(discovery.candidates), collecting: new Set(discovery.items.map((item) => item.key)),
    });
    if (stopped) this.stopSubscription(type, id, stopped);
    if (this.jobs.has(job.id)) this.checkItems.completeIfDone(job);
  }

  private readonly parentOf = (id: string): CollectionJob | undefined => this.jobs.get(id) ?? this.options.store.get(id);

  private start(job: CollectionJob, phase: JobPhase): void {
    const timestamp = this.now().toISOString();
    const firstStart = job.startedAt === null;
    if (job.wait) delete job.wait;
    this.update(job, {
      state: 'running', phase, startedAt: job.startedAt ?? timestamp,
      ...(job.retry ? { retry: { ...job.retry, nextAttemptAt: null } } : {}),
    });
    this.checkItems.retryChanged(job);
    this.checkItems.waitChanged(job);
    this.event(job, startedEvent(roleOf(this.options.sources, job), job.parentId, firstStart, phase));
  }

  private finish(job: CollectionJob, state: 'completed' | 'failed', result: JobResult, error: JobError | null, detail?: string): void {
    const finishedAt = this.now().toISOString();
    const end = this.reports.checkEnd({ ...job, state, result, error, finishedAt });
    if (!end) {
      this.settle(job, state, result, error, finishedAt, detail);
      return;
    }
    this.keys.holdUntilRecorded(job.id);
    this.release(job);
    this.track(Promise.resolve()
      .then(() => this.subscriptions.checkEnded(job.source.type, job.source.id!, end))
      .catch((reason: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Subscription check record update failed', error: reason }))
      .then(() => {
        this.keys.recorded(job.id);
        this.settle(job, state, result, error, finishedAt, detail);
      }));
  }

  private settle(job: CollectionJob, state: 'completed' | 'failed', result: JobResult, error: JobError | null, finishedAt: string, detail?: string): void {
    this.update(job, { state, result, error, finishedAt });
    this.event(job, settledEvent({
      job, role: roleOf(this.options.sources, job), words: this.wordsOf(job.source.type), state, result, error, detail,
    }));
    this.release(job);
    const settled = this.requireStored(job.id);
    this.checkItems.settled(settled);
    this.notifySettled(settled);
  }

  private release(job: CollectionJob): void {
    this.waits.endRetry(job.id);
    this.jobs.delete(job.id);
    this.stoppedRunning.delete(job.id);
    this.queue.forget(job.id);
    this.keys.release(job.id);
  }

  private notifySettled(job: CollectionJob): void {
    const waiters = this.settleWaiters.get(job.id) ?? [];
    this.settleWaiters.delete(job.id);
    for (const resolve of waiters) resolve(jobView(job));
  }

  private update(job: CollectionJob, patch: Partial<CollectionJob>): void {
    Object.assign(job, patch, { updatedAt: this.now().toISOString() });
    this.options.store.put(job);
  }

  private event(job: CollectionJob, entry: JobEventEntry): void {
    this.options.store.event({ ...entry, ...jobEventSubject(this.options.sources, job, this.parentOf) });
  }

  private classify(job: CollectionJob, error: { code: string }): FailureClass {
    return this.plugin(job.source.type)?.urlCollection.classifyFailure(error) ?? 'skip';
  }
}

function itemRefOf(job: CollectionJob, plugin: UrlCollectingPlugin): ItemRef {
  if (job.source.id) return { key: job.source.id, url: job.source.url, title: job.source.title };
  return plugin.urlCollection.parseItem(job.source.url);
}

function explicitRequestTime(sources: SourceDeclarations, job: CollectionJob): string | null {
  return roleOf(sources, job) === 'item' && job.parentId === null ? job.createdAt : null;
}

function diagnosticDetail(error: unknown): string | undefined {
  return error instanceof CollectorError && error.detail ? error.detail : undefined;
}

function redactedJobError(error: unknown): JobError {
  if (error instanceof CollectorError) return { code: error.code, message: limitText(redact(error.message), 500, 'head') };
  return { code: 'capture_failed', message: '收集失敗，請稍後再試。' };
}

