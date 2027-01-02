import { randomUUID } from 'node:crypto';
import type { VaultEvent } from '../../shared/activity/activity-types.js';
import type { CollectionPause } from '../../shared/jobs/collection-pause.js';
import { jobEventSubject, jobKey, jobView, roleOf, type RoleJob } from '../../shared/jobs/job-role.js';
import type {
  CollectionJob,
  CompletedJobResult,
  JobError,
  JobItem,
  JobPhase,
  JobStopKind,
  JobSubmission,
  JobView,
  SkipReason,
  SkippedJobResult,
} from '../../shared/jobs/job-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { limitText } from '../../shared/lib/text.js';
import { systemTimers, type Timers } from '../../shared/lib/time.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type { FailureClass } from '../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type { Pacing, PacingEvent } from '../pacing/index.js';
import { CheckItems } from './check-items.js';
import type { Connectivity } from './connectivity.js';
import {
  attemptsExhaustedError,
  cooldownEndedEvent,
  deferredEvent,
  rateLimitedEvent,
  resumedEvent,
  retryScheduledEvent,
  settledEvent,
  startedEvent,
  type JobEventEntry,
  type SourceWords,
} from './job-activity.js';
import type { ChildJobRequest, EnqueueJobRequest, JobExecutionContext, JobExecutor, JobLane } from './job-executor.js';

export type { EnqueueJobRequest } from './job-executor.js';
import { JobKeys } from './job-keys.js';
import { JobQueue, type QueuePlace } from './job-queue.js';
import { type InterruptedJob, resumeInterrupted, resumedRecord } from './job-recovery.js';
import type { JobStore } from './job-store.js';
import { JobWaits, type WaitCondition } from './job-waits.js';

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

export type JobSettlement =
  | {
    kind: 'completed';
    job: CollectionJob;
    parent: CollectionJob | undefined;
    result: CompletedJobResult | SkippedJobResult;
    finishedAt: string;
    stopped: boolean;
  }
  | {
    kind: 'failed';
    job: CollectionJob;
    parent: CollectionJob | undefined;
    error: JobError;
    sourceError: JobError;
    failureClass: FailureClass;
    finishedAt: string;
    stopped: boolean;
  };

export interface JobSettlingContext {
  emitEvent(entry: JobEventEntry): void;
}

export type JobSettlingListener = (settlement: JobSettlement, context: JobSettlingContext) => void | Promise<void>;

export interface JobRunnerOptions {
  vaultPath: string;
  vaultId: string;
  store: JobStore;
  sources: SourceRegistry;
  executors?: ReadonlyMap<string, JobExecutor>;
  log: LogWriter;
  limits?: Partial<JobLimits>;
  retry?: Partial<RetryPolicy>;
  now?: () => Date;
  createId?: () => string;
  timers?: Timers;
  pacing?: readonly Pacing[];
  pause: CollectionPause;
  connectivity: Pick<Connectivity, 'confirm'>;
}

type FinishOutcome =
  | { kind: 'completed'; result: CompletedJobResult | SkippedJobResult }
  | { kind: 'failed'; error: JobError; sourceError: JobError; failureClass: FailureClass };

type SettledOutcome =
  | { state: 'completed'; result: CompletedJobResult | SkippedJobResult }
  | { state: 'failed'; error: JobError };

interface StagedJob {
  job: CollectionJob;
  settled: Promise<void>;
}

/** Schedules, deduplicates, retries, pauses, recovers, and tracks jobs executed by registered `JobExecutor`s. */
export class JobRunner {
  private readonly limits: JobLimits;
  private readonly retryPolicy: RetryPolicy;
  private readonly waits: JobWaits;
  private readonly nowFn: () => Date;
  private readonly createId: () => string;
  private readonly executors: Map<string, JobExecutor>;
  private readonly beforeSettleListeners = new Set<JobSettlingListener>();
  private readonly jobs = new Map<string, CollectionJob>();
  private readonly staged = new Map<string, StagedJob>();
  private readonly settling = new Map<string, CollectionJob>();
  private readonly keys = new JobKeys();
  private readonly checkItems: CheckItems;
  private readonly queue = new JobQueue();
  private runningDiscovery = 0;
  private runningCapture = 0;
  private readonly running = new Set<Promise<void>>();
  private readonly settleWaiters = new Map<string, Array<(job: JobView) => void>>();
  private readonly stoppedRunning = new Map<string, SkipReason>();
  private closeState: { message: string; stop: JobStopKind } | null = null;
  private resuming = false;
  private holds = 0;
  private waitingStepsAbort = new AbortController();
  private readonly shutdownAbort = new AbortController();
  private readonly gates = new Map<string, Pacing>();
  private readonly unsubscribePacing: Array<() => void> = [];
  private readonly unsubscribePause: () => void;

  constructor(private readonly options: JobRunnerOptions) {
    this.limits = { ...DEFAULT_JOB_LIMITS, ...options.limits };
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.nowFn = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.executors = new Map(options.executors);
    this.waits = new JobWaits({
      now: this.nowFn,
      timers: options.timers ?? systemTimers,
      gates: this.gates,
      groupOf: (job) => this.groupOf(job),
      held: () => this.held,
      onCooldownEnded: (group) => this.endCooldown(group),
      onRetryDue: (id) => this.retryDue(id),
    });
    this.checkItems = new CheckItems({
      unfinished: (id) => this.jobs.get(id),
      isRunning: (id) => (this.jobs.get(id) ?? this.settling.get(id))?.state === 'running',
      update: (job, patch) => this.update(job, patch),
      complete: (check, result) => this.finish(check, { kind: 'completed', result }),
    });
    for (const gate of options.pacing ?? []) {
      this.gates.set(gate.group, gate);
      this.unsubscribePacing.push(gate.subscribe((event) => this.onPacing(gate.group, event)));
      const status = gate.status();
      if (status.state === 'cooldown') this.enterCooldown(gate.group, status.cooldownUntil);
    }
    this.unsubscribePause = options.pause.subscribe(({ paused }) => {
      if (paused) this.stopWaitingSteps('收集已暫停。');
      else this.continueSteps();
    });
  }

  get vaultPath(): string { return this.options.vaultPath; }

  get vaultId(): string { return this.options.vaultId; }

  now(): Date { return this.nowFn(); }

  registerExecutor(kind: string, executor: JobExecutor): void {
    this.executors.set(kind, executor);
  }

  executor(kind: string): JobExecutor | undefined {
    return this.executors.get(kind);
  }

  onBeforeSettle(listener: JobSettlingListener): () => void {
    this.beforeSettleListeners.add(listener);
    return () => {
      this.beforeSettleListeners.delete(listener);
    };
  }

  owns(job: CollectionJob): boolean {
    return job.vaultPath === this.options.vaultPath && job.vaultId === this.options.vaultId;
  }

  get(id: string): JobView {
    const job = this.options.store.get(id);
    if (!job || !this.owns(job)) {
      throw new CollectorError('job_not_found', '找不到這個收集工作。');
    }
    return jobView(job);
  }

  stored(): CollectionJob[] {
    return this.options.store.list(this.options.vaultPath, this.options.vaultId);
  }

  unfinished(): CollectionJob[] {
    return [...this.jobs.values(), ...this.settling.values()];
  }

  unfinishedJob(id: string): CollectionJob | undefined {
    return this.jobs.get(id) ?? this.settling.get(id);
  }

  readonly parentOf = (id: string): CollectionJob | undefined =>
    this.jobs.get(id) ?? this.settling.get(id) ?? this.options.store.get(id);

  live<T extends JobView>(job: T): T {
    return this.checkItems.live(job);
  }

  queueJoinOrder(id: string): number | undefined {
    return this.queue.joinOrder(id);
  }

  isStopped(id: string): boolean {
    return this.stoppedRunning.has(id);
  }

  async submit(request: EnqueueJobRequest): Promise<JobSubmission> {
    const result = this.createQueuedJob(request, null);
    if (result.waitForCommit) {
      await result.waitForCommit;
      return { job: this.get(result.submission.job.id), deduplicated: true };
    }
    await this.flushThenPump();
    return result.submission;
  }

  enqueue(request: EnqueueJobRequest): JobSubmission {
    return this.createQueuedJob(request, null).submission;
  }

  /**
   * Reserves deduplication keys and queue capacity for candidate jobs while keeping them out of
   * `jobs`, the runnable queue, and `JobStore` until `store.commit(staged.pending())` succeeds and
   * `commit()` activates them. Concurrent callers that deduplicate onto a staged job await the
   * same commit or rollback outcome.
   */
  beginStaging(): {
    enqueue(request: EnqueueJobRequest): JobSubmission;
    pending(): CollectionJob[];
    commit(beforePump?: () => void): boolean;
    rollback(error?: unknown): void;
  } {
    const created: CollectionJob[] = [];
    let finished = false;
    let resolveSettled: () => void = () => undefined;
    let rejectSettled: (error: unknown) => void = () => undefined;
    const settled = new Promise<void>((resolve, reject) => {
      resolveSettled = resolve;
      rejectSettled = reject;
    });
    void settled.catch(() => undefined);
    return {
      enqueue: (request) => {
        const result = this.createQueuedJob(request, settled);
        if (result.created) created.push(result.created);
        return result.submission;
      },
      pending: () => [...created],
      commit: (beforePump) => {
        if (finished) return false;
        finished = true;
        if (this.closeState) {
          const { message, stop } = this.closeState;
          for (const job of created) {
            this.staged.delete(job.id);
            this.keys.release(job.id);
            this.options.store.interrupt(job, message, { stop });
          }
          if (created.length > 0) this.flushAsync();
          resolveSettled();
          return false;
        }
        for (const job of created) {
          this.staged.delete(job.id);
          this.jobs.set(job.id, job);
          this.markWaiting(job);
          this.emitAccepted(job);
          this.requeue(job);
        }
        beforePump?.();
        this.pump();
        resolveSettled();
        return true;
      },
      rollback: (error) => {
        if (finished) return;
        finished = true;
        for (const job of created) {
          this.staged.delete(job.id);
          this.keys.release(job.id);
        }
        rejectSettled(error ?? new CollectorError('jobs_write_failed', '無法寫入工作紀錄，請確認磁碟空間後再試。'));
      },
    };
  }

  private createQueuedJob(
    request: EnqueueJobRequest,
    stagedSettled: Promise<void> | null,
  ): { submission: JobSubmission; created: CollectionJob | null; waitForCommit: Promise<void> | null } {
    if (this.closed) throw new CollectorError('vault_busy', '服務正在停止，無法接受新的收集工作。');
    const source: CollectionJob['source'] = {
      type: request.type,
      id: request.source.id,
      url: request.source.url,
      title: request.source.title,
      publisher: request.source.publisher ?? null,
    };
    const scope = request.scope ?? null;
    const key = this.keyOf({
      kind: request.kind,
      source,
      parentId: request.parentId,
      scope,
      progress: null,
      result: null,
    });
    const activeId = this.keys.holder(key);
    if (activeId) {
      const stagedEntry = this.staged.get(activeId);
      if (stagedEntry) {
        return {
          submission: { job: jobView(structuredClone(stagedEntry.job)), deduplicated: true },
          created: null,
          waitForCommit: stagedEntry.settled,
        };
      }
      return { submission: { job: this.get(activeId), deduplicated: true }, created: null, waitForCommit: null };
    }
    if (this.queue.size + this.staged.size >= this.limits.maxQueued) {
      throw new CollectorError('queue_full', '等待中的收集工作已達上限，請等目前的工作完成後再試。');
    }
    const timestamp = this.nowFn().toISOString();
    const job: CollectionJob = {
      id: this.createId(),
      kind: request.kind,
      state: 'queued',
      phase: null,
      vaultPath: this.options.vaultPath,
      vaultId: this.options.vaultId,
      parentId: request.parentId,
      source,
      createdAt: timestamp,
      startedAt: null,
      finishedAt: null,
      updatedAt: timestamp,
      progress: null,
      scope,
      publishedNotBefore: request.publishedNotBefore ?? null,
      documentStatus: request.documentStatus ?? null,
      items: null,
      result: null,
      error: null,
      retry: null,
      wait: null,
      recovery: null,
      checkpoint: request.checkpoint ?? null,
      retryOf: request.retryOf ?? null,
      dismissedAt: null,
      retriedBy: null,
    };
    const group = this.groupOf(job);
    const cooldownUntil = group ? this.waits.cooldownUntil(group) : null;
    if (cooldownUntil) job.wait = { reason: 'rate_limited', until: cooldownUntil };
    this.keys.take(job.id, key);
    if (stagedSettled) {
      this.staged.set(job.id, { job, settled: stagedSettled });
    } else {
      this.jobs.set(job.id, job);
      this.requeue(job);
      this.options.store.put(job);
      this.emitAccepted(job);
    }
    return { submission: { job: jobView(structuredClone(job)), deduplicated: false }, created: job, waitForCommit: null };
  }

  private emitAccepted(job: CollectionJob): void {
    this.emitEvent(job, { eventType: 'job.accepted', message: '已接受收集工作。', ...(job.retryOf ? { retryOf: job.retryOf } : {}) });
  }

  async flushThenPump(): Promise<void> {
    try {
      await this.options.store.flush();
    } finally {
      this.pump();
    }
  }

  flushAsync(): void {
    void this.options.store.flush().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Job store flush failed', error }));
  }

  stop(id: string, reason: SkipReason, options: { running?: boolean } = {}): void {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state === 'queued') {
      this.queue.remove(job.id, this.placeOf(job));
      this.finish(job, { kind: 'completed', result: { kind: 'skipped', outcome: 'skipped', skipReason: reason } });
      return;
    }
    if (options.running ?? true) {
      this.stoppedRunning.set(job.id, reason);
    }
  }

  yieldKey(key: string): void {
    this.keys.yieldStoppedCheck(key);
  }

  emitEvent(job: CollectionJob, entry: JobEventEntry): void {
    this.options.store.event({ ...entry, ...jobEventSubject(this.options.sources, job, this.parentOf) });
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

  /** Number of top-level jobs that are queued, running or waiting for their items. */
  unfinishedCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) if (job.parentId === null) count += 1;
    for (const job of this.settling.values()) if (job.parentId === null) count += 1;
    return count;
  }

  /** True while any job of this Vault is queued, running or waiting for its items. */
  isBusy(): boolean {
    return this.jobs.size > 0 || this.settling.size > 0;
  }

  /** Resolves when the job finishes, fails or is interrupted. */
  whenSettled(id: string): Promise<JobView> {
    if (!this.jobs.has(id) && !this.settling.has(id)) return Promise.resolve(this.get(id));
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
        log: this.options.log,
        stored: () => this.stored(),
        canRun: (job) => this.executors.has(job.kind),
        skipOnResume: (job) => this.executors.get(job.kind)?.skipOnResume?.(job) ?? Promise.resolve(null),
        settle: (job, outcome) => {
          this.jobs.set(job.id, job);
          if (outcome.kind === 'skipped') {
            this.finish(job, { kind: 'completed', result: { kind: 'skipped', outcome: 'skipped', skipReason: outcome.reason } });
          } else {
            this.finish(job, {
              kind: 'failed',
              error: outcome.error,
              sourceError: outcome.error,
              failureClass: this.classify(job, outcome.error),
            });
          }
        },
        restore: (job) => this.restore(job),
      });
      while (this.running.size > 0) await Promise.allSettled([...this.running]);
      await this.options.store.flush().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'jobs', message: 'Resumed jobs are not written', error }));
    } finally {
      this.resuming = false;
    }
    this.pump();
  }

  /** Waits for running steps, then records what is left as interrupted with `message`. */
  async close(message = '服務停止時工作尚未完成；已保存的內容保留。', stop: JobStopKind = 'shutdown'): Promise<void> {
    this.closeState = { message, stop };
    const reason = new CollectorError('vault_busy', '服務正在停止。');
    this.shutdownAbort.abort(reason);
    this.waitingStepsAbort.abort(reason);
    for (const unsubscribe of this.unsubscribePacing) unsubscribe();
    this.unsubscribePause();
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

  private classify(job: CollectionJob, error: { code: string }): FailureClass {
    return this.executors.get(job.kind)?.classifyFailure(job, error)
      ?? this.options.sources.urlCollectionDefinition(job.source.type)?.classifyFailure(error)
      ?? 'skip';
  }

  private keyOf(job: RoleJob): string {
    return this.executors.get(job.kind)?.dedupeKey?.(job) ?? jobKey(this.options.sources, job);
  }

  private onPacing(group: string, event: PacingEvent): void {
    if (this.closed) return;
    const label = this.options.sources.pacingLabel(group);
    if (event.type === 'rate_limited') {
      this.vaultEvent(rateLimitedEvent(group, label, event));
      this.enterCooldown(group, event.until);
      return;
    }
    this.vaultEvent(cooldownEndedEvent(group, label));
    this.endCooldown(group);
  }

  private wordsOf(type: string): SourceWords | undefined {
    const declaration = this.options.sources.get(type);
    return declaration && { ...declaration.item, targetNoun: declaration.urlCollection?.subscription?.targetNoun };
  }

  private groupOf(job: CollectionJob): string | null {
    return this.options.sources.urlCollectionDefinition(job.source.type)?.pacing?.group ?? null;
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
    this.update(job, { wait: null });
    this.checkItems.waitChanged(job);
  }

  private requireStored(id: string): CollectionJob {
    const job = this.options.store.get(id);
    if (!job) throw new Error(`Job ${id} is missing from the job store`);
    return job;
  }

  private get closed(): boolean {
    return this.closeState !== null;
  }

  private get held(): boolean {
    return this.holds > 0 || this.options.pause.paused;
  }

  private stopWaitingSteps(message: string): void {
    if (!this.waitingStepsAbort.signal.aborted) this.waitingStepsAbort.abort(new CollectorError('vault_busy', message));
  }

  private continueSteps(): void {
    if (this.held) return;
    if (this.waitingStepsAbort.signal.aborted) this.waitingStepsAbort = new AbortController();
    this.pump();
  }

  private restore(stored: InterruptedJob): void {
    const startsOver = this.executors.get(stored.kind)?.lane !== 'capture';
    const job = resumedRecord(stored, startsOver, this.nowFn().toISOString());
    this.jobs.set(job.id, job);
    this.keys.take(job.id, this.keyOf(job));
    const waits = this.waits.unexpiredWaitsOf(job);
    const group = this.groupOf(job);
    if (job.wait) {
      if (group && waits.cooldown) this.enterCooldown(group, waits.cooldown.until);
      else job.wait = null;
    }
    this.options.store.put(job);
    this.emitEvent(job, resumedEvent(job.parentId, job.recovery.lastStop));
    this.markWaiting(job);
    if (waits.retry) this.waitFor(job, waits.retry);
    else this.requeue(job);
  }

  private requeue(job: CollectionJob, front = false): void {
    this.queue.add(job.id, this.placeOf(job), front);
  }

  private placeOf(job: CollectionJob): QueuePlace {
    const lane = this.executors.get(job.kind)?.lane ?? 'discovery';
    return lane === 'capture' ? { line: 'capture', lane: job.parentId ?? job.id } : { line: 'discovery' };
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
      ?? new Date(this.nowFn().getTime() + COOLDOWN_WITHOUT_END_MS).toISOString();
    if (group) this.enterCooldown(group, until);
    this.update(job, { state: 'queued', wait: { reason: 'rate_limited', until } });
    const label = group ? this.options.sources.pacingLabel(group) : this.options.sources.get(job.source.type)?.label ?? job.source.type;
    this.emitEvent(job, deferredEvent(label, until, job.phase));
    this.waitFor(job, { kind: 'cooldown', until });
  }

  private async handledInterruption(job: CollectionJob, error: unknown, signal: AbortSignal): Promise<boolean> {
    if (error instanceof CollectorError && error.code === 'network_error' && !this.options.pause.paused && !(signal.aborted && error === signal.reason)) {
      await this.options.connectivity.confirm();
      if (this.closed) return true;
    }
    if (signal.aborted && error === signal.reason) {
      if (!this.closed) this.returnToQueue(job);
      return true;
    }
    if (this.options.pause.paused && error instanceof CollectorError && this.classify(job, error) === 'retry_now') {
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
      this.track(this.run(id, 'discovery').finally(() => { this.runningDiscovery -= 1; this.pump(); }));
    }
    while (this.runningCapture < this.limits.capture) {
      const id = this.queue.nextCapture((candidate) => this.ready(candidate));
      if (!id) break;
      this.runningCapture += 1;
      this.track(this.run(id, 'capture').finally(() => { this.runningCapture -= 1; this.pump(); }));
    }
  }

  private track(work: Promise<void>): void {
    this.running.add(work);
    void work.finally(() => this.running.delete(work)).catch(() => undefined);
  }

  private createContext(job: CollectionJob, signal: AbortSignal, previousPhase: JobPhase | null): JobExecutionContext {
    return {
      signal,
      shutdownSignal: this.shutdownAbort.signal,
      parent: job.parentId ? this.parentOf(job.parentId) : undefined,
      previousPhase,
      setPhase: (phase) => {
        this.update(job, { phase });
      },
      updateSource: (patch) => {
        this.update(job, { source: { ...job.source, ...patch } });
      },
      setCheckpoint: (checkpoint) => {
        this.update(job, { checkpoint });
      },
      flush: () => this.options.store.flush(),
      emitEvent: (entry) => this.emitEvent(job, entry),
      stopReason: () => this.stoppedRunning.get(job.id),
      enqueueChildren: (requests, phase) => this.enqueueChildren(job, requests, phase),
      now: () => this.nowFn(),
    };
  }

  private enqueueChildren(parent: CollectionJob, requests: readonly ChildJobRequest[], phase?: JobPhase): JobItem[] {
    this.shutdownAbort.signal.throwIfAborted();
    const items: JobItem[] = requests.map((request) => {
      const item: JobItem = {
        sourceId: request.source.id ?? '',
        title: request.source.title ?? '',
        url: request.source.url,
        jobId: null,
        state: 'queued',
        outcome: null,
        error: null,
        retry: null,
        wait: null,
      };
      try {
        const { source: { type, ...source }, ...rest } = request;
        const submission = this.enqueue({
          ...rest,
          type,
          source,
          parentId: parent.id,
        });
        item.jobId = submission.job.id;
        item.state = submission.job.state;
        item.wait = submission.job.wait;
      } catch (error) {
        item.state = 'failed';
        item.error = jobError(error);
      }
      return item;
    });
    this.update(parent, { ...(phase ? { phase } : {}), ...this.checkItems.follow(parent, items) });
    return items;
  }

  private async run(id: string, lane: JobLane): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    const stopped = this.stoppedRunning.get(job.id);
    if (stopped) {
      this.finish(job, { kind: 'completed', result: { kind: 'skipped', outcome: 'skipped', skipReason: stopped } });
      return;
    }
    const executor = this.executors.get(job.kind);
    if (!executor) {
      this.failOrRetry(job, { code: 'capture_failed', message: '收集失敗，請稍後再試。' });
      return;
    }
    const { signal } = this.waitingStepsAbort;
    const previousPhase = job.phase;
    const initialPhase = executor.initialPhase ?? (lane === 'capture' ? 'capture' : 'discover');
    this.start(job, initialPhase);
    try {
      const outcome = await executor.execute(job, this.createContext(job, signal, previousPhase));
      if (outcome.kind === 'waiting_children') {
        if (this.jobs.has(job.id)) {
          if (!job.items) this.update(job, { ...this.checkItems.follow(job, outcome.items) });
          if (this.jobs.has(job.id)) this.checkItems.completeIfDone(job);
        }
        return;
      }
      const result: CompletedJobResult | SkippedJobResult = outcome.kind === 'skipped'
        ? { kind: 'skipped', outcome: 'skipped', skipReason: outcome.reason }
        : outcome.result;
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, { kind: 'completed', result });
    } catch (error) {
      if (await this.handledInterruption(job, error, signal)) return;
      if (this.closed) return;
      this.failOrRetry(job, jobError(error), diagnosticDetail(error));
    }
  }

  private failOrRetry(job: CollectionJob, error: JobError, detail?: string): void {
    const attempts = (job.retry?.attempts ?? 0) + 1;
    const failureClass = this.classify(job, error);
    if (failureClass !== 'retry_now') {
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, { kind: 'failed', error, sourceError: error, failureClass }, detail);
      return;
    }
    const maxAttempts = this.retryPolicy.maxAttempts;
    if (attempts >= maxAttempts) {
      this.update(job, { retry: { attempts, maxAttempts, nextAttemptAt: null, lastError: error } });
      this.checkItems.retryChanged(job);
      if (this.jobs.get(job.id) !== job) return;
      this.finish(job, {
        kind: 'failed',
        error: attemptsExhaustedError(error, attempts),
        sourceError: error,
        failureClass: 'retry_next_check',
      }, detail);
      return;
    }
    const delays = this.retryPolicy.delaysMs;
    const delay = delays[Math.min(attempts - 1, delays.length - 1)] ?? 0;
    const nextAttemptAt = new Date(this.nowFn().getTime() + delay).toISOString();
    this.update(job, { state: 'queued', retry: { attempts, maxAttempts, nextAttemptAt, lastError: error } });
    this.emitEvent(job, retryScheduledEvent(error, attempts, nextAttemptAt, job.phase, detail));
    this.checkItems.retryChanged(job);
    this.waitFor(job, { kind: 'retry', until: nextAttemptAt });
  }

  private start(job: CollectionJob, phase: JobPhase): void {
    const timestamp = this.nowFn().toISOString();
    const firstStart = job.startedAt === null;
    this.update(job, {
      state: 'running',
      phase,
      startedAt: job.startedAt ?? timestamp,
      wait: null,
      retry: job.retry ? { ...job.retry, nextAttemptAt: null } : null,
    });
    this.checkItems.retryChanged(job);
    this.checkItems.waitChanged(job);
    this.emitEvent(job, startedEvent(roleOf(this.options.sources, job), job.parentId, firstStart, phase));
  }

  private finish(job: CollectionJob, outcome: FinishOutcome, detail?: string): void {
    if (this.settling.has(job.id)) return;
    const finishedAt = this.nowFn().toISOString();
    const stopped = this.stoppedRunning.has(job.id);
    const settledOutcome: SettledOutcome = outcome.kind === 'completed'
      ? { state: 'completed', result: outcome.result }
      : { state: 'failed', error: outcome.error };
    if (this.beforeSettleListeners.size === 0) {
      this.settle(job, settledOutcome, finishedAt, detail);
      return;
    }
    const parent = job.parentId ? this.parentOf(job.parentId) : undefined;
    const settlement: JobSettlement = outcome.kind === 'completed'
      ? { kind: 'completed', job, parent, result: outcome.result, finishedAt, stopped }
      : {
        kind: 'failed', job, parent, error: outcome.error, sourceError: outcome.sourceError,
        failureClass: outcome.failureClass, finishedAt, stopped,
      };
    this.settling.set(job.id, job);
    this.leaveActive(job);
    const context: JobSettlingContext = { emitEvent: (entry) => this.emitEvent(job, entry) };
    const pending: Promise<void>[] = [];
    for (const listener of [...this.beforeSettleListeners]) {
      try {
        const step = listener(settlement, context);
        if (step) {
          pending.push(Promise.resolve(step).catch((reason: unknown) => {
            this.options.log.write({ level: 'error', source: 'jobs', message: 'Job settle listener failed', error: reason });
          }));
        }
      } catch (reason: unknown) {
        this.options.log.write({ level: 'error', source: 'jobs', message: 'Job settle listener failed', error: reason });
      }
    }
    if (pending.length === 0) {
      this.settling.delete(job.id);
      this.settle(job, settledOutcome, finishedAt, detail);
      return;
    }
    this.track(Promise.all(pending).then(() => {
      this.settling.delete(job.id);
      this.settle(job, settledOutcome, finishedAt, detail);
    }));
  }

  private settle(job: CollectionJob, outcome: SettledOutcome, finishedAt: string, detail?: string): void {
    const role = roleOf(this.options.sources, job);
    const words = this.wordsOf(job.source.type);
    if (outcome.state === 'completed') {
      this.update(job, { state: 'completed', result: outcome.result, error: null, finishedAt });
      this.emitEvent(job, settledEvent({ job, role, words, state: 'completed', result: outcome.result, error: null, detail }));
    } else {
      const result = { kind: 'failed', outcome: 'failed' } as const;
      this.update(job, { state: 'failed', result, error: outcome.error, finishedAt });
      this.emitEvent(job, settledEvent({ job, role, words, state: 'failed', result, error: outcome.error, detail }));
    }
    this.release(job);
    const settled = this.requireStored(job.id);
    this.checkItems.settled(settled);
    this.notifySettled(settled);
  }

  private leaveActive(job: CollectionJob): void {
    this.waits.endRetry(job.id);
    this.jobs.delete(job.id);
    this.queue.forget(job.id);
  }

  private release(job: CollectionJob): void {
    this.leaveActive(job);
    this.stoppedRunning.delete(job.id);
    this.keys.release(job.id);
  }

  private notifySettled(job: CollectionJob): void {
    const waiters = this.settleWaiters.get(job.id) ?? [];
    this.settleWaiters.delete(job.id);
    for (const resolve of waiters) resolve(jobView(job));
  }

  private update(job: CollectionJob, patch: Partial<CollectionJob>): void {
    Object.assign(job, patch, { updatedAt: this.nowFn().toISOString() });
    this.options.store.put(job);
  }

  private vaultEvent(entry: VaultEvent): void {
    this.options.store.event({ ...entry, vaultPath: this.options.vaultPath, vaultId: this.options.vaultId, jobId: null });
  }
}

function diagnosticDetail(error: unknown): string | undefined {
  return error instanceof CollectorError && error.detail ? error.detail : undefined;
}

function jobError(error: unknown): JobError {
  if (error instanceof CollectorError) return { code: error.code, message: limitText(error.message, 500, 'head') };
  return { code: 'capture_failed', message: '收集失敗，請稍後再試。' };
}
