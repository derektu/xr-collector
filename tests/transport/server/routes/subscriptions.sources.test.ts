// Broken, the source list and detail show wrong counts, statuses or history, or subscription settings are lost.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionJobCoordinator } from '../../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../../src/domain/subscriptions/subscription-service.js';
import { SubscriptionServices } from '../../../../src/domain/subscriptions/subscription-services.js';
import { JsonSubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { JobManager } from '../../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../../support/job-manager.js';
import { vaultEventRecorder } from '../../../../src/domain/activity/vault-events.js';
import { itemPreviewer } from '../../../../src/domain/sources/item-preview.js';
import { memoryJobRecords } from '../../../../src/app/runtime/job-records.js';
import { activityOf, createTestHttpApp } from '../../../support/api-routes.js';
import { MemoryDocuments, SyntheticYouTube } from '../../../support/synthetic-youtube.js';
import { youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { eventually } from '../../../support/wait.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';

const MINUTE = 60_000;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-sources-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const source = new SyntheticYouTube();
  const documents = new MemoryDocuments(now);
  const documentService = new DocumentService(documents, undefined, { log: recordingLog() });
  const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube');
  const records = memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now });
  const store = records.jobs;
  const plugin = youtubePlugin(source);
  const plugins = [plugin];
  const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: root, vaultId: 'vault-id', store, plugins, documents: documentService, now,
    limits: { discovery: 1, capture: 4 },
    retry: { maxAttempts: 1 },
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
    isKnownDocument: (key) => documentService.isKnown({ sourceType: 'youtube', sourceId: key }),
    now,
  });
  coordinator.attach();
  const channels = new SubscriptionService('youtube', channelStore, coordinator, {
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    recordEvent,
    autoCollection: async () => true, resolveTarget: (url) => source.resolveChannel(url), documents: documentService, now,
  });
  const app = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents: documentService, jobs, previewItem: itemPreviewer(plugins), subscriptions: new SubscriptionServices(PRODUCT_SOURCES, [channels]), activity: activityOf(records, root) }, listener: { agentAuthorize: acceptsBearer('agent-token') } });
  const get = async (url: string) => {
    const response = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer agent-token' } });
    return { status: response.statusCode, body: response.json() };
  };
  const subscribe = async (name: string) => {
    const added = await jobs.whenSettled((await channels.add(`@${name}`)).job.id);
    return jobs.whenSettled(createdSubscription(added).followUpJobId);
  };
  const advance = (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); };
  return { root, clock, source, documents, jobs, coordinator, channels, app, get, subscribe, advance };
}

describe('source list (T-06, T-08)', () => {
  it('counts documents per subscription and gathers the rest into the single-item summary', async () => {
    const w = await world();
    const subscribed = w.source.addChannel('alpha');
    const other = w.source.addChannel('beta');
    const leaving = w.source.addChannel('gamma');
    w.source.publish(subscribed, 'a', w.clock.now, [1, 2]);
    const [betaVideo] = w.source.publish(other, 'b', w.clock.now, [1]);
    w.source.publish(leaving, 'g', w.clock.now, [1, 2, 3]);
    await w.subscribe('alpha');
    await w.subscribe('gamma');
    w.advance(10 * MINUTE);
    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://youtu.be/${betaVideo}`)).job.id);
    const [lateAlpha] = w.source.publish(subscribed, 'n', w.clock.now, [0]);
    w.advance(5 * MINUTE);
    await w.jobs.whenSettled((await w.jobs.submitItem('youtube', `https://youtu.be/${lateAlpha}`)).job.id);
    const unsubscribedAt = w.clock.now.toISOString();
    await w.channels.remove(leaving);
    const withoutPublisher: SavedDocument = {
      id: 'youtube:nopublisher', type: 'Transcript', title: '無頻道文件', sourceUrl: 'https://www.youtube.com/watch?v=nopublisher',
      sourceType: 'youtube', sourceId: 'nopublisher', publisher: { id: null, name: '未知頻道' },
      publishedAt: null, collectedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'published', contentExtent: 'full', details: null, bodyMarkdown: '字幕',
    };
    w.documents.documents.set('nopublisher', withoutPublisher);

    const { status, body } = await w.get('/api/subscriptions');

    expect(status).toBe(200);
    expect(body.subscriptions).toHaveLength(1);
    expect(body.subscriptions[0]).toMatchObject({
      type: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道', id: subscribed, title: '合成頻道 alpha',
      status: 'tracking', lastError: null, documentCount: 3, lastCollectedAt: unsubscribedAt,
    });
    expect(body.unsubscribed).toEqual({ documentCount: 5, lastCollectedAt: new Date(w.clock.now.getTime() - 5 * MINUTE).toISOString() });
    expect(body.types).toEqual([{ type: 'youtube', count: 1 }, { type: 'rss', count: 0 }]);
    await w.app.close();
  });

  it('marks a subscription whose latest channel job failed and clears it after the next success', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    w.source.publish(id, 'a', w.clock.now, [1]);
    await w.subscribe('alpha');

    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    const [failed] = await w.channels.startRun({ trigger: 'manual' });
    await w.jobs.whenSettled(failed!.job.id);
    const broken = (await w.get('/api/subscriptions')).body.subscriptions[0];

    w.source.discoveryFailure = null;
    const [retried] = await w.channels.startRun({ trigger: 'manual' });
    await w.jobs.whenSettled(retried!.job.id);
    const recovered = (await w.get('/api/subscriptions')).body.subscriptions[0];

    expect(broken).toMatchObject({ status: 'error', lastError: { code: 'network_error', message: '無法連線到 YouTube。' } });
    expect(recovered).toMatchObject({ status: 'tracking', lastError: null });
    await w.app.close();
  });

  it('keeps the error through a later interrupted job, which says nothing about the source', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    await w.subscribe('alpha');
    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    const failed = await w.jobs.whenSettled((await w.channels.startRun({ trigger: 'manual' }))[0]!.job.id);
    const history = w.coordinator.checkJobs.bind(w.coordinator);
    vi.spyOn(w.coordinator, 'checkJobs').mockImplementation(() => {
      const jobs = history();
      const interrupted = { ...failed, id: 'interrupted-run', state: 'interrupted' as const, error: { code: 'interrupted', message: '服務停止時工作尚未完成。' } };
      jobs.set(id, [interrupted, ...(jobs.get(id) ?? [])]);
      return jobs;
    });

    expect((await w.get('/api/subscriptions')).body.subscriptions[0]).toMatchObject({ status: 'error', lastError: { code: 'network_error' } });
    await w.app.close();
  });

  it('shows a paused subscription as paused even when its latest job failed', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    await w.subscribe('alpha');
    w.source.discoveryFailure = new CollectorError('network_error', '無法連線到 YouTube。');
    await w.jobs.whenSettled((await w.channels.startRun({ trigger: 'manual' }))[0]!.job.id);
    await w.channels.setEnabled(id, false);

    expect((await w.get('/api/subscriptions')).body.subscriptions[0]).toMatchObject({ status: 'paused', lastError: null });
    await w.app.close();
  });

  it('reports an empty single-item summary when every document belongs to a subscription', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    w.source.publish(id, 'a', w.clock.now, [1]);
    await w.subscribe('alpha');

    expect((await w.get('/api/subscriptions')).body.unsubscribed).toEqual({ documentCount: 0, lastCollectedAt: null });
    await w.app.close();
  });
});

describe('source detail (T-07, T-08)', () => {
  it('returns this channel’s documents and check summaries as one record, newest first (N69-T7)', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    const other = w.source.addChannel('beta');
    w.source.publish(id, 'a', w.clock.now, [1, 2, 3, 4, 5, 6]);
    w.source.publish(other, 'b', w.clock.now, [1]);
    await w.subscribe('alpha');
    await w.subscribe('beta');
    w.advance(5 * MINUTE);
    const [fresh] = w.source.publish(id, 'n', w.clock.now, [0]);
    await w.jobs.whenSettled((await w.channels.startRun({ trigger: 'manual', subscriptionIds: [id] }))[0]!.job.id);

    const { status, body } = await w.get(`/api/subscriptions/youtube/${encodeURIComponent(id)}`);

    expect(status).toBe(200);
    expect(body.subscription).toMatchObject({ id, type: 'youtube', kindLabel: 'YouTube 頻道', documentCount: 7, status: 'tracking' });
    const collection = body.collection as Array<{ kind: string; trigger?: string; created?: number; key?: string; at: string }>;
    expect(collection).toHaveLength(9);
    expect(collection.filter((entry) => entry.kind === 'check').map((entry) => [entry.trigger, entry.created])).toEqual([['manual', 1], ['subscribe', 6]]);
    expect(collection[0]).toMatchObject({ kind: 'check', trigger: 'manual' });
    expect(collection[1]).toMatchObject({ kind: 'collected', key: fresh, at: w.clock.now.toISOString() });
    expect([...collection].sort((left, right) => right.at.localeCompare(left.at)).map((entry) => entry.at)).toEqual(collection.map((entry) => entry.at));
    await w.app.close();
  });

  it('keeps outOfRange and failures out of public subscription responses while surfacing item failures in detail collection', async () => {
    const w = await world();
    const id = w.source.addChannel('alpha');
    const [ok, failed, skipped, old] = w.source.publish(id, 'f', w.clock.now, [1, 2, 3, 45]);
    const channel = w.source.channels.get(id)!;
    const oldVideo = channel.videos.find((video) => video.id === old)!;
    oldVideo.listedAt = new Date(w.clock.now.getTime() - 5 * 24 * 60 * MINUTE).toISOString();
    w.source.failures.set(failed!, new CollectorError('no_subtitles', '這支影片沒有可用的字幕。'));
    w.source.failures.set(skipped!, new CollectorError('video_unavailable', '影片不存在。'));

    await w.subscribe('alpha');

    const stored = (await w.channels.list()).find((record) => record.id === id)!;
    expect(stored.outOfRange).toEqual([expect.objectContaining({ key: old })]);
    expect(stored.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: failed, skipped: false, url: null }),
      expect.objectContaining({ key: skipped, skipped: true, url: null }),
    ]));

    const listed = (await w.get('/api/subscriptions')).body.subscriptions[0] as Record<string, unknown>;
    expect(listed).not.toHaveProperty('outOfRange');
    expect(listed).not.toHaveProperty('failures');

    const detail = (await w.get(`/api/subscriptions/youtube/${encodeURIComponent(id)}`)).body;
    expect(detail.subscription).not.toHaveProperty('outOfRange');
    expect(detail.subscription).not.toHaveProperty('failures');
    expect(detail.collection).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'collected', key: ok }),
      expect.objectContaining({ kind: 'failed', key: failed, errorCode: 'no_subtitles' }),
      expect.objectContaining({ kind: 'skipped', key: skipped, errorCode: 'video_unavailable', skippedBy: 'failure' }),
    ]));

    const patched = await w.app.inject({
      method: 'PATCH',
      url: `/api/subscriptions/youtube/${encodeURIComponent(id)}`,
      headers: { authorization: 'Bearer agent-token' },
      payload: { settings: { backfillMaxItems: 15 } },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().subscription).not.toHaveProperty('outOfRange');
    expect(patched.json().subscription).not.toHaveProperty('failures');

    const paused = await w.app.inject({
      method: 'PATCH',
      url: `/api/subscriptions/youtube/${encodeURIComponent(id)}`,
      headers: { authorization: 'Bearer agent-token' },
      payload: { enabled: false },
    });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().subscription).not.toHaveProperty('outOfRange');
    expect(paused.json().subscription).not.toHaveProperty('failures');
    await w.app.close();
  });

  it('answers 404 for an unknown source or source type', async () => {
    const w = await world();
    expect((await w.get('/api/subscriptions/youtube/UCmissing')).status).toBe(404);
    expect((await w.get('/api/subscriptions/rss/anything')).status).toBe(404);
    await w.app.close();
  });

  it('requires the Agent token like every business route', async () => {
    const w = await world();
    for (const request of [
      { method: 'GET' as const, url: '/api/subscriptions' },
      { method: 'GET' as const, url: '/api/source-types' },
      { method: 'POST' as const, url: '/api/url-recognitions', payload: { url: '@alpha' } },
    ]) {
      expect((await w.app.inject(request)).statusCode).toBe(401);
    }
    w.source.addChannel('alpha');
    const recognized = await w.app.inject({
      method: 'POST', url: '/api/url-recognitions', payload: { url: '@alpha' }, headers: { authorization: 'Bearer agent-token' },
    });
    expect(recognized.json().recognition).toMatchObject({ status: 'ready', kind: 'channel', actions: [{ id: 'subscribe' }] });
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    await w.app.close();
  });
});

describe('per-subscription settings over HTTP (A5)', () => {
  it('subscribes with chosen or default settings, keeps concurrent changes, checks a resume with its new range, and applies them', async () => {
    const w = await world();
    const auth = { authorization: 'Bearer agent-token' };
    const send = async (method: 'POST' | 'PATCH', url: string, payload?: unknown) => {
      const response = await w.app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });
      return { status: response.statusCode, body: response.json() };
    };
    const alpha = w.source.addChannel('alpha');
    const beta = w.source.addChannel('beta');
    const gamma = w.source.addChannel('gamma');
    for (const id of [alpha, beta, gamma]) w.source.publish(id, id.slice(-1), w.clock.now, Array.from({ length: 8 }, (_, index) => 1 + 3 * index));

    const added = await send('POST', '/api/subscriptions', { url: '@alpha', settings: { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' } });
    expect(added.status).toBe(202);
    const first = await w.jobs.whenSettled(createdSubscription(await w.jobs.whenSettled(added.body.job.id)).followUpJobId);
    expect(first.progress).toMatchObject({ total: 5 });
    await send('POST', '/api/subscriptions', { url: '@beta' });
    await send('POST', '/api/subscriptions', { url: '@gamma', settings: { backfillMaxItems: 20 } });
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));

    for (const settings of [{ intervalMinutes: 45 }, { backfillDays: 1.5 }, { backfillMaxItems: 101 }, { backfillDays: 0 }, { backfillWindow: '1m' }, { cadence: 30 }, { documentStatus: 'final' }, 'often']) {
      const rejected = await send('POST', '/api/subscriptions', { url: '@beta', settings });
      expect(rejected.status).toBe(400);
      expect(rejected.body.error.code).toBe('invalid_request');
      expect((await send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings })).status).toBe(400);
    }
    expect((await send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings: {} })).status).toBe(400);
    expect((await send('PATCH', `/api/subscriptions/youtube/${beta}`, { color: 'red' })).status).toBe(400);
    expect((await send('PATCH', `/api/subscriptions/youtube/${beta}`, {})).status).toBe(400);

    const changed = await send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings: { backfillDays: 45 } });
    expect(changed).toMatchObject({ status: 200, body: { subscription: { id: beta, settings: { intervalMinutes: 30, backfillDays: 45, backfillMaxItems: 10, documentStatus: 'published' } }, submission: null } });
    expect((await send('PATCH', `/api/subscriptions/youtube/${gamma}`, { enabled: false })).status).toBe(200);

    const jobsBefore = w.jobs.list({ limit: 100 }).jobs.length;
    expect(await send('POST', `/api/subscriptions/youtube/${alpha}/apply-settings`)).toEqual({ status: 200, body: { updated: 2, paused: 1 } });
    expect(w.jobs.list({ limit: 100 }).jobs).toHaveLength(jobsBefore);
    expect((await send('POST', '/api/subscriptions/youtube/UCmissing/apply-settings')).status).toBe(404);

    const settings = { intervalMinutes: 60, backfillDays: 14, backfillMaxItems: 5, documentStatus: 'draft' };
    const listed = (await w.get('/api/subscriptions?type=youtube')).body.subscriptions;
    expect(listed.map((channel: { id: string; enabled: boolean; settings: unknown }) => [channel.id, channel.enabled, channel.settings])).toEqual([
      [alpha, true, settings], [beta, true, settings], [gamma, false, settings],
    ]);
    const detail = (await w.get(`/api/subscriptions/youtube/${beta}`)).body.subscription;
    expect(detail).toMatchObject({ settings, nextCheckAt: expect.any(String), lastCheckedAt: expect.any(String) });

    const concurrent = await Promise.all([
      send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings: { intervalMinutes: 180 } }),
      send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings: { backfillDays: 60 } }),
      send('PATCH', `/api/subscriptions/youtube/${beta}`, { settings: { backfillMaxItems: 50 } }),
    ]);
    expect(concurrent.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect((await w.get(`/api/subscriptions/youtube/${beta}`)).body.subscription.settings).toEqual({ intervalMinutes: 180, backfillDays: 60, backfillMaxItems: 50, documentStatus: 'draft' });

    const delta = w.source.addChannel('delta');
    w.source.publish(delta, 'd', w.clock.now, [1]);
    const defaults = await send('POST', '/api/subscriptions', { url: '@delta', settings: {} });
    expect(defaults.status).toBe(202);
    await w.jobs.whenSettled(createdSubscription(await w.jobs.whenSettled(defaults.body.job.id)).followUpJobId);
    expect((await w.get(`/api/subscriptions/youtube/${delta}`)).body.subscription.settings).toEqual({ intervalMinutes: 30, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' });

    const resumed = await send('PATCH', `/api/subscriptions/youtube/${gamma}`, { enabled: true, settings: { backfillMaxItems: 20 } });
    expect(resumed.body).toMatchObject({ subscription: { enabled: true, settings: { backfillMaxItems: 20 } }, submission: { job: { scope: { trigger: 'resume' } } } });
    await eventually(() => expect(w.jobs.isBusy()).toBe(false));
    await w.app.close();
  });
});
