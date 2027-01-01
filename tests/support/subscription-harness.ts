import { openJobRecords, type JobRecords } from '../../src/app/runtime/job-records.js';
import { vaultEventRecorder } from '../../src/domain/activity/vault-events.js';
import type { Connectivity } from '../../src/domain/jobs/connectivity.js';
import type { JobManager } from '../../src/domain/jobs/job-manager.js';
import type { Pacing } from '../../src/domain/pacing/pacing-gate.js';
import { youtubePlugin } from '../../src/domain/sources/youtube/server.js';
import { SubscriptionJobCoordinator } from '../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { JsonSubscriptionStore, type SubscriptionStore } from '../../src/domain/subscriptions/storage/subscription-store.js';
import { SubscriptionService } from '../../src/domain/subscriptions/subscription-service.js';
import { DocumentService } from '../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../src/domain/vault/vault-files.js';
import type { VaultEvent, VaultEventRecorder } from '../../src/shared/activity/activity-types.js';
import type { DocumentVault } from '../../src/shared/documents/document-vault.js';
import type { CollectionPause } from '../../src/shared/jobs/collection-pause.js';
import type { JobView } from '../../src/shared/jobs/job-types.js';
import type { Timers } from '../../src/shared/lib/time.js';
import type { LogWriter } from '../../src/shared/log/log-types.js';
import type { SubscribingPlugin } from '../../src/shared/sources/source-contract.js';
import type { SourceRegistry } from '../../src/shared/sources/source-registry.js';
import type { SubscriptionRecord, SubscriptionSettings } from '../../src/shared/subscriptions/subscription-types.js';
import { memoryCatalogVault, testDocumentService } from './document-vault-stubs.js';
import { TestJobChanges, registerJobChanges, waitForJobSettled, type TestResources } from './job-harness.js';
import { createdSubscription, createJobManager } from './job-manager.js';
import { memoryJobRecords } from './job-records.js';
import { recordingLog } from './log.js';
import { PRODUCT_SOURCES } from './product-sources.js';
import { MemoryDocuments, SyntheticYouTube } from './synthetic-youtube.js';

export interface AttachCoordinatorOptions {
  type: string;
  sources: SourceRegistry;
  store: SubscriptionStore;
  jobs: JobManager;
  documents: Pick<DocumentService, 'isKnown'>;
  plugin: Pick<SubscribingPlugin, 'urlCollection'>;
  recordEvent: VaultEventRecorder;
  log?: LogWriter;
  now: () => Date;
  onAutoPaused?: (record: SubscriptionRecord) => void | Promise<void>;
}

/** Creates and attaches a `SubscriptionJobCoordinator` for a subscribing plugin. */
export function attachSubscriptionCoordinator(options: AttachCoordinatorOptions): SubscriptionJobCoordinator {
  const { subscription } = options.plugin.urlCollection;
  const coordinator = new SubscriptionJobCoordinator({
    type: options.type,
    sources: options.sources,
    store: options.store,
    jobs: options.jobs,
    log: options.log ?? recordingLog(),
    recordEvent: options.recordEvent,
    resolveTarget: (url, context) => subscription.resolveTarget(url, context),
    listSubscriptionItems: (target, context) => subscription.listSubscriptionItems(target, context),
    isKnownDocument: (key) => options.documents.isKnown({ sourceType: options.type, sourceId: key }),
    recentTarget: () => undefined,
    onAutoPaused: options.onAutoPaused ?? (() => undefined),
    now: options.now,
  });
  coordinator.attach();
  return coordinator;
}

export interface YouTubeSubscriptionWorldOptions {
  capture?: number;
  discovery?: number;
  maxQueued?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  timers?: Timers;
  pacing?: Pacing[];
  pause?: CollectionPause;
  connectivity?: Connectivity;
  realVault?: boolean;
  jobsDirectory?: string;
  failDeleting?: (id: string) => boolean;
  autoCollection?: () => Promise<boolean>;
  onVaultEvent?: (entry: VaultEvent) => void;
}

export interface YouTubeSubscriptionWorld {
  readonly root: string;
  readonly clock: { now: Date };
  readonly now: () => Date;
  readonly source: SyntheticYouTube;
  readonly documents: MemoryDocuments;
  readonly records: JobRecords;
  readonly store: JobRecords['jobs'];
  readonly documentService: DocumentService;
  readonly jobs: JobManager;
  readonly channels: SubscriptionService;
  readonly channelStore: JsonSubscriptionStore;
  advance(ms: number): void;
  holdDiscovery(): () => void;
  subscribe(name: string, settings?: Partial<SubscriptionSettings>): Promise<{ id: string; first: JobView }>;
  restart(): Promise<void>;
}

/**
 * Builds a real `SubscriptionService` + `SubscriptionJobCoordinator` + `JobManager` wired to
 * `SyntheticYouTube` and tracks every open manager, store, hold, and temp dir in `resources`.
 */
export async function createYouTubeSubscriptionWorld(
  resources: TestResources,
  options: YouTubeSubscriptionWorldOptions = {},
): Promise<YouTubeSubscriptionWorld> {
  const root = await resources.tempDir('xr-subscriptions-');
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const source = new SyntheticYouTube();
  resources.onDispose(() => {
    source.holdCaptures = false;
    for (const id of source.holds.running()) source.release(id);
  });
  const memoryDocuments = new MemoryDocuments(now);
  const documents: DocumentVault = options.realVault
    ? memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now })
    : memoryDocuments;
  const diskChanges = options.jobsDirectory ? new TestJobChanges() : null;
  const records = resources.trackStore(
    options.jobsDirectory
      ? await openJobRecords(options.jobsDirectory, PRODUCT_SOURCES, { log: recordingLog(), now, noteChange: diskChanges!.note })
      : memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now }),
  );
  if (diskChanges) registerJobChanges(records.jobs, diskChanges);
  const store = records.jobs;
  const autoCollection = options.autoCollection ?? (async () => true);

  const build = () => {
    const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now });
    const documentService = testDocumentService(documents);
    const plugin = youtubePlugin(source);
    const baseRecordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
    const recordEvent: VaultEventRecorder = options.onVaultEvent
      ? (entry) => { options.onVaultEvent!(entry); baseRecordEvent(entry); }
      : baseRecordEvent;
    const jobs = resources.track(createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: root,
      vaultId: 'vault-id',
      store,
      plugins: [plugin],
      documents: documentService,
      now,
      limits: {
        discovery: options.discovery ?? 1,
        capture: options.capture ?? 4,
        ...(options.maxQueued !== undefined ? { maxQueued: options.maxQueued } : {}),
      },
      retry: {
        maxAttempts: options.maxAttempts ?? 1,
        ...(options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : {}),
      },
      ...(options.timers ? { timers: options.timers } : {}),
      ...(options.pacing ? { pacing: options.pacing } : {}),
      ...(options.pause ? { pause: options.pause } : {}),
      ...(options.connectivity ? { connectivity: options.connectivity } : {}),
    }));
    const coordinator = attachSubscriptionCoordinator({
      type: 'youtube',
      sources: PRODUCT_SOURCES,
      store: channelStore,
      jobs,
      documents: documentService,
      plugin,
      recordEvent,
      now,
    });
    const channels = new SubscriptionService('youtube', channelStore, coordinator, {
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      recordEvent,
      autoCollection,
      resolveTarget: (url) => source.resolveChannel(url),
      documents: documentService,
      deleteDocument: async (id) => {
        if (options.failDeleting?.(id)) throw new Error('disk error');
        return documentService.delete(id);
      },
      now,
    });
    return { channelStore, documentService, jobs, channels };
  };

  let current = build();

  return {
    root,
    clock,
    now,
    source,
    documents: memoryDocuments,
    records,
    store,
    get documentService() { return current.documentService; },
    get jobs() { return current.jobs; },
    get channels() { return current.channels; },
    get channelStore() { return current.channelStore; },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
    holdDiscovery() {
      let release!: () => void;
      source.holdDiscovery = new Promise<void>((resolve) => { release = resolve; });
      const unblock = () => { source.holdDiscovery = null; release(); };
      resources.onDispose(unblock);
      return unblock;
    },
    async subscribe(name: string, settings?: Partial<SubscriptionSettings>) {
      const added = await waitForJobSettled(current.jobs, (await current.channels.add(`@${name}`, settings)).job.id);
      const { subscriptionId, followUpJobId } = createdSubscription(added);
      return { id: subscriptionId, first: await waitForJobSettled(current.jobs, followUpJobId) };
    },
    async restart() {
      await current.jobs.close();
      current = build();
    },
  };
}
