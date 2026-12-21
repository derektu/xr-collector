// Broken, a pending subscription disappears from the list, a removed channel vanishes from the document
// filter, or a removal hides the documents it could not delete.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionJobCoordinator } from '../../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../../src/domain/subscriptions/subscription-service.js';
import { SubscriptionServices } from '../../../../src/domain/subscriptions/subscription-services.js';
import { JsonSubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { JobManager } from '../../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../../support/job-manager.js';
import { vaultEventRecorder } from '../../../../src/domain/activity/vault-events.js';
import { memoryJobRecords } from '../../../../src/app/runtime/job-records.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { SyntheticYouTube } from '../../../support/synthetic-youtube.js';
import { youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { eventually } from '../../../support/wait.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))); });

async function world(options: { failDeleting?: (id: string) => boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscription-http-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const source = new SyntheticYouTube();
  const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now });
  const store = records.jobs;
  const search = { index: async () => undefined, remove: async () => undefined };
  const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
  const documents: DocumentService = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now }), search, { log: recordingLog(), recordEvent });
  const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now });
  const plugin = youtubePlugin(source);
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: root, vaultId: 'vault-id', store, plugins: [plugin], documents, now,
    limits: { discovery: 1, capture: 4 }, retry: { maxAttempts: 1 },
  });
  const coordinator = new SubscriptionJobCoordinator({
    type: 'youtube',
    sources: PRODUCT_SOURCES,
    store: channelStore,
    jobs,
    log: recordingLog(),
    recordEvent,
    resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
    listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
    isKnownDocument: (key) => documents.isKnown({ sourceType: 'youtube', sourceId: key }),
    now,
  });
  coordinator.attach();
  const channels = new SubscriptionService('youtube', channelStore, coordinator, {
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    recordEvent,
    autoCollection: async () => true, resolveTarget: (url) => source.resolveChannel(url), documents, now,
    deleteDocument: async (id) => {
      if (options.failDeleting?.(id)) throw new Error('disk error');
      return documents.delete(id);
    },
  });
  const agent = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, jobs, subscriptions: new SubscriptionServices(PRODUCT_SOURCES, [channels]) }, listener: { agentAuthorize: acceptsBearer('agent-token') } });
  const send = async (method: 'GET' | 'DELETE', url: string) => {
    const response = await agent.inject({ method, url, headers: { authorization: 'Bearer agent-token' } });
    return { status: response.statusCode, body: response.json() };
  };
  const subscribe = async (name: string) => {
    const added = await jobs.whenSettled((await channels.add(`@${name}`)).job.id);
    return jobs.whenSettled(createdSubscription(added).followUpJobId);
  };
  const events = async () => (await records.views.query({ limit: 200 }, { vaultPath: root })).events;
  const close = async () => { await eventually(() => expect(jobs.isBusy()).toBe(false)); await agent.close(); };
  return { root, clock, source, documents, jobs, channels, agent, send, subscribe, events, close };
}

describe('subscription requests in the list (N75-T6)', () => {
  it('lists a subscription request at once and replaces it with the subscription', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha', '【合成】頻道 A');
    w.source.publish(alpha, 'a', w.clock.now, [1]);
    let release!: () => void;
    const resolving = new Promise<void>((resolve) => { release = resolve; });
    const resolve = w.source.resolveChannel.bind(w.source);
    vi.spyOn(w.source, 'resolveChannel').mockImplementation(async (url) => { await resolving; return resolve(url); });

    const accepted = await w.channels.add('@alpha');
    const pending = (await w.send('GET', '/api/subscriptions')).body;
    expect(pending.subscriptions).toEqual([]);
    expect(pending.pending).toEqual([{ type: 'youtube', jobId: accepted.job.id, url: accepted.job.source.url, title: null, checkStatus: expect.objectContaining({ state: expect.stringMatching(/^(queued|adding)$/u) }) }]);

    release();
    const added = await w.jobs.whenSettled(accepted.job.id);
    await w.jobs.whenSettled(createdSubscription(added).followUpJobId);
    const listed = (await w.send('GET', '/api/subscriptions')).body;
    expect(listed.pending).toEqual([]);
    expect(listed.subscriptions.map((entry: { id: string }) => entry.id)).toEqual([alpha]);
    await w.close();
  });

  it('drops a subscription request whose channel cannot be resolved; the job keeps the reason', async () => {
    const w = await world();
    const accepted = await w.channels.add('@missing');
    const failed = await w.jobs.whenSettled(accepted.job.id);

    expect(failed).toMatchObject({ state: 'failed', error: { code: 'invalid_subscription' } });
    expect((await w.send('GET', '/api/subscriptions')).body).toMatchObject({ subscriptions: [], pending: [] });
    expect((await w.events()).some((event) => event.jobId === accepted.job.id && event.severity === 'error')).toBe(true);
    await w.close();
  });
});

describe('removed subscriptions in the document channel filter (N75-T7)', () => {
  it('marks a removed subscription, not a channel only added item by item or one still subscribed', async () => {
    const w = await world();
    const kept = w.source.addChannel('kept', '【合成】訂閱中');
    const leaving = w.source.addChannel('leaving', '【合成】要移除');
    const single = w.source.addChannel('single', '【合成】單支');
    w.source.publish(kept, 'k', w.clock.now, [1]);
    w.source.publish(leaving, 'l', w.clock.now, [1, 2]);
    const [video] = w.source.publish(single, 's', w.clock.now, [1]);
    await w.subscribe('kept');
    await w.subscribe('leaving');
    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://youtu.be/${video}`)).job.id);
    await w.channels.remove(leaving);

    const publishers = (await w.send('GET', '/api/documents/sources')).body.sources.groups[0].publishers;
    expect(publishers).toEqual(expect.arrayContaining([
      { id: kept, name: '【合成】訂閱中', count: 1, subscribed: true, removed: false },
      { id: leaving, name: '【合成】要移除', count: 2, subscribed: false, removed: true },
      { id: single, name: '【合成】單支', count: 1, subscribed: false, removed: false },
    ]));
    await w.close();
  });
});

describe('removing a subscription with its documents (N75-T8)', () => {
  it('completes the removal and reports the documents it could not delete', async () => {
    const w = await world({ failDeleting: (id) => id.endsWith('2') });
    const leaving = w.source.addChannel('leaving', '【合成】要移除');
    const videos = w.source.publish(leaving, 'l', w.clock.now, [1, 2, 3]);
    await w.subscribe('leaving');
    const failing = videos.filter((id) => id.endsWith('2'));
    expect(failing).toHaveLength(1);

    const removed = await w.send('DELETE', `/api/subscriptions/youtube/${leaving}?documents=delete`);
    expect(removed).toEqual({ status: 200, body: { removed: true, documentsKept: 1, documentsDeleted: 2, documentsFailed: 1 } });
    expect((await everyDocument(w.documents)).map((document) => document.sourceId)).toEqual(failing);
    const event = (await w.events()).find((entry) => entry.eventType === 'subscription.removed');
    expect(event).toMatchObject({ severity: 'warning', message: '已移除「【合成】要移除」，刪除 2 份文件，1 份無法刪除。' });
    expect((await w.send('GET', '/api/subscriptions?type=youtube')).body.subscriptions).toEqual([]);
    await w.close();
  });
});

describe('subscription status and removal over HTTP (N75-T9, N75-T10)', () => {
  it('reports the check status on every subscription route and checks the documents choice', async () => {
    const w = await world();
    const alpha = w.source.addChannel('alpha', '【合成】頻道 A');
    await w.subscribe('alpha');
    const nextCheckAt = (await w.channels.list())[0]!.nextCheckAt;
    const expected = { state: 'scheduled', nextCheckAt };

    expect((await w.send('GET', '/api/subscriptions?type=youtube')).body.subscriptions[0].checkStatus).toEqual(expected);
    expect((await w.send('GET', '/api/subscriptions')).body.subscriptions[0].checkStatus).toEqual(expected);
    expect((await w.send('GET', `/api/subscriptions/youtube/${alpha}`)).body.subscription.checkStatus).toEqual(expected);

    for (const query of ['documents=remove', 'documents=', 'documents=keep&documents=delete']) {
      const rejected = await w.send('DELETE', `/api/subscriptions/youtube/${alpha}?${query}`);
      expect([rejected.status, rejected.body.error.code]).toEqual([400, 'invalid_request']);
    }
    expect((await w.channels.list()).map((channel) => channel.id)).toEqual([alpha]);
    expect((await w.send('DELETE', `/api/subscriptions/youtube/${alpha}?documents=keep`)).body).toEqual({ removed: true, documentsKept: 0, documentsDeleted: 0, documentsFailed: 0 });
    expect((await w.send('DELETE', `/api/subscriptions/youtube/${alpha}?documents=delete`)).status).toBe(404);
    await w.close();
  });
});
