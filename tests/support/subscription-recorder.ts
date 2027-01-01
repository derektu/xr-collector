import type { VaultEvent, VaultEventRecorder } from '../../src/shared/activity/activity-types.js';
import type { DocumentCollector } from '../../src/shared/documents/document-collector.js';
import type { CheckJobTrigger, JobSubmission, SkipReason } from '../../src/shared/jobs/job-types.js';
import type { LogWriter } from '../../src/shared/log/log-types.js';
import type { SourcePlugin, SubscriptionTarget } from '../../src/shared/sources/source-contract.js';
import { subscribes, type SourceRegistry } from '../../src/shared/sources/source-registry.js';
import type { CheckFailures, SubscriptionRecord, SubscriptionSettings } from '../../src/shared/subscriptions/subscription-types.js';
import type { JobManager } from '../../src/domain/jobs/job-manager.js';
import { SubscriptionJobCoordinator } from '../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { applySubscriptionPatch, type SubscriptionPatch, type SubscriptionStore } from '../../src/domain/subscriptions/storage/subscription-store.js';
import type { SubscriptionRemoval } from '../../src/domain/subscriptions/storage/subscription-files.js';
import { recordingLog } from './log.js';
import { PRODUCT_SOURCES } from './product-sources.js';

/** A subscription held in the in-memory store. */
export interface RecordedSubscription extends SubscriptionRecord {
  type: string;
}

/** One `lastCheckedAt` write persisted by `SubscriptionJobCoordinator` to the store. */
export interface CheckEndWrite {
  type: string;
  id: string;
  at: string;
  checkFailures: CheckFailures | null;
}

export interface AttachRecorderOptions {
  plugins: readonly SourcePlugin[];
  documents: Pick<DocumentCollector, 'isKnown'>;
  log?: LogWriter;
  recordEvent?: VaultEventRecorder;
  recentTarget?: (type: string, url: string) => SubscriptionTarget | undefined;
  now?: () => Date;
  onBeforeUpdate?: (
    type: string,
    id: string,
    patch: SubscriptionPatch,
    proceed: () => Promise<SubscriptionRecord | null>,
  ) => Promise<SubscriptionRecord | null>;
}

class MemorySubscriptionStore implements SubscriptionStore {
  constructor(
    private readonly type: string,
    private readonly recorder: SubscriptionRecorder,
    private readonly onBeforeUpdate?: AttachRecorderOptions['onBeforeUpdate'],
  ) {}

  async list(): Promise<SubscriptionRecord[]> {
    return [...this.recorder.subscriptions.values()]
      .filter((record) => record.type === this.type)
      .map((record) => structuredClone(record));
  }

  async get(id: string): Promise<SubscriptionRecord | null> {
    const record = this.recorder.subscriptions.get(key(this.type, id));
    return record ? structuredClone(record) : null;
  }

  async add(record: SubscriptionRecord): Promise<SubscriptionRecord> {
    const existing = this.recorder.subscriptions.get(key(this.type, record.id));
    if (existing) return structuredClone(existing);
    const stored: RecordedSubscription = { ...structuredClone(record), type: this.type };
    this.recorder.subscriptions.set(key(this.type, record.id), stored);
    if (this.recorder.hangAfterSubscribe) {
      this.recorder.hangAfterSubscribe = false;
      await this.recorder.waitForHangRelease();
    }
    return structuredClone(stored);
  }

  async update(id: string, patch: SubscriptionPatch): Promise<SubscriptionRecord | null> {
    const apply = async (): Promise<SubscriptionRecord | null> => {
      const record = this.recorder.subscriptions.get(key(this.type, id));
      if (!record) return null;
      const next: RecordedSubscription = { ...applySubscriptionPatch(record, structuredClone(patch)), type: record.type };
      this.recorder.subscriptions.set(key(this.type, id), next);
      if (patch.lastCheckedAt !== undefined && patch.lastCheckedAt !== null) {
        this.recorder.checkEnds.push({
          type: this.type,
          id,
          at: patch.lastCheckedAt,
          checkFailures: structuredClone(next.checkFailures),
        });
      }
      return structuredClone(next);
    };
    if (this.onBeforeUpdate) {
      return this.onBeforeUpdate(this.type, id, patch, apply);
    }
    return apply();
  }

  async updateWith(change: (records: readonly SubscriptionRecord[]) => Map<string, SubscriptionPatch>): Promise<SubscriptionRecord[]> {
    const updated: SubscriptionRecord[] = [];
    for (const [id, patch] of change(await this.list())) {
      const record = await this.update(id, patch);
      if (record) updated.push(record);
    }
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    return this.recorder.subscriptions.delete(key(this.type, id));
  }

  async removals(): Promise<SubscriptionRemoval[]> {
    return [];
  }
}

/**
 * An in-memory test harness wired to real `SubscriptionJobCoordinator` instances: it stores
 * subscriptions in memory, attaches unmodified coordinators to a `JobManager`, and exposes the
 * persisted records, `lastCheckedAt` writes, and emitted vault events for assertions.
 */
export class SubscriptionRecorder {
  readonly subscriptions = new Map<string, RecordedSubscription>();
  readonly checkEnds: CheckEndWrite[] = [];
  readonly events: VaultEvent[] = [];
  /** Set to make the next `store.add` persist the subscription and then never return, as a process killed right after. */
  hangAfterSubscribe = false;
  private readonly coordinators = new Map<string, SubscriptionJobCoordinator>();
  private readonly hangReleasers: Array<() => void> = [];

  waitForHangRelease(): Promise<void> {
    return new Promise<void>((resolve) => { this.hangReleasers.push(resolve); });
  }

  releaseHangs(): void {
    for (const release of this.hangReleasers.splice(0)) release();
  }

  constructor(private readonly sources: SourceRegistry = PRODUCT_SOURCES) {}

  attach(jobs: JobManager, options: AttachRecorderOptions): this {
    this.coordinators.clear();
    const log = options.log ?? recordingLog();
    const recordEvent: VaultEventRecorder = (entry) => {
      this.events.push(entry);
      options.recordEvent?.(entry);
    };
    for (const plugin of options.plugins.filter(subscribes)) {
      const store = new MemorySubscriptionStore(plugin.id, this, options.onBeforeUpdate);
      const { subscription } = plugin.urlCollection;
      const coordinator = new SubscriptionJobCoordinator({
        type: plugin.id,
        sources: this.sources,
        store,
        jobs,
        log,
        recordEvent,
        resolveTarget: (url, context) => subscription.resolveTarget(url, context),
        listSubscriptionItems: (target, context) => subscription.listSubscriptionItems(target, context),
        isKnownDocument: (itemKey) => options.documents.isKnown({ sourceType: plugin.id, sourceId: itemKey }),
        recentTarget: (url) => options.recentTarget?.(plugin.id, url),
        onAutoPaused: () => undefined,
        ...(options.now ? { now: options.now } : {}),
      });
      coordinator.attach();
      this.coordinators.set(plugin.id, coordinator);
    }
    return this;
  }

  coordinator(type: string): SubscriptionJobCoordinator {
    const found = this.coordinators.get(type);
    if (!found) throw new Error(`No coordinator attached for ${type}`);
    return found;
  }

  submitAdd(type: string, url: string, settings?: SubscriptionSettings): Promise<JobSubmission> {
    return this.coordinator(type).submitAdd(url, settings);
  }

  submitCheck(type: string, target: SubscriptionTarget, trigger: CheckJobTrigger): Promise<JobSubmission> {
    return this.coordinator(type).submitCheck(target, trigger);
  }

  stopSubscription(type: string, id: string, reason: SkipReason): void {
    this.coordinator(type).stopSubscription(id, reason);
  }

  work(type: string) {
    return this.coordinator(type).work();
  }

  checkEndWrites(type: string, id?: string): CheckEndWrite[] {
    return this.checkEnds.filter((entry) => entry.type === type && (id === undefined || entry.id === id));
  }

  add(type: string, target: SubscriptionTarget, options: { enabled?: boolean; settings?: Partial<SubscriptionSettings> } = {}): RecordedSubscription {
    const now = new Date(0).toISOString();
    const subscription: RecordedSubscription = {
      type,
      id: target.id,
      title: target.title,
      url: target.url,
      enabled: options.enabled ?? true,
      addedAt: now,
      updatedAt: now,
      lastCheckedAt: null,
      lastDispatchedAt: null,
      nextCheckAt: null,
      checkFailures: null,
      autoPausedAt: null,
      settings: { ...this.sources.requireSubscribing(type).urlCollection.subscription.defaults, ...options.settings } as SubscriptionSettings,
    };
    this.subscriptions.set(key(type, target.id), subscription);
    return subscription;
  }

  get(type: string, id: string): RecordedSubscription | undefined {
    return this.subscriptions.get(key(type, id));
  }

  remove(type: string, id: string): void {
    this.subscriptions.delete(key(type, id));
  }
}

function key(type: string, id: string): string {
  return `${type}:${id}`;
}
