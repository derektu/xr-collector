import type { SubscriptionPatch, SubscriptionStore } from './subscription-store.js';
import type { SubscriptionRemoval } from './subscription-files.js';
import { checkPlan } from './candidates.js';
import {
  excludedItems,
  progressAfterCheck,
  progressAfterCheckEnd,
  progressAfterItemCollected,
  progressAfterItemFailed,
  progressAfterItemOutOfRange,
  type FailedItem,
} from './collection-progress.js';
import { checkAfter, nextCheckAfterDispatch, nextCheckAfterIntervalChange, plannedCheck, type DispatchTrigger } from './check-times.js';
import { subscriptionList } from './subscription-list.js';
import type { CheckEnd, CheckPlan, CheckReport, SubscribeResult } from '../jobs/index.js';
import type { SubscriptionJobs } from './subscription-jobs.js';
import type { VaultEventRecorder } from '../../shared/activity/activity-types.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type {
  FailureClass, ItemDeclaration, SubscriptionDefinition, SubscriptionTarget, UrlCollectionDefinition,
} from '../../shared/sources/source-contract.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { backgroundTimers, type Timers } from '../../shared/lib/time.js';
import type { JobView, JobError, JobSubmission, SkipReason } from '../../shared/jobs/job-types.js';
import type { DocumentMetadata } from '../../shared/documents/document-types.js';
import type { PublisherCounts } from '../../shared/documents/document-vault.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type {
  CheckFailures,
  ItemFailureEntry,
  PendingSubscription,
  Subscription,
  SubscriptionPreview,
  SubscriptionRecord,
  SubscriptionSettings,
} from '../../shared/subscriptions/subscription-types.js';

export const PREVIEW_TIMEOUT_MS = 60_000;

export type RemovedDocuments = 'keep' | 'delete';

export interface SubscriptionRemovalResult {
  documentsKept: number;
  documentsDeleted: number;
  documentsFailed: number;
}

export interface SubscriptionServiceOptions {
  sources: SourceRegistry;
  log: LogWriter;
  recordEvent: VaultEventRecorder;
  autoCollection: () => Promise<boolean>;
  resolveTarget: (url: string, signal: AbortSignal) => Promise<SubscriptionTarget>;
  documents: PublisherCounts;
  deleteDocument?: (id: string) => Promise<unknown>;
  loginRequired?: (subscription: SubscriptionRecord) => boolean;
  onAutoPaused?: (subscription: SubscriptionRecord) => void | Promise<void>;
  now?: () => Date;
  timers?: Timers;
}

export interface StartRunRequest {
  trigger: DispatchTrigger;
  subscriptionIds?: string[];
}

export interface ApplySettingsResult {
  updated: number;
  paused: number;
}

export interface EnabledResult {
  subscription: SubscriptionRecord;
  submission: JobSubmission | null;
}

export class SubscriptionService {
  private readonly now: () => Date;
  private readonly item: ItemDeclaration;
  private readonly collection: UrlCollectionDefinition<SubscriptionSettings>;
  private readonly subscription: SubscriptionDefinition<SubscriptionSettings>;

  constructor(
    readonly type: string,
    private readonly store: SubscriptionStore,
    private readonly jobs: SubscriptionJobs,
    private readonly options: SubscriptionServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    const { item, urlCollection } = options.sources.requireSubscribing(type);
    this.item = item;
    this.collection = urlCollection;
    this.subscription = urlCollection.subscription;
  }

  list(): Promise<SubscriptionRecord[]> {
    return this.store.list();
  }

  async listSubscriptions(): Promise<Subscription[]> {
    const [records, counts, autoCheck] = await Promise.all([
      this.store.list(), this.options.documents.publishers(), this.options.autoCollection(),
    ]);
    return subscriptionList({
      type: this.type, records, publishers: counts, autoCheck, now: this.now(),
      work: this.jobs.subscriptionWork(this.type).subscriptions,
      loginRequired: (record) => this.options.loginRequired?.(record) ?? false,
    });
  }

  async pendingSubscriptions(): Promise<PendingSubscription[]> {
    const subscribed = new Set((await this.store.list()).map((record) => record.id));
    return this.jobs.subscriptionWork(this.type).adds
      .filter((entry) => !entry.targetId || !subscribed.has(entry.targetId))
      .map(({ jobId, url, title, status }) => ({
        type: this.type, jobId, url, title,
        checkStatus: status.state === 'queued' || status.state === 'retrying' ? status : { state: 'adding' },
      }));
  }

  async listRemovals(): Promise<SubscriptionRemoval[]> {
    return await this.store.removals?.() ?? [];
  }

  checkJobs(id: string): JobView[] {
    return this.jobs.checkJobs(this.type).get(id) ?? [];
  }

  /** Resolves the target of `url`; `cancel` abandons the lookup, including a request still waiting for its channel. */
  async preview(url: string, cancel?: AbortSignal): Promise<SubscriptionPreview> {
    const input = this.collection.classify(url);
    if (input.kind !== 'subscription') throw new CollectorError('invalid_subscription', this.collection.prompts.subscriptionInputHint);
    const target = await withTimeout(
      (signal) => this.options.resolveTarget(input.url, signal),
      PREVIEW_TIMEOUT_MS,
      `解析${this.subscription.targetNoun}逾時，請稍後再試。`,
      this.options.timers ?? backgroundTimers,
      cancel,
    );
    const existing = await this.store.get(target.id);
    return {
      type: this.type,
      target: { id: target.id, title: existing?.title ?? target.title, url: target.url },
      subscription: existing ? { enabled: existing.enabled, settings: existing.settings } : null,
      settings: existing?.settings ?? this.subscription.defaults,
      autoCollection: await this.options.autoCollection(),
    };
  }

  async add(inputUrl: string, settings: Partial<SubscriptionSettings> = {}): Promise<JobSubmission> {
    this.subscription.parseSettingsPatch(settings, { allowEmpty: true });
    return this.jobs.submitSubscriptionAdd(this.type, inputUrl, { ...this.subscription.defaults, ...settings } as SubscriptionSettings);
  }

  async updateSettings(id: string, patch: Partial<SubscriptionSettings>): Promise<SubscriptionRecord> {
    this.subscription.parseSettingsPatch(patch, { allowEmpty: true });
    const now = this.now();
    const [record] = await this.store.updateWith((records) => {
      const current = records.find((candidate) => candidate.id === id);
      return new Map(current ? [[id, settingsPatch(current, { ...current.settings, ...patch } as SubscriptionSettings, now)]] : []);
    });
    if (!record) throw this.notFound();
    this.options.recordEvent({ eventType: 'subscription.settings_updated', message: `已更新「${record.title}」的收集設定。`, ...this.subject(id, record.title) });
    return record;
  }

  async applySettingsToAll(id: string): Promise<ApplySettingsResult> {
    const now = this.now();
    let source: SubscriptionRecord | undefined;
    const updated = await this.store.updateWith((records) => {
      source = records.find((record) => record.id === id);
      const settings = source?.settings;
      if (!settings) return new Map();
      return new Map(records
        .filter((record) => record.id !== id)
        .map((record) => [record.id, settingsPatch(record, settings, now)] as const));
    });
    if (!source) throw this.notFound();
    const paused = updated.filter((record) => !record.enabled).length;
    this.options.recordEvent({
      eventType: 'subscription.settings_applied',
      message: `已把「${source.title}」的收集設定套用到其他 ${updated.length} 個 ${this.options.sources.subscriptionKindLabel(this.type)}。`, ...this.subject(id, source.title),
    });
    return { updated: updated.length, paused };
  }

  async planChecks(options: { overdue: boolean }): Promise<void> {
    const now = this.now();
    await this.store.updateWith((records) => new Map(records.flatMap((record) => {
      const next = plannedCheck(record, now, options);
      return next ? [[record.id, { nextCheckAt: next.toISOString() }] as const] : [];
    })));
  }

  async setEnabled(id: string, enabled: boolean): Promise<EnabledResult> {
    const current = await this.store.get(id);
    if (!current) throw this.notFound();
    if (current.enabled === enabled) return { subscription: current, submission: null };
    if (!enabled) {
      const record = await this.store.update(id, { enabled: false, nextCheckAt: null, autoPausedAt: null });
      if (!record) throw this.notFound();
      this.jobs.stopSubscription(this.type, id, 'subscription_paused');
      this.options.recordEvent({ eventType: 'subscription.paused', message: `已暫停「${record.title}」。`, ...this.subject(id, record.title) });
      return { subscription: record, submission: null };
    }
    const now = this.now();
    const record = await this.store.update(id, {
      enabled: true, checkFailures: null, autoPausedAt: null,
      lastDispatchedAt: now.toISOString(), nextCheckAt: checkAfter(now, current.settings.intervalMinutes).toISOString(),
    });
    if (!record) throw this.notFound();
    this.options.recordEvent({ eventType: 'subscription.resumed', message: `已恢復「${record.title}」。`, ...this.subject(id, record.title) });
    const submission = await this.jobs.submitCheck(this.type, record, 'resume');
    return { subscription: record, submission };
  }

  async remove(id: string, options: { documents?: RemovedDocuments } = {}): Promise<SubscriptionRemovalResult> {
    const removing = options.documents ?? 'keep';
    const deleteDocument = this.options.deleteDocument;
    if (removing === 'delete' && !deleteDocument) throw new CollectorError('invalid_request', '這個知識庫不支援刪除文件。');
    const record = await this.store.get(id);
    if (!record || !(await this.store.remove(id))) throw this.notFound();
    this.jobs.stopSubscription(this.type, id, 'subscription_removed');
    let deleted = 0;
    let failed = 0;
    let incomplete = false;
    try {
      if (removing === 'delete' && deleteDocument) {
        for (const document of await this.subscriptionDocuments(id)) {
          const outcome = await deleteQuietly(deleteDocument, document.id, this.options.log);
          if (outcome === 'deleted') deleted += 1;
          else if (outcome === 'failed') failed += 1;
        }
      }
    } catch (error) {
      this.options.log.write({ level: 'error', source: 'subscriptions', message: 'Deleting the documents of a removed subscription failed', error });
      incomplete = true;
    }
    const kept = await this.subscriptionDocuments(id).then((documents) => documents.length, () => failed);
    if (incomplete) failed = Math.max(failed, kept);
    const message = removing === 'keep' ? `已移除「${record.title}」，文件保留。`
      : failed > 0 ? `已移除「${record.title}」，刪除 ${deleted} 份文件，${failed} 份無法刪除。`
        : `已移除「${record.title}」，並刪除 ${deleted} 份文件。`;
    this.options.recordEvent({
      severity: failed > 0 ? 'warning' : 'info', eventType: 'subscription.removed', message,
      ...this.subject(id, record.title),
    });
    return { documentsKept: kept, documentsDeleted: deleted, documentsFailed: failed };
  }

  private async subscriptionDocuments(id: string): Promise<DocumentMetadata[]> {
    return this.options.documents.publisherDocuments(this.type, id);
  }

  async checkable(ids: readonly string[]): Promise<SubscriptionRecord[]> {
    const all = await this.store.list();
    return [...new Set(ids)].map((id) => this.requireCheckable(all.find((candidate) => candidate.id === id)));
  }

  async startRun(request: StartRunRequest): Promise<JobSubmission[]> {
    let selected: SubscriptionRecord[];
    if (request.subscriptionIds && request.trigger === 'scheduled') {
      const ids = new Set(request.subscriptionIds);
      selected = (await this.store.list()).filter((record) => ids.has(record.id) && record.enabled);
    } else if (request.subscriptionIds) {
      selected = await this.checkable(request.subscriptionIds);
    } else {
      selected = (await this.store.list()).filter((record) => record.enabled);
    }
    if (selected.length === 0) {
      if (request.trigger === 'scheduled') return [];
      throw new CollectorError('invalid_request', '沒有可檢查的訂閱。');
    }
    return this.dispatch(selected, request.trigger);
  }

  private async dispatch(selected: readonly SubscriptionRecord[], trigger: StartRunRequest['trigger']): Promise<JobSubmission[]> {
    const now = this.now();
    const submissions: JobSubmission[] = [];
    for (const record of selected) {
      submissions.push(await this.jobs.submitCheck(this.type, record, trigger));
    }
    await this.recordDispatch(selected.map((record) => record.id), trigger, now);
    return submissions;
  }

  private async recordDispatch(dispatchedIds: readonly string[], trigger: StartRunRequest['trigger'], now: Date): Promise<void> {
    const ids = new Set(dispatchedIds);
    await this.store.updateWith((records) => new Map(records
      .filter((record) => ids.has(record.id) && record.enabled)
      .map((record) => [record.id, {
        lastDispatchedAt: now.toISOString(), nextCheckAt: nextCheckAfterDispatch(record, trigger, now).toISOString(),
      }] as const)));
  }

  private requireCheckable(record: SubscriptionRecord | null | undefined): SubscriptionRecord {
    if (!record) throw this.notFound();
    if (!record.enabled) throw new CollectorError('subscription_paused', `「${record.title}」已暫停，請先恢復訂閱。`);
    return record;
  }

  async stopped(id: string): Promise<SkipReason | null> {
    return stoppedReason(await this.store.get(id));
  }

  async checkNow(id: string): Promise<JobSubmission> {
    const record = this.requireCheckable(await this.store.get(id));
    const now = this.now();
    const submission = await this.jobs.submitCheck(this.type, record, 'manual');
    await this.recordDispatch([record.id], 'manual', now);
    return submission;
  }

  async planCheck(id: string, at: Date): Promise<CheckPlan | { stopped: SkipReason }> {
    const record = await this.store.get(id);
    if (!record?.enabled) return { stopped: record ? 'subscription_paused' : 'subscription_removed' };
    const range = this.subscription.checkRange(record.settings, at);
    return checkPlan(record, range, excludedItems(record, this.keyField, range.since.toISOString()), record.settings.documentStatus);
  }

  async checked(id: string, report: CheckReport): Promise<SkipReason | null> {
    const record = await this.updateProgress(id, (current) => progressAfterCheck(current, this.keyField, report));
    return stoppedReason(record ?? await this.store.get(id));
  }

  async checkEnded(id: string, end: CheckEnd): Promise<void> {
    let paused: CheckFailures | null | undefined;
    const record = await this.updateProgress(id, (current) => {
      const progress = progressAfterCheckEnd(current, end);
      paused = progress.autoPaused;
      return progress.patch;
    });
    if (!paused || !record) return;
    this.jobs.stopSubscription(this.type, id, 'subscription_paused');
    this.options.recordEvent({
      eventType: 'subscription.auto_paused',
      message: `「${record.title}」連續 ${paused.count} 次檢查失敗，已自動暫停：${paused.error.message}`,
      errorCode: paused.error.code, ...this.subject(id, record.title),
    });
    try { await this.options.onAutoPaused?.(record); }
    catch (error) { this.options.log.write({ level: 'warn', source: 'subscriptions', message: 'Unable to send auto-pause notification', error }); }
  }

  async itemCollected(id: string, itemKey: string): Promise<void> {
    await this.updateProgress(id, (current) => progressAfterItemCollected(current, this.keyField, itemKey));
  }

  async itemFailed(id: string, item: FailedItem, error: JobError, failureClass: FailureClass): Promise<ItemFailureEntry | null> {
    let recorded: ItemFailureEntry | null = null;
    await this.updateProgress(id, (current) => {
      const failure = progressAfterItemFailed(current, item, error, failureClass, {
        keyField: this.keyField, now: this.now(), keepsUrl: !this.item.urlForKey,
      });
      recorded = failure?.entry ?? null;
      return failure?.patch ?? null;
    });
    return recorded;
  }

  async itemOutOfRange(id: string, itemKey: string, before: string): Promise<void> {
    await this.updateProgress(id, (current) => progressAfterItemOutOfRange(current, this.keyField, itemKey, before));
  }

  async subscribe(target: SubscriptionTarget, settings: SubscriptionSettings): Promise<SubscribeResult> {
    const existing = await this.store.get(target.id);
    if (existing) return { subscription: existing, outcome: 'existing', check: null };
    const now = this.now();
    const subscription = await this.store.add({
      id: target.id, title: target.title, url: target.url, enabled: true, addedAt: now.toISOString(), updatedAt: now.toISOString(), lastCheckedAt: null,
      checkFailures: null, autoPausedAt: null,
      settings: { ...settings }, lastDispatchedAt: now.toISOString(), nextCheckAt: checkAfter(now, settings.intervalMinutes).toISOString(),
    });
    this.options.recordEvent({ eventType: 'subscription.added', message: `已訂閱「${subscription.title}」。`, ...this.subject(subscription.id, subscription.title) });
    const check = await this.jobs.submitCheck(this.type, subscription, 'subscribe');
    return { subscription, outcome: 'created', check };
  }

  private async updateProgress(
    id: string, change: (current: SubscriptionRecord) => SubscriptionPatch | null,
  ): Promise<SubscriptionRecord | undefined> {
    const [record] = await this.store.updateWith((records) => {
      const current = records.find((candidate) => candidate.id === id);
      const patch = current ? change(current) : null;
      return new Map(patch ? [[id, patch]] : []);
    });
    return record;
  }

  private get keyField(): string {
    return this.subscription.storage.outOfRangeKeyField;
  }

  private notFound(): CollectorError {
    return new CollectorError('subscription_not_found', `找不到這個 ${this.options.sources.subscriptionKindLabel(this.type)}訂閱。`);
  }

  private subject(id: string, title: string): { sourceType: string; sourceId: string; sourceTitle: string; subscriptionId: string; namesSource: true } {
    return { sourceType: this.type, sourceId: id, sourceTitle: title, subscriptionId: id, namesSource: true };
  }
}

function settingsPatch(record: SubscriptionRecord, settings: SubscriptionSettings, now: Date): SubscriptionPatch {
  const next = nextCheckAfterIntervalChange(record, settings.intervalMinutes, now);
  return { settings: { ...settings }, ...(next ? { nextCheckAt: next.toISOString() } : {}) };
}

function stoppedReason(record: SubscriptionRecord | null | undefined): SkipReason | null {
  if (!record) return 'subscription_removed';
  return record.enabled ? null : 'subscription_paused';
}

async function deleteQuietly(
  deleteDocument: (id: string) => Promise<unknown>, id: string, log: LogWriter,
): Promise<'deleted' | 'gone' | 'failed'> {
  try {
    await deleteDocument(id);
    return 'deleted';
  } catch (error) {
    if (error instanceof CollectorError && (error.code === 'document_deleted' || error.code === 'document_not_found')) return 'gone';
    log.write({ level: 'error', source: 'subscriptions', message: 'Document deletion failed', error });
    return 'failed';
  }
}

async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  timers: Timers,
  cancel?: AbortSignal,
): Promise<T> {
  const timeout = new AbortController();
  const cancelTimer = timers.after(timeoutMs, () => timeout.abort(new CollectorError('network_error', message)));
  const signal = AbortSignal.any([timeout.signal, ...(cancel ? [cancel] : [])]);
  const stopped = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    return await Promise.race([work(signal), stopped]);
  } finally {
    cancelTimer();
  }
}
