import type { StartRunRequest } from '../subscription-service.js';
import type { VaultEventRecorder } from '../../../shared/activity/activity-types.js';
import { PAUSE_MESSAGES, type CollectionPause } from '../../../shared/jobs/collection-pause.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { SerialQueue } from '../../../shared/lib/serial.js';
import { systemTimers } from '../../../shared/lib/time.js';
import type { LogWriter } from '../../../shared/log/log-types.js';
import type { CollectionSchedule, ScheduledCheck, SubscriptionRecord } from '../../../shared/subscriptions/subscription-types.js';
import type { JobSubmission } from '../../../shared/jobs/job-types.js';

export interface StoredSchedule {
  readonly enabled: boolean;
}

export interface ScheduleStore {
  load(): Promise<StoredSchedule>;
  save(schedule: StoredSchedule): Promise<void>;
}

export interface ScheduledRunner {
  readonly type: string;
  list(): Promise<SubscriptionRecord[]>;
  startRun(request: StartRunRequest): Promise<JobSubmission[]>;
  planChecks(options: { overdue: boolean }): Promise<void>;
}

export interface SchedulerOptions {
  log: LogWriter;
  now?: () => Date;
  pollIntervalMs?: number;
  setTimer?: (poll: () => Promise<void>, ms: number) => () => void;
  recordEvent?: VaultEventRecorder;
  pause?: CollectionPause;
}

export interface UpdateSchedule {
  enabled: boolean;
}

export class CollectionScheduler {
  private readonly now: () => Date;
  private readonly pollIntervalMs: number;
  private schedule: StoredSchedule | null = null;
  private readonly updates = new SerialQueue();
  private cancelTimer: (() => void) | null = null;
  private checking: Promise<void> | null = null;
  private suspended = false;
  private unsubscribePause: (() => void) | null = null;

  constructor(
    private readonly runners: readonly ScheduledRunner[],
    private readonly store: ScheduleStore,
    private readonly options: SchedulerOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.pollIntervalMs = options.pollIntervalMs ?? 15_000;
  }

  async start(): Promise<void> {
    await this.ensureLoaded();
    this.unsubscribePause ??= this.options.pause?.subscribe(({ reason, inForce, paused }) => {
      this.options.recordEvent?.({
        severity: 'info', eventType: inForce ? 'collection.paused' : 'collection.resumed', pauseReason: reason,
        message: inForce ? PAUSE_MESSAGES[reason].paused : PAUSE_MESSAGES[reason].resumed,
      });
      if (!paused) void this.checkNow().catch(this.reportScheduleError);
    }) ?? null;
    this.cancelTimer ??= (this.options.setTimer ?? intervalTimer)(
      () => this.checkNow().catch(this.reportScheduleError), this.pollIntervalMs);
    void this.checkNow().catch(this.reportScheduleError);
  }

  private readonly reportScheduleError = (error: unknown): void => {
    this.options.log.write({ level: 'error', source: 'subscriptions', message: 'Scheduled subscription check failed', error });
  };

  async close(): Promise<void> {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.unsubscribePause?.();
    this.unsubscribePause = null;
    await this.updates.idle();
    await this.checking;
  }

  async isEnabled(): Promise<boolean> {
    return (await this.ensureLoaded()).enabled;
  }

  async getSchedule(): Promise<CollectionSchedule> {
    const { enabled } = await this.ensureLoaded();
    let lastCheck: ScheduledCheck | null = null;
    let nextCheck: ScheduledCheck | null = null;
    for (const runner of this.runners) {
      for (const subscription of await runner.list()) {
        if (subscription.lastCheckedAt && (!lastCheck || subscription.lastCheckedAt > lastCheck.at)) {
          lastCheck = { type: runner.type, subscriptionId: subscription.id, title: subscription.title, at: subscription.lastCheckedAt };
        }
        if (enabled && subscription.enabled && subscription.nextCheckAt && (!nextCheck || subscription.nextCheckAt < nextCheck.at)) {
          nextCheck = { type: runner.type, subscriptionId: subscription.id, title: subscription.title, at: subscription.nextCheckAt };
        }
      }
    }
    return enabled ? { enabled: true, lastCheck, nextCheck } : { enabled: false, lastCheck };
  }

  async updateSchedule(input: UpdateSchedule): Promise<CollectionSchedule> {
    if (typeof input.enabled !== 'boolean') {
      throw new CollectorError('invalid_request', '自動檢查開關必須是 true 或 false。');
    }
    return this.updates.run(async () => {
      const current = await this.ensureLoaded();
      if (current.enabled !== input.enabled) {
        const next: StoredSchedule = { enabled: input.enabled };
        await this.store.save(next);
        this.schedule = next;
        if (next.enabled) for (const runner of this.runners) await runner.planChecks({ overdue: true });
        this.options.recordEvent?.({
          eventType: 'schedule.updated', message: next.enabled ? '已開啟自動檢查。' : '已關閉自動檢查。',
        });
      }
      return this.getSchedule();
    });
  }

  async runNow(): Promise<JobSubmission[]> {
    if (this.suspended) throw new CollectorError('vault_busy', '正在進行知識庫操作，請稍後再檢查。');
    const lists = await Promise.all(this.runners.map((runner) => runner.list()));
    const runners = this.runners.filter((_runner, index) => (lists[index] ?? []).some((subscription) => subscription.enabled));
    if (runners.length === 0) throw new CollectorError('invalid_request', '沒有可檢查的訂閱。');
    const submissions: JobSubmission[] = [];
    for (const runner of runners) submissions.push(...await runner.startRun({ trigger: 'manual' }));
    return submissions;
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
  }

  isBusy(): boolean {
    return this.checking !== null;
  }

  async idle(): Promise<void> {
    await this.checking?.catch(() => undefined);
    await this.updates.idle();
  }

  checkNow(): Promise<void> {
    if (this.suspended || this.options.pause?.paused) return Promise.resolve();
    if (this.checking) return this.checking;
    const operation = this.runDueChecks();
    this.checking = operation;
    const clearChecking = () => {
      if (this.checking === operation) this.checking = null;
    };
    void operation.then(clearChecking, clearChecking);
    return operation;
  }

  private async runDueChecks(): Promise<void> {
    const schedule = await this.ensureLoaded();
    if (!schedule.enabled) return;
    const due: Array<{ runner: ScheduledRunner; ids: string[] }> = [];
    for (const runner of this.runners) {
      let subscriptions = await runner.list();
      if (subscriptions.some((subscription) => subscription.enabled && !subscription.nextCheckAt)) {
        await runner.planChecks({ overdue: false });
        subscriptions = await runner.list();
      }
      const now = this.now().getTime();
      const ids = subscriptions
        .filter((subscription) => subscription.enabled && subscription.nextCheckAt && new Date(subscription.nextCheckAt).getTime() <= now)
        .map((subscription) => subscription.id);
      if (ids.length > 0) due.push({ runner, ids });
    }
    if (!(await this.ensureLoaded()).enabled) return;
    const count = due.reduce((sum, entry) => sum + entry.ids.length, 0);
    if (count === 0) return;
    this.options.recordEvent?.({
      eventType: 'schedule.dispatched', message: `定時檢查開始：${count} 個訂閱到了檢查時間。`,
    });
    for (const { runner, ids } of due) {
      await runner.startRun({ trigger: 'scheduled', subscriptionIds: ids }).catch((error: unknown) => {
        this.reportScheduleError(error);
        this.options.recordEvent?.({
          eventType: 'schedule.failed',
          message: error instanceof CollectorError ? `定時檢查無法派工：${error.message}` : '定時檢查無法派工。',
          ...(error instanceof CollectorError ? { errorCode: error.code } : {}),
        });
      });
    }
  }

  private async ensureLoaded(): Promise<StoredSchedule> {
    if (this.schedule) return this.schedule;
    const loaded = await this.store.load();
    return (this.schedule ??= { enabled: loaded.enabled });
  }
}

function intervalTimer(poll: () => Promise<void>, ms: number): () => void {
  return systemTimers.every(ms, () => { void poll(); });
}

