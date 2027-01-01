import type { VaultEventRecorder } from '../../../shared/activity/activity-types.js';
import { isRole, roleOf, subscriptionOf, workKey } from '../../../shared/jobs/job-role.js';
import type { CheckJobTrigger, CollectionJob, JobError, JobSubmission, SkipReason } from '../../../shared/jobs/job-types.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { LogWriter } from '../../../shared/log/log-types.js';
import type {
  FailureClass,
  ItemDeclaration,
  ListedItem,
  RequestContext,
  SubscriptionDefinition,
  SubscriptionTarget,
  UrlCollectionDefinition,
} from '../../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import { MAX_CHECK_ATTEMPTS } from '../../../shared/subscriptions/subscription-limits.js';
import type {
  CheckFailures,
  ItemFailureEntry,
  SubscriptionRecord,
  SubscriptionSettings,
} from '../../../shared/subscriptions/subscription-types.js';
import type { EnqueueJobRequest, JobEventEntry, JobExecutor, JobSettlement, JobSettlingContext } from '../../jobs/index.js';
import { checkPlan } from './candidates.js';
import { checkAfter, nextCheckAfterDispatch, type DispatchTrigger } from '../scheduling/check-times.js';
import {
  excludedItems,
  progressAfterCheck,
  progressAfterCheckEnd,
  progressAfterItemCollected,
  progressAfterItemFailed,
  progressAfterItemOutOfRange,
  type FailedItem,
} from './collection-progress.js';
import type { SubscriptionCoordinator, SubscriptionJobHost } from './subscription-jobs.js';
import type { SubscriptionPatch, SubscriptionStore } from '../storage/subscription-store.js';
import {
  checkEndFromSettlement,
  discoveredEvent,
  isSourceFailure,
  requireCheckable,
  subscriptionSubject,
  subscriptionWork,
  type CheckEnd,
  type CheckPlan,
  type CheckReport,
  type SubscribeResult,
  type SubscriptionWorkReport,
} from './subscription-work.js';

export interface SubscriptionJobCoordinatorOptions {
  type: string;
  sources: SourceRegistry;
  store: SubscriptionStore;
  jobs: SubscriptionJobHost;
  log: LogWriter;
  recordEvent: VaultEventRecorder;
  resolveTarget: (url: string, context: RequestContext) => Promise<SubscriptionTarget>;
  listSubscriptionItems: (target: SubscriptionTarget, context: RequestContext) => AsyncIterable<ListedItem>;
  isKnownDocument: (key: string) => Promise<boolean>;
  recentTarget?: (url: string) => SubscriptionTarget | undefined;
  onAutoPaused?: (subscription: SubscriptionRecord) => void | Promise<void>;
  now?: () => Date;
}

/** Coordinates a source type's subscription job executors, progress bookkeeping, and auto-pause lifecycle. */
export class SubscriptionJobCoordinator implements SubscriptionCoordinator {
  readonly type: string;
  private readonly now: () => Date;
  private readonly item: ItemDeclaration;
  private readonly collection: UrlCollectionDefinition<SubscriptionSettings>;
  private readonly subscription: SubscriptionDefinition<SubscriptionSettings>;

  constructor(private readonly options: SubscriptionJobCoordinatorOptions) {
    this.type = options.type;
    this.now = options.now ?? (() => new Date());
    const { item, urlCollection } = options.sources.requireSubscribing(options.type);
    this.item = item;
    this.collection = urlCollection;
    this.subscription = urlCollection.subscription;
  }

  /** Registers the source type's `add` and `check` job executors and settlement listener on the job host. */
  attach(): () => void {
    const addKind = this.options.sources.jobKind(this.type, 'add');
    if (addKind) this.options.jobs.registerExecutor(addKind, this.createAddExecutor(addKind));
    const checkKind = this.options.sources.jobKind(this.type, 'check');
    if (checkKind) this.options.jobs.registerExecutor(checkKind, this.createCheckExecutor(checkKind));
    return this.options.jobs.onBeforeSettle((settlement, context) => this.beforeSettle(settlement, context));
  }

  work(): SubscriptionWorkReport {
    return subscriptionWork(this.options.jobs.unfinishedJobs(), this.type, {
      sources: this.options.sources,
      stopped: (id) => this.options.jobs.isStopped(id),
      live: (job) => this.options.jobs.liveView(job),
      parentOf: (id) => this.options.jobs.parentOf(id),
    });
  }

  async submitAdd(url: string, settings?: SubscriptionSettings): Promise<JobSubmission> {
    const input = this.collection.classify(url);
    const kind = this.options.sources.jobKind(this.type, 'add');
    if (input.kind !== 'subscription' || !kind) {
      throw new CollectorError('invalid_subscription', this.collection.prompts.subscriptionInputHint);
    }
    const accepted = settings ?? this.subscription.defaults;
    const target = this.options.recentTarget?.(input.url) ?? null;
    return this.options.jobs.submitJob(this.addRequest(kind, input.url, accepted, target));
  }

  submitCheck(subscription: SubscriptionTarget, trigger: CheckJobTrigger): Promise<JobSubmission> {
    const kind = this.options.sources.jobKind(this.type, 'check');
    if (!kind) throw new Error(`Source type ${this.type} has no check jobs`);
    return this.options.jobs.submitJob(this.checkRequest(kind, subscription, trigger));
  }

  async dispatchChecks(selected: readonly SubscriptionRecord[], trigger: DispatchTrigger): Promise<JobSubmission[]> {
    const now = this.now();
    const submissions: JobSubmission[] = [];
    for (const record of selected) {
      submissions.push(await this.submitCheck(record, trigger));
    }
    await this.recordDispatch(selected.map((record) => record.id), trigger, now);
    return submissions;
  }

  stopSubscription(id: string, reason: SkipReason): void {
    this.options.jobs.stopMatching(
      (job) => isRole(this.options.sources, job, this.type, 'check') && job.source.id === id,
      reason,
    );
    this.options.jobs.stopMatching(
      (job) => isRole(this.options.sources, job, this.type, 'item')
        && subscriptionOf(this.options.sources, job, (parentId) => this.options.jobs.parentOf(parentId)) === id,
      reason,
      { running: reason === 'subscription_removed' },
    );
    this.options.jobs.yieldKey(workKey(this.type, 'check', id));
  }

  private async subscribe(target: SubscriptionTarget, settings: SubscriptionSettings): Promise<SubscribeResult> {
    const existing = await this.options.store.get(target.id);
    if (existing) return { subscription: existing, outcome: 'existing', check: null };
    const now = this.now();
    const subscription = await this.options.store.add({
      id: target.id, title: target.title, url: target.url, enabled: true, addedAt: now.toISOString(), updatedAt: now.toISOString(), lastCheckedAt: null,
      checkFailures: null, autoPausedAt: null,
      settings: { ...settings }, lastDispatchedAt: now.toISOString(), nextCheckAt: checkAfter(now, settings.intervalMinutes).toISOString(),
    });
    this.options.recordEvent({
      eventType: 'subscription.added',
      message: `已訂閱「${subscription.title}」。`,
      ...subscriptionSubject(this.type, subscription.id, subscription.title),
    });
    const check = await this.submitCheck(subscription, 'subscribe');
    return { subscription, outcome: 'created', check };
  }

  private async planCheck(id: string, at: Date): Promise<CheckPlan | { stopped: SkipReason }> {
    const record = await this.options.store.get(id);
    if (!record?.enabled) return { stopped: record ? 'subscription_paused' : 'subscription_removed' };
    const range = this.subscription.checkRange(record.settings, at);
    return checkPlan(record, range, excludedItems(record, range.since.toISOString()), record.settings.documentStatus);
  }

  private async checked(id: string, report: CheckReport): Promise<SkipReason | null> {
    const record = await this.updateProgress(id, (current) => progressAfterCheck(current, report));
    return stoppedReason(record ?? await this.options.store.get(id));
  }

  private async checkEnded(id: string, end: CheckEnd): Promise<void> {
    let paused: CheckFailures | null | undefined;
    const record = await this.updateProgress(id, (current) => {
      const progress = progressAfterCheckEnd(current, end);
      paused = progress.autoPaused;
      return progress.patch;
    });
    if (!paused || !record) return;
    this.stopSubscription(id, 'subscription_paused');
    this.options.recordEvent({
      eventType: 'subscription.auto_paused',
      message: `「${record.title}」連續 ${paused.count} 次檢查失敗，已自動暫停：${paused.error.message}`,
      errorCode: paused.error.code,
      ...subscriptionSubject(this.type, id, record.title),
    });
    try { await this.options.onAutoPaused?.(record); }
    catch (error) { this.options.log.write({ level: 'warn', source: 'subscriptions', message: 'Unable to send auto-pause notification', error }); }
  }

  private async stopped(id: string): Promise<SkipReason | null> {
    return stoppedReason(await this.options.store.get(id));
  }

  private addRequest(
    kind: string,
    url: string,
    settings: SubscriptionSettings,
    target: SubscriptionTarget | null,
  ): EnqueueJobRequest {
    return {
      kind,
      type: this.type,
      source: { id: null, url, title: target?.title ?? null },
      parentId: null,
      scope: { trigger: 'subscribe' },
      checkpoint: {
        kind: 'add',
        settings: { ...settings },
        target: target ? { id: target.id, title: target.title, url: target.url } : null,
      },
    };
  }

  private checkRequest(kind: string, subscription: SubscriptionTarget, trigger: CheckJobTrigger): EnqueueJobRequest {
    return {
      kind,
      type: this.type,
      source: { id: subscription.id, url: subscription.url, title: subscription.title },
      parentId: null,
      scope: { trigger },
    };
  }

  private createAddExecutor(addKind: string): JobExecutor {
    return {
      lane: 'discovery',
      initialPhase: 'resolve',
      classifyFailure: (_job, error) => this.collection.classifyFailure(error),
      execute: async (job, context) => {
        const checkpoint = job.checkpoint?.kind === 'add' ? job.checkpoint : null;
        const target = checkpoint?.target ?? await this.options.resolveTarget(job.source.url, { signal: context.signal });
        context.shutdownSignal.throwIfAborted();
        const settings = checkpoint?.settings ?? { ...this.subscription.defaults };
        const result = await this.subscribe(target, settings);
        context.updateSource({ id: result.subscription.id, title: result.subscription.title });
        return {
          kind: 'completed',
          result: result.outcome === 'created'
            ? { kind: 'add', outcome: 'created', subscriptionId: result.subscription.id, followUpJobId: result.check.job.id }
            : { kind: 'add', outcome: 'existing', subscriptionId: result.subscription.id },
        };
      },
      retry: (job, enqueue) => {
        const settings = job.checkpoint?.kind === 'add' ? job.checkpoint.settings : { ...this.subscription.defaults };
        return enqueue({
          ...this.addRequest(addKind, job.source.url, settings, null),
          retryOf: job.id,
        });
      },
    };
  }

  private createCheckExecutor(checkKind: string): JobExecutor {
    return {
      lane: 'discovery',
      initialPhase: 'discover',
      classifyFailure: (_job, error) => this.collection.classifyFailure(error),
      skipOnResume: (job) => job.source.id ? this.stopped(job.source.id) : Promise.resolve(null),
      retry: async (job, enqueue, onCommitted) => {
        if (!job.source.id) throw new CollectorError('job_not_retryable', '這個工作無法重試。');
        const record = requireCheckable(this.options.sources, this.type, await this.options.store.get(job.source.id));
        const now = this.now();
        const submission = enqueue({
          ...this.checkRequest(checkKind, record, 'manual'),
          retryOf: job.id,
        });
        onCommitted(async () => {
          await nullOnWriteFailure(
            this.options.log,
            () => this.recordDispatch([record.id], 'manual', now),
            'Subscription dispatch record update failed',
          );
        });
        return submission;
      },
      execute: async (job, context) => {
        const id = job.source.id;
        if (!id) throw new Error(`Check job ${job.id} has no subscription id`);
        const itemKind = this.options.sources.jobKind(this.type, 'item');
        if (!itemKind) throw new Error(`Source type ${this.type} has no item jobs`);
        const plan = await this.planCheck(id, context.now());
        if ('stopped' in plan) return { kind: 'skipped', reason: plan.stopped };
        const target = { ...plan.target, title: job.source.title ?? plan.target.title, url: job.source.url };
        const discovery = await plan.select(
          this.options.listSubscriptionItems(target, { signal: context.signal }),
          (key) => this.options.isKnownDocument(key),
        );
        context.shutdownSignal.throwIfAborted();
        const reason = context.stopReason() ?? await this.stopped(id);
        if (reason) return { kind: 'skipped', reason };
        context.emitEvent(discoveredEvent(discovery.items.length, this.item));
        const items = context.enqueueChildren(discovery.items.map((found) => ({
          kind: itemKind,
          source: { type: this.type, id: found.key, url: found.url, title: found.title || null },
          documentStatus: plan.documentStatus,
          publishedNotBefore: discovery.publishedNotBefore,
        })), 'capture');
        await context.flush();
        if (context.stopReason()) {
          return { kind: 'waiting_children', items };
        }
        const stopped = await nullOnWriteFailure(this.options.log, () => this.checked(id, {
          candidates: new Set(discovery.candidates),
          collecting: new Set(discovery.items.map((found) => found.key)),
        }));
        if (stopped) this.stopSubscription(id, stopped);
        return { kind: 'waiting_children', items };
      },
    };
  }

  private beforeSettle(settlement: JobSettlement, context: JobSettlingContext): void | Promise<void> {
    if (settlement.job.source.type !== this.type) return;
    const role = roleOf(this.options.sources, settlement.job);
    if (role === 'item') return this.beforeItemSettle(settlement, context);
    if (role === 'check') return this.beforeCheckSettle(settlement);
  }

  private beforeItemSettle(settlement: JobSettlement, context: JobSettlingContext): void | Promise<void> {
    const { job } = settlement;
    const key = job.source.id;
    if (!key) return;
    const subscriptionId = subscriptionOf(
      this.options.sources,
      job,
      (id) => (id === job.parentId ? settlement.parent : this.options.jobs.parentOf(id)),
    );
    if (!subscriptionId) return;
    if (settlement.kind === 'completed') {
      if (settlement.result.outcome === 'created' || settlement.result.outcome === 'existing') {
        return this.recordItemCollected(subscriptionId, key);
      }
      if (settlement.result.outcome === 'skipped' && settlement.result.skipReason === 'out_of_range' && job.publishedNotBefore) {
        return this.recordItemOutOfRange(subscriptionId, key, job.publishedNotBefore);
      }
      return;
    }
    if (!isSourceFailure(settlement.sourceError)) return;
    return this.recordItemFailed(job, subscriptionId, key, settlement.sourceError, settlement.failureClass, context.emitEvent);
  }

  private beforeCheckSettle(settlement: JobSettlement): void | Promise<void> {
    const ended = checkEndFromSettlement(this.options.sources, settlement, this.type);
    if (!ended) return;
    return this.recordCheckEnded(ended.id, ended.end);
  }

  private async recordItemCollected(id: string, itemKey: string): Promise<void> {
    await nullOnWriteFailure(this.options.log, () => this.itemCollected(id, itemKey));
  }

  private async recordItemOutOfRange(id: string, itemKey: string, before: string): Promise<void> {
    await nullOnWriteFailure(this.options.log, () => this.itemOutOfRange(id, itemKey, before));
  }

  private async recordItemFailed(
    item: CollectionJob,
    id: string,
    key: string,
    error: JobError,
    failureClass: FailureClass,
    emitEvent: (entry: JobEventEntry) => void,
  ): Promise<void> {
    const recorded = await nullOnWriteFailure(this.options.log, () => this.itemFailed(id, {
      key, title: item.source.title, url: item.source.url,
    }, error, failureClass));
    if (!recorded) return;
    const label = this.options.sources.get(this.type)?.failureLabels?.[error.code] ?? '收集失敗';
    const name = item.source.title ? `「${item.source.title}」` : item.source.url;
    const named = item.source.title ? { namesSource: true as const } : {};
    emitEvent(recorded.skipped
      ? {
        eventType: 'subscription.item_skipped', outcome: 'skipped', errorCode: error.code, attempt: recorded.attempts,
        message: `${name}已略過・${failureClass === 'skip' ? label : `已試 ${recorded.attempts} 次`}`, ...named,
      }
      : {
        eventType: 'subscription.item_failed', errorCode: error.code, attempt: recorded.attempts,
        message: `${name}${label}・已試 ${recorded.attempts}/${MAX_CHECK_ATTEMPTS} 次`, ...named,
      });
  }

  private async recordCheckEnded(id: string, end: CheckEnd): Promise<void> {
    try {
      await this.checkEnded(id, end);
    } catch (error: unknown) {
      this.options.log.write({ level: 'error', source: 'subscriptions', message: 'Subscription check record update failed', error });
    }
  }

  private async itemCollected(id: string, itemKey: string): Promise<void> {
    await this.updateProgress(id, (current) => progressAfterItemCollected(current, itemKey));
  }

  private async itemFailed(id: string, item: FailedItem, error: JobError, failureClass: FailureClass): Promise<ItemFailureEntry | null> {
    let recorded: ItemFailureEntry | null = null;
    await this.updateProgress(id, (current) => {
      const failure = progressAfterItemFailed(current, item, error, failureClass, {
        now: this.now(), keepsUrl: !this.item.urlForKey,
      });
      recorded = failure?.entry ?? null;
      return failure?.patch ?? null;
    });
    return recorded;
  }

  private async itemOutOfRange(id: string, itemKey: string, before: string): Promise<void> {
    await this.updateProgress(id, (current) => progressAfterItemOutOfRange(current, itemKey, before));
  }

  private async recordDispatch(dispatchedIds: readonly string[], trigger: DispatchTrigger, now: Date): Promise<void> {
    const ids = new Set(dispatchedIds);
    await this.options.store.updateWith((records) => new Map(records
      .filter((record) => ids.has(record.id) && record.enabled)
      .map((record) => [record.id, {
        lastDispatchedAt: now.toISOString(), nextCheckAt: nextCheckAfterDispatch(record, trigger, now).toISOString(),
      }] as const)));
  }

  private async updateProgress(
    id: string, change: (current: SubscriptionRecord) => SubscriptionPatch | null,
  ): Promise<SubscriptionRecord | undefined> {
    const [record] = await this.options.store.updateWith((records) => {
      const current = records.find((candidate) => candidate.id === id);
      const patch = current ? change(current) : null;
      return new Map(patch ? [[id, patch]] : []);
    });
    return record;
  }
}

function stoppedReason(record: SubscriptionRecord | null | undefined): SkipReason | null {
  if (!record) return 'subscription_removed';
  return record.enabled ? null : 'subscription_paused';
}

async function nullOnWriteFailure<T>(
  log: LogWriter,
  write: () => Promise<T>,
  message = 'Subscription failure record update failed',
): Promise<T | null> {
  try {
    return await write();
  } catch (error) {
    log.write({ level: 'error', source: 'subscriptions', message, error });
    return null;
  }
}
