// Broken, adding, checking, pausing or removing a YouTube subscription fails.
import { describe, expect, it } from 'vitest';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { applySubscriptionPatch, type SubscriptionPatch, type SubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { EMPTY_LISTING, withoutDocumentChanges } from '../../support/document-vault-stubs.js';
import type { SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createJobManager } from '../../support/job-manager.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { memoryJobRecords } from '../../../src/app/runtime/job-records.js';
import type { YouTubeSource } from '../../../src/domain/sources/youtube/adapter.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { recordingLog } from '../../support/log.js';

class MemoryChannelStore implements SubscriptionStore {
  readonly channels: SubscriptionRecord[] = [];

  async list(): Promise<SubscriptionRecord[]> {
    return this.channels.map((channel) => ({ ...channel }));
  }

  async add(channel: SubscriptionRecord): Promise<SubscriptionRecord> {
    const existing = this.channels.find((candidate) => candidate.id === channel.id);
    if (existing) return existing;
    this.channels.push(channel);
    return channel;
  }

  async remove(id: string): Promise<boolean> {
    const index = this.channels.findIndex((channel) => channel.id === id);
    if (index < 0) return false;
    this.channels.splice(index, 1);
    return true;
  }

  async get(id: string): Promise<SubscriptionRecord | null> {
    return (await this.list()).find((channel) => channel.id === id) ?? null;
  }

  async updateWith(change: (channels: readonly SubscriptionRecord[]) => Map<string, SubscriptionPatch>): Promise<SubscriptionRecord[]> {
    const updated: SubscriptionRecord[] = [];
    for (const [id, patch] of change(await this.list())) {
      const channel = await this.update(id, patch);
      if (channel) updated.push(channel);
    }
    return updated;
  }

  async update(id: string, patch: SubscriptionPatch): Promise<SubscriptionRecord | null> {
    const index = this.channels.findIndex((candidate) => candidate.id === id);
    if (index < 0) return null;
    const updated = applySubscriptionPatch(this.channels[index]!, patch);
    this.channels[index] = updated;
    return { ...updated };
  }
}

const emptyVault: DocumentVault = {
  sources: PRODUCT_SOURCES,
  getByKey: async () => null,
  add: async () => { throw new Error('not used'); },
  ...EMPTY_LISTING,
  read: async () => null,
  ...withoutDocumentChanges(),
};

function setup(source: Partial<YouTubeSource> = {}, fixedNow?: Date) {
  const store = new MemoryChannelStore();
  const jobStore = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog() }).jobs;
  const plugin = youtubePlugin({
    resolveChannel: async () => { throw new Error('not used'); },
    discover: async () => [],
    capture: async () => { throw new Error('not used'); },
    ...source,
  });
  const documents = new DocumentService(emptyVault, undefined, { log: recordingLog() });
  const recordEvent = vaultEventRecorder({ vaultPath: '/vault', vaultId: 'vault-id' }, jobStore);
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: '/vault', vaultId: 'vault-id',
    store: jobStore,
    plugins: [plugin],
    documents,
  });
  const coordinator = new SubscriptionJobCoordinator({
    type: 'youtube',
    sources: PRODUCT_SOURCES,
    store,
    jobs,
    log: recordingLog(),
    recordEvent,
    resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
    listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
    isKnownDocument: (key) => documents.isKnown({ sourceType: 'youtube', sourceId: key }),
    ...(fixedNow ? { now: () => fixedNow } : {}),
  });
  coordinator.attach();
  const channels = new SubscriptionService('youtube', store, coordinator, {
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    recordEvent,
    autoCollection: async () => true,
    resolveTarget: async () => { throw new Error('not used'); },
    documents: EMPTY_LISTING,
    deleteDocument: async () => undefined,
    ...(fixedNow ? { now: () => fixedNow } : {}),
  });
  return { store, jobs, channels };
}

describe('SubscriptionService', () => {
  it('accepts a channel address as a job that resolves and persists it with collection enabled', async () => {
    const { store, jobs, channels } = setup({
      resolveChannel: async () => ({ id: 'UC123', title: '測試頻道', url: 'https://www.youtube.com/channel/UC123/videos' }),
    });

    const submission = await channels.add('https://www.youtube.com/@sample');
    expect(submission.job).toMatchObject({ kind: 'youtube.channel-add', state: 'queued' });
    expect(await jobs.whenSettled(submission.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created', subscriptionId: 'UC123' } });
    expect(store.channels).toEqual([expect.objectContaining({ id: 'UC123', title: '測試頻道', enabled: true, settings: { ...DEFAULT_POLICY, documentStatus: 'published' } })]);
    await jobs.close();
  });

  it('submits one job per enabled channel, or per requested channel', async () => {
    const { store, jobs, channels } = setup();
    store.channels.push(channel('one', true), channel('two', false), channel('three', true));

    const enabled = await channels.startRun({ trigger: 'manual' });
    expect(enabled.map(({ job }) => job.source.id)).toEqual(['one', 'three']);
    await Promise.all(enabled.map(({ job }) => jobs.whenSettled(job.id)));
    const requested = await channels.startRun({ trigger: 'manual', subscriptionIds: ['three', 'one', 'three'] });
    expect(requested.map(({ job }) => job.source.id)).toEqual(['three', 'one']);
    await expect(channels.startRun({ trigger: 'manual', subscriptionIds: ['missing'] })).rejects.toMatchObject({ code: 'subscription_not_found' });
    await expect(channels.startRun({ trigger: 'manual', subscriptionIds: ['two'] })).rejects.toMatchObject({ code: 'subscription_paused' });
    await Promise.all([...enabled, ...requested].map(({ job }) => jobs.whenSettled(job.id)));
    await jobs.close();
  });

  it('checks a single enabled channel through startRun, updates dispatch times and rejects missing or paused channels', async () => {
    const fixedNow = new Date('2026-09-18T00:00:00.000Z');
    const { store, jobs, channels } = setup({}, fixedNow);
    store.channels.push(channel('one', true), channel('two', false));

    const [submission] = await channels.startRun({ trigger: 'manual', subscriptionIds: ['one'] });
    expect(submission!.job).toMatchObject({ kind: 'youtube.channel', source: { id: 'one' } });
    expect(store.channels[0]).toMatchObject({
      lastDispatchedAt: fixedNow.toISOString(),
      nextCheckAt: new Date(fixedNow.getTime() + DEFAULT_POLICY.intervalMinutes * 60_000).toISOString(),
    });
    await expect(channels.startRun({ trigger: 'manual', subscriptionIds: ['missing'] })).rejects.toMatchObject({ code: 'subscription_not_found' });
    await expect(channels.startRun({ trigger: 'manual', subscriptionIds: ['two'] })).rejects.toMatchObject({ code: 'subscription_paused' });
    await jobs.whenSettled(submission!.job.id);
    await jobs.close();
  });

  it('changes enabled state and removes channels through its interface', async () => {
    const { store, channels } = setup();
    store.channels.push(channel('one', true));

    expect(await channels.setEnabled('one', false)).toMatchObject({
      subscription: { id: 'one', enabled: false },
      submission: null,
    });
    expect(await channels.remove('one')).toEqual({ documentsKept: 0, documentsDeleted: 0, documentsFailed: 0 });
    expect(await channels.list()).toEqual([]);
    await expect(channels.startRun({ trigger: 'manual' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await channels.startRun({ trigger: 'scheduled' })).toEqual([]);
  });
});

function channel(id: string, enabled: boolean): SubscriptionRecord {
  return {
    id,
    title: `頻道 ${id}`,
    url: `https://www.youtube.com/channel/${id}/videos`,
    enabled,
    addedAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
    settings: { ...DEFAULT_POLICY, documentStatus: 'published' },
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    checkFailures: null,
    autoPausedAt: null,
  };
}
