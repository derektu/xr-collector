import type { NoteChange } from '../../shared/api/changes.js';
import {
  openVault,
  VaultOperations,
  type DocumentService,
  type OpenedVault,
  type VaultSelection,
} from '../../domain/vault/index.js';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import { subscribes, type SourceRegistry } from '../../shared/sources/source-registry.js';
import type { SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';
import {
  CollectionScheduler,
  JsonScheduleStore,
  JsonSubscriptionStore,
  RecentTargets,
  SubscriptionJobCoordinator,
  SubscriptionService,
  SubscriptionServices,
  type SchedulerOptions,
} from '../../domain/subscriptions/index.js';
import { JobStore, type Connectivity, type JobManager, type RetryPolicy } from '../../domain/jobs/index.js';
import { assembleJobManager } from './job-executors.js';
import type { Pacing } from '../../domain/pacing/index.js';
import type { CollectionPause } from '../../shared/jobs/collection-pause.js';
import type { SourcePlugin } from '../../shared/sources/source-contract.js';
import { backgroundTimers, type Timers } from '../../shared/lib/time.js';
import { ActivityLog, vaultEventRecorder } from '../../domain/activity/index.js';
import { startSearchRuntime, type SearchRuntime } from '../../domain/search/index.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type { VaultEventRecorder } from '../../shared/activity/activity-types.js';

interface Bundle {
  vault: OpenedVault;
  recordEvent: VaultEventRecorder;
  documents: DocumentService;
  subscriptions: SubscriptionServices;
  jobs: JobManager;
  schedule: CollectionScheduler;
  runtime: SearchRuntime;
  stopPurging?: () => void;
}
export interface WorkspaceOptions {
  root: string;
  selection: VaultSelection;
  exportFolder: string;
  backupFolder: string;
  createdBy: string;
  sources: SourceRegistry;
  log: LogWriter;
  plugins: readonly SourcePlugin[];
  searchLexicon: string;
  searchData: string;
  catalogData: string;
  createSearch?: (root: string, statusChanged: () => void) => Promise<SearchRuntime>;
  jobStore?: JobStore;
  pacing?: readonly Pacing[];
  pause?: CollectionPause;
  connectivity?: Connectivity;
  jobRetry?: Partial<RetryPolicy>;
  jobTimers?: Timers;
  scheduleTimer?: SchedulerOptions['setTimer'];
  fixedLocation?: boolean;
  noteChange?: NoteChange;
  onAutoPaused?: (vaultId: string, sourceType: string, subscription: SubscriptionRecord) => void | Promise<void>;
}

export function forwarding<T extends object>(target: () => T): T {
  return new Proxy({} as T, {
    get(_object, key) {
      const object = target();
      const value: unknown = Reflect.get(object, key);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}

export class VaultWorkspace {
  private current: Bundle;
  readonly operations: VaultOperations;
  readonly documents = forwarding(() => this.current.documents);
  readonly subscriptions = forwarding(() => this.current.subscriptions);
  readonly jobs = forwarding(() => this.current.jobs);
  readonly schedule = forwarding(() => this.current.schedule);
  readonly search = forwarding<TranscriptSearch>(() => this.current.runtime.search);

  private constructor(
    private readonly options: WorkspaceOptions,
    private readonly jobStore: JobStore,
    private readonly noteChange: NoteChange,
    initial: Bundle,
  ) {
    this.current = initial;
    this.operations = new VaultOperations({
      sources: options.sources, selection: options.selection,
      exportFolder: options.exportFolder, backupFolder: options.backupFolder, createdBy: options.createdBy,
      noteChange: this.noteChange, log: options.log,
      ...(options.fixedLocation ? { fixedLocation: options.fixedLocation } : {}),
    }, {
      current: () => ({ vault: this.current.vault, search: this.current.runtime.search }),
      hold: () => this.current.jobs.hold(),
      idle: () => this.current.schedule.idle(),
      suspend: (value) => this.current.schedule.setSuspended(value),
      event: (entry) => this.jobStore.event(entry),
      flushJobs: () => this.jobStore.flush(),
      reloadSchedule: () => this.reloadSchedule(),
      prepare: (root) => this.prepare(root),
    });
  }

  async notificationSubscriptions(): Promise<Array<{ vaultId: string; sourceType: string; subscription: SubscriptionRecord }>> {
    const rows: Array<{ vaultId: string; sourceType: string; subscription: SubscriptionRecord }> = [];
    for (const service of this.current.subscriptions.all()) {
      for (const subscription of await service.list()) rows.push({ vaultId: this.current.vault.vaultId, sourceType: service.type, subscription });
    }
    return rows;
  }
  activeVaultId(): string { return this.current.vault.vaultId; }

  static async open(options: WorkspaceOptions): Promise<VaultWorkspace> {
    const jobStore = options.jobStore ?? JobStore.memory(options.sources, ActivityLog.memory({ log: options.log }), options.log);
    const noteChange: NoteChange = (change) => options.noteChange?.(change);
    const initial = await makeBundle(options.root, options, jobStore, noteChange);
    try {
      const workspace = new VaultWorkspace(options, jobStore, noteChange, initial);
      await initial.jobs.resume();
      await initial.schedule.start();
      workspace.startPurging();
      return workspace;
    } catch (error) {
      await initial.jobs.close().catch(() => undefined);
      await initial.runtime.close().catch(() => undefined);
      initial.vault.close();
      throw error;
    }
  }

  activityScope(): { vaultPath: string; vaultId: string } {
    return { vaultPath: this.current.vault.root, vaultId: this.current.vault.vaultId };
  }

  private async prepare(root: string) {
    const candidate = await makeBundle(root, this.options, this.jobStore, this.noteChange);
    const discard = async () => {
      await this.step('Candidate schedule shutdown failed', () => candidate.schedule.close());
      await this.step('Candidate jobs shutdown failed', () => candidate.jobs.close());
      await this.step('Candidate search shutdown failed', () => candidate.runtime.close());
      candidate.vault.close();
    };
    try {
      await candidate.runtime.ready();
      await candidate.schedule.getSchedule();
    } catch (error) {
      await discard();
      throw error;
    }
    return {
      activate: () => {
        const previous = this.current;
        this.current = candidate;
        return { root: previous.vault.root, settle: (reason: string) => this.switchFrom(previous, reason) };
      },
      discard,
    };
  }

  private startPurging(): void {
    this.current.stopPurging = this.current.documents.trash.purgeEveryDay(backgroundTimers);
  }

  private async switchFrom(previous: Bundle, reason: string): Promise<{ interruptedJobs: number; resumedJobs: number }> {
    previous.stopPurging?.();
    const interruptedJobs = previous.jobs.unfinishedCount();
    await this.step('Previous schedule shutdown failed', () => previous.schedule.close());
    await this.step('Previous jobs shutdown failed', () => previous.jobs.close(reason, 'vault_switch'));
    await this.step('Previous search shutdown failed', () => previous.runtime.close());
    previous.vault.close();
    await this.step('Resuming jobs failed', () => this.current.jobs.resume());
    await this.step('Schedule start failed', () => this.current.schedule.start());
    this.startPurging();
    return { interruptedJobs, resumedJobs: this.current.jobs.unfinishedCount() };
  }

  private async reloadSchedule(): Promise<void> {
    await this.current.schedule.close();
    for (const service of this.current.subscriptions.all()) await service.planChecks({ overdue: false });
    this.current.schedule = makeScheduler(this.current, this.options, this.noteChange);
    this.current.schedule.setSuspended(true);
    await this.current.schedule.start();
  }

  private async step(label: string, work: () => Promise<unknown>): Promise<void> {
    try { await work(); } catch (error) { this.options.log.write({ level: 'error', source: 'runtime', message: label, error }); }
  }

  async close(): Promise<void> {
    await this.step('Data exchange shutdown failed', () => this.operations.finished());
    this.operations.dropPreview();
    this.current.stopPurging?.();
    const drained = await Promise.allSettled([
      this.current.schedule.close(),
      this.current.jobs.close(),
    ]);
    const search = await Promise.allSettled([this.current.runtime.close()]);
    this.current.vault.close();
    const failed = [...drained, ...search].find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

async function makeBundle(root: string, options: WorkspaceOptions, jobStore: JobStore, noteChange: NoteChange): Promise<Bundle> {
  const vault = await openVault(root, { sources: options.sources, log: options.log, catalogData: options.catalogData });
  const searchChanged = () => noteChange({ kind: 'search' });
  let runtime: SearchRuntime;
  try {
    runtime = options.createSearch ? await options.createSearch(root, searchChanged) : await startSearchRuntime({
      vault: vault.documents, lexiconPath: options.searchLexicon, searchData: options.searchData, vaultRoot: root, log: options.log,
      statusChanged: searchChanged,
    });
  } catch (error) {
    vault.close();
    throw error;
  }
  const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: vault.vaultId }, jobStore);
  const documents = vault.documentService(runtime.search, { recordEvent, noteChange });
  const plugins = options.plugins;
  const recentTargets = new RecentTargets();
  const jobs = assembleJobManager({
    vaultPath: root,
    vaultId: vault.vaultId,
    store: jobStore,
    sources: options.sources,
    plugins,
    documents,
    log: options.log,
    ...(options.jobRetry ? { retry: options.jobRetry } : {}),
    ...(options.jobTimers ? { timers: options.jobTimers } : {}),
    ...(options.pacing ? { pacing: options.pacing } : {}),
    ...(options.pause ? { pause: options.pause } : {}),
    ...(options.connectivity ? { connectivity: options.connectivity } : {}),
  });
  const onAutoPaused = options.onAutoPaused;
  const autoCollection = () => bundle.schedule.isEnabled();
  const services = plugins.filter(subscribes).map((plugin) => {
    const store = new JsonSubscriptionStore(vault.files, plugin.id, { noteChange });
    const { login, subscription } = plugin.urlCollection;
    const coordinator = new SubscriptionJobCoordinator({
      type: plugin.id,
      sources: options.sources,
      store,
      jobs,
      log: options.log,
      recordEvent,
      resolveTarget: (url, context) => subscription.resolveTarget(url, context),
      listSubscriptionItems: (target, context) => subscription.listSubscriptionItems(target, context),
      isKnownDocument: (key) => documents.isKnown({ sourceType: plugin.id, sourceId: key }),
      recentTarget: (url) => recentTargets.get(plugin.id, url),
      ...(onAutoPaused ? { onAutoPaused: (record) => onAutoPaused(vault.vaultId, plugin.id, record) } : {}),
    });
    coordinator.attach();
    return new SubscriptionService(plugin.id, store, coordinator, {
      sources: options.sources,
      log: options.log,
      recordEvent,
      autoCollection,
      resolveTarget: async (url, signal) => {
        const target = await subscription.resolveTarget(url, { priority: 'interactive', signal });
        recentTargets.remember(plugin.id, url, target);
        try {
          const targetInput = plugin.urlCollection.classify(target.url);
          if (targetInput.kind === 'subscription') recentTargets.remember(plugin.id, targetInput.url, target);
        } catch { }
        return target;
      },
      documents,
      deleteDocument: (id) => documents.delete(id),
      ...(login ? { loginRequired: () => login.status() === 'required' } : {}),
    });
  });
  const subscriptions = new SubscriptionServices(options.sources, services);
  const partial = { vault, runtime, documents, subscriptions, jobs, recordEvent };
  const bundle: Bundle = { ...partial, schedule: makeScheduler(partial, options, noteChange) };
  return bundle;
}

function makeScheduler(
  bundle: Pick<Bundle, 'vault' | 'subscriptions' | 'recordEvent'>, { pause, scheduleTimer, log }: Pick<WorkspaceOptions, 'pause' | 'scheduleTimer' | 'log'>, noteChange: NoteChange,
): CollectionScheduler {
  return new CollectionScheduler(bundle.subscriptions.all(), new JsonScheduleStore(bundle.vault.files, noteChange), {
    log,
    recordEvent: bundle.recordEvent,
    ...(pause ? { pause } : {}),
    ...(scheduleTimer ? { setTimer: scheduleTimer } : {}),
  });
}
