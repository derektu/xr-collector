import type { VaultEventRecorder } from '../../shared/activity/activity-types.js';
import type { DocumentMetadata } from '../../shared/documents/document-types.js';
import type { PublisherCounts } from '../../shared/documents/document-vault.js';
import type { JobSubmission, JobView } from '../../shared/jobs/job-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { backgroundTimers, type Timers } from '../../shared/lib/time.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type {
  SubscriptionDefinition,
  SubscriptionTarget,
  UrlCollectionDefinition,
} from '../../shared/sources/source-contract.js';
import { applySettingsPatch } from '../../shared/sources/collection-settings.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type {
  ItemFailureEntry,
  PendingSubscription,
  Subscription,
  SubscriptionBase,
  SubscriptionPreview,
  SubscriptionRecord,
  SubscriptionSettings,
} from '../../shared/subscriptions/subscription-types.js';
import { checkAfter, nextCheckAfterIntervalChange, plannedCheck, type DispatchTrigger } from './scheduling/check-times.js';
import type { SubscriptionRemoval } from './storage/subscription-files.js';
import type { SubscriptionCoordinator } from './checks/subscription-jobs.js';
import { subscriptionBase, subscriptionList } from './subscription-list.js';
import type { SubscriptionPatch, SubscriptionStore } from './storage/subscription-store.js';
import { requireCheckable, subscriptionNotFound, subscriptionSubject } from './checks/subscription-work.js';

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
  subscription: SubscriptionBase;
  submission: JobSubmission | null;
}

export class SubscriptionService {
  private readonly now: () => Date;
  private readonly collection: UrlCollectionDefinition<SubscriptionSettings>;
  private readonly subscription: SubscriptionDefinition<SubscriptionSettings>;

  constructor(
    readonly type: string,
    private readonly store: SubscriptionStore,
    private readonly coordinator: SubscriptionCoordinator,
    private readonly options: SubscriptionServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    const { urlCollection } = options.sources.requireSubscribing(type);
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
      work: this.coordinator.work().subscriptions,
      loginRequired: (record) => this.options.loginRequired?.(record) ?? false,
    });
  }

  async pendingSubscriptions(): Promise<PendingSubscription[]> {
    const subscribed = new Set((await this.store.list()).map((record) => record.id));
    return this.coordinator.work().adds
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
    return this.coordinator.checkJobs().get(id) ?? [];
  }

  async itemFailures(id: string): Promise<readonly ItemFailureEntry[]> {
    return (await this.store.get(id))?.failures ?? [];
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
    return this.coordinator.submitAdd(inputUrl, applySettingsPatch(this.subscription.defaults, settings));
  }

  async updateSettings(id: string, patch: Partial<SubscriptionSettings>): Promise<SubscriptionBase> {
    this.subscription.parseSettingsPatch(patch, { allowEmpty: true });
    const now = this.now();
    const [record] = await this.store.updateWith((records) => {
      const current = records.find((candidate) => candidate.id === id);
      return new Map(current ? [[id, settingsPatch(current, applySettingsPatch(current.settings, patch), now)]] : []);
    });
    if (!record) throw subscriptionNotFound(this.options.sources, this.type);
    this.options.recordEvent({
      eventType: 'subscription.settings_updated',
      message: `已更新「${record.title}」的收集設定。`,
      ...subscriptionSubject(this.type, id, record.title),
    });
    return subscriptionBase(record);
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
    if (!source) throw subscriptionNotFound(this.options.sources, this.type);
    const paused = updated.filter((record) => !record.enabled).length;
    this.options.recordEvent({
      eventType: 'subscription.settings_applied',
      message: `已把「${source.title}」的收集設定套用到其他 ${updated.length} 個 ${this.options.sources.subscriptionKindLabel(this.type)}。`,
      ...subscriptionSubject(this.type, id, source.title),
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
    if (!current) throw subscriptionNotFound(this.options.sources, this.type);
    if (current.enabled === enabled) return { subscription: subscriptionBase(current), submission: null };
    if (!enabled) {
      const record = await this.store.update(id, { enabled: false, nextCheckAt: null, autoPausedAt: null });
      if (!record) throw subscriptionNotFound(this.options.sources, this.type);
      this.coordinator.stopSubscription(id, 'subscription_paused');
      this.options.recordEvent({
        eventType: 'subscription.paused',
        message: `已暫停「${record.title}」。`,
        ...subscriptionSubject(this.type, id, record.title),
      });
      return { subscription: subscriptionBase(record), submission: null };
    }
    const now = this.now();
    const record = await this.store.update(id, {
      enabled: true, checkFailures: null, autoPausedAt: null,
      lastDispatchedAt: now.toISOString(), nextCheckAt: checkAfter(now, current.settings.intervalMinutes).toISOString(),
    });
    if (!record) throw subscriptionNotFound(this.options.sources, this.type);
    this.options.recordEvent({
      eventType: 'subscription.resumed',
      message: `已恢復「${record.title}」。`,
      ...subscriptionSubject(this.type, id, record.title),
    });
    const submission = await this.coordinator.submitCheck(record, 'resume');
    return { subscription: subscriptionBase(record), submission };
  }

  async remove(id: string, options: { documents?: RemovedDocuments } = {}): Promise<SubscriptionRemovalResult> {
    const removing = options.documents ?? 'keep';
    const deleteDocument = this.options.deleteDocument;
    if (removing === 'delete' && !deleteDocument) throw new CollectorError('invalid_request', '這個知識庫不支援刪除文件。');
    const record = await this.store.get(id);
    if (!record || !(await this.store.remove(id))) throw subscriptionNotFound(this.options.sources, this.type);
    this.coordinator.stopSubscription(id, 'subscription_removed');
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
      ...subscriptionSubject(this.type, id, record.title),
    });
    return { documentsKept: kept, documentsDeleted: deleted, documentsFailed: failed };
  }

  async checkable(ids: readonly string[]): Promise<SubscriptionRecord[]> {
    const all = await this.store.list();
    return [...new Set(ids)].map((id) => requireCheckable(this.options.sources, this.type, all.find((candidate) => candidate.id === id)));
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
    return this.coordinator.dispatchChecks(selected, request.trigger);
  }

  private async subscriptionDocuments(id: string): Promise<DocumentMetadata[]> {
    return this.options.documents.publisherDocuments(this.type, id);
  }
}

function settingsPatch(record: SubscriptionRecord, settings: SubscriptionSettings, now: Date): SubscriptionPatch {
  const next = nextCheckAfterIntervalChange(record, settings.intervalMinutes, now);
  return { settings: { ...settings }, ...(next ? { nextCheckAt: next.toISOString() } : {}) };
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
