// Broken, a source type's subscription routes fail for Agents, or answer fields the Agent Skill does not name.
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import type { JobManager } from '../../../../src/domain/jobs/job-manager.js';
import { createJobManager } from '../../../support/job-manager.js';
import { vaultEventRecorder } from '../../../../src/domain/activity/vault-events.js';
import { itemPreviewer } from '../../../../src/domain/sources/item-preview.js';
import { memoryJobRecords } from '../../../../src/app/runtime/job-records.js';
import { PacingGate } from '../../../../src/domain/pacing/pacing-gate.js';
import { YOUTUBE_PACING, youtubePlugin } from '../../../../src/domain/sources/youtube/server.js';
import { DEFAULT_POLICY } from '../../../../src/domain/sources/youtube/settings.js';
import { activityOf, createTestHttpApp } from '../../../support/api-routes.js';
import type { ConnectivityAccess } from '../../../../src/transport/server/routes/network.js';
import { CollectionScheduler, type ScheduleStore, type StoredSchedule } from '../../../../src/domain/subscriptions/scheduling/scheduler.js';
import { SubscriptionJobCoordinator } from '../../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../../src/domain/subscriptions/subscription-service.js';
import { SubscriptionServices } from '../../../../src/domain/subscriptions/subscription-services.js';
import { JsonSubscriptionStore } from '../../../../src/domain/subscriptions/storage/subscription-store.js';
import { createFakePlugin, FAKE, FAKE_DEFAULTS, FakeSource } from '../../../support/fake-source-plugin.js';
import { productSourcesWith } from '../../../support/product-sources.js';
import { SyntheticYouTube } from '../../../support/synthetic-youtube.js';
import { eventually } from '../../../support/wait.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { stoppedTimers } from '../../../support/timers.js';
import { recordingLog } from '../../../support/log.js';

const SOURCES = productSourcesWith(FAKE);

const TOKEN = 'routes-token';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
});

class MemoryScheduleStore implements ScheduleStore {
  private value: StoredSchedule = { enabled: true };
  async load(): Promise<StoredSchedule> { return { ...this.value }; }
  async save(value: StoredSchedule): Promise<void> { this.value = { ...value }; }
}

interface TypeCase {
  type: 'youtube' | 'fake';
  kindLabel: string;
  itemKind: string;
  addKind: string;
  defaults: Record<string, string | number>;
  patch: Record<string, string | number>;
  badPatch: Record<string, unknown>;
  addTarget(name: string): { id: string; url: string; itemUrl: string; itemKey: string };
  publishNewestItem(targetId: string, name: string): { key: string; url: string };
  failCapturesUntilRestored(key: string): () => void;
}

async function world(connectivity?: ConnectivityAccess) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-subscription-routes-'));
  roots.push(root);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const youtube = new SyntheticYouTube();
  const fake = new FakeSource('fake');
  const gates = [
    await PacingGate.open(YOUTUBE_PACING, { log: recordingLog(), now, timers: stoppedTimers, statePath: null }),
    await PacingGate.open(FAKE.urlCollection.pacing!, { log: recordingLog(), now, timers: stoppedTimers, statePath: null }),
  ];
  const plugins = [youtubePlugin(youtube), createFakePlugin(FAKE, fake, gates[1])];
  const documents = new DocumentService(memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now }), undefined, { log: recordingLog() });
  const stores = { youtube: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'youtube', { now }), fake: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now }) };
  const records = memoryJobRecords(SOURCES, { log: recordingLog(), now });
  const store = records.jobs;
  const jobs: JobManager = createJobManager({
    log: recordingLog(),
    sources: SOURCES,
    vaultPath: root, vaultId: 'vault-id', store, plugins, documents, now,
    pacing: gates, limits: { discovery: 1, capture: 2 }, retry: { maxAttempts: 1 },
  });
  let scheduler!: CollectionScheduler;
  const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
  const service = (type: 'youtube' | 'fake') => {
    const plugin = plugins.find((candidate) => candidate.id === type)!;
    const coordinator = new SubscriptionJobCoordinator({
      type,
      sources: SOURCES,
      store: stores[type],
      jobs,
      log: recordingLog(),
      recordEvent,
      resolveTarget: (url, context) => plugin.urlCollection.subscription.resolveTarget(url, context),
      listSubscriptionItems: (target, context) => plugin.urlCollection.subscription.listSubscriptionItems(target, context),
      isKnownDocument: (key) => documents.isKnown({ sourceType: type, sourceId: key }),
      now,
    });
    coordinator.attach();
    return new SubscriptionService(type, stores[type], coordinator, {
      log: recordingLog(),
      sources: SOURCES,
      recordEvent,
      autoCollection: () => scheduler.isEnabled(),
      resolveTarget: (url, signal) => plugin.urlCollection.subscription.resolveTarget(url, { priority: 'interactive', signal }),
      documents,
      deleteDocument: (id) => documents.delete(id),
      now,
    });
  };
  const subscriptions = new SubscriptionServices(SOURCES, [service('youtube'), service('fake')]);
  scheduler = new CollectionScheduler(subscriptions.all(), new MemoryScheduleStore(), { log: recordingLog(), now, pollIntervalMs: 24 * 60 * 60_000 });
  const options = {
    sources: SOURCES,
    vault: { documents, jobs, previewItem: itemPreviewer(plugins), subscriptions, schedule: scheduler, pacing: gates, activity: activityOf(records, root) },
    ...(connectivity ? { device: { connectivity } } : {}),
  };
  const ui = await createTestHttpApp(options);
  const agent = await createTestHttpApp({ ...options, listener: { agentAuthorize: acceptsBearer(TOKEN) } });
  const send = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, app: FastifyInstance = agent) => {
    const response = await app.inject({
      method, url, headers: app === agent ? { authorization: `Bearer ${TOKEN}` } : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: response.statusCode, body: response.json() };
  };
  const settled = async (id: string) => {
    await eventually(async () => expect((await send('GET', `/api/jobs/${id}`)).body.job.state).toMatch(/^(completed|failed)$/u));
    return (await send('GET', `/api/jobs/${id}`)).body.job;
  };
  const subscribe = async (url: string) => {
    const added = await settled((await send('POST', '/api/subscriptions', { url })).body.job.id);
    await settled(added.result.followUpJobId);
    return added;
  };
  const cases: TypeCase[] = [
    {
      type: 'youtube', kindLabel: 'YouTube 頻道', itemKind: 'youtube.video', addKind: 'youtube.channel-add',
      defaults: { ...DEFAULT_POLICY, documentStatus: 'published' }, patch: { backfillDays: 45 }, badPatch: { backfillDays: 61 },
      addTarget(name) {
        const id = youtube.addChannel(name);
        const [video] = youtube.publish(id, name.slice(0, 1), clock.now, [1]);
        return { id, url: `https://www.youtube.com/@${name}`, itemUrl: `https://www.youtube.com/watch?v=${video}`, itemKey: video! };
      },
      publishNewestItem(targetId, name) {
        const [video] = youtube.publish(targetId, name.slice(0, 1), clock.now, [0], 50);
        return { key: video!, url: `https://www.youtube.com/watch?v=${video}` };
      },
      failCapturesUntilRestored(key) {
        youtube.failures.set(key, new CollectorError('network_error', '無法連線。'));
        return () => youtube.failures.delete(key);
      },
    },
    {
      type: 'fake', kindLabel: 'fake 動態', itemKind: 'fake.item', addKind: 'fake.feed-add',
      defaults: { ...FAKE_DEFAULTS, documentStatus: 'published' }, patch: { maxItems: 3 }, badPatch: { maxItems: 0 },
      addTarget(name) {
        const [key] = fake.addFeed(name, clock.now, [1]);
        return { id: name, url: `https://fake.example/feed/${name}`, itemUrl: `https://fake.example/item/${key}`, itemKey: key! };
      },
      publishNewestItem(targetId, name) {
        const key = `${targetId}-${name}`;
        fake.feed(targetId).items.unshift({ key, title: `${targetId} ${name}`, publishedAt: clock.now.toISOString() });
        return { key, url: `https://fake.example/item/${key}` };
      },
      failCapturesUntilRestored(key) {
        fake.fail(key, new CollectorError('network_error', '無法連線。'));
        return () => undefined;
      },
    },
  ];
  const close = async () => {
    await eventually(() => expect(jobs.isBusy()).toBe(false));
    await ui.close();
    await agent.close();
    await jobs.close();
  };
  return { root, clock, ui, agent, scheduler, send, settled, subscribe, cases, close, fake, youtube };
}

const caseOf = (type: 'youtube' | 'fake') => (w: Awaited<ReturnType<typeof world>>) => w.cases.find((entry) => entry.type === type)!;

describe.each(['youtube', 'fake'] as const)('subscription and collection routes for %s (B-T1)', (type) => {
  it('accepts an address by its type at /api/submissions and /api/items', async () => {
    const w = await world();
    const c = caseOf(type)(w);
    const target = c.addTarget('alpha');

    const item = await w.send('POST', '/api/submissions', { url: target.itemUrl });
    expect(item).toMatchObject({ status: 202, body: { deduplicated: false, job: { kind: c.itemKind, source: { type } } } });
    expect(item.body.job).not.toHaveProperty('checkpoint');
    expect(await w.settled(item.body.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });

    const added = await w.send('POST', '/api/submissions', { url: target.url });
    expect(added).toMatchObject({ status: 202, body: { job: { kind: c.addKind, source: { type } } } });
    const settled = await w.settled(added.body.job.id);
    expect(settled.result).toMatchObject({ outcome: 'created', subscriptionId: target.id, followUpJobId: expect.any(String) });
    expect(settled.result).not.toHaveProperty('channelId');
    expect((await w.send('GET', '/api/jobs?state=all&limit=10')).body.jobs.find((job: { id: string }) => job.id === settled.id).result)
      .toEqual(settled.result);

    const single = await w.send('POST', '/api/items', { url: target.itemUrl });
    expect(single).toMatchObject({ status: 202, body: { job: { kind: c.itemKind } } });
    expect((await w.send('POST', '/api/items', { url: target.url })).status).toBe(400);

    for (const route of ['/api/submissions', '/api/items']) {
      expect(await w.send('POST', route, {})).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
      expect(await w.send('POST', route, { url: 'ftp://elsewhere.example/page' })).toMatchObject({ status: 400, body: { error: { code: 'unsupported_url' } } });
      expect(await w.send('POST', route, { url: 'not an address' })).toMatchObject({ status: 400, body: { error: { code: 'invalid_url' } } });
    }
    await w.close();
  });

  it('previews, subscribes, lists and reads a subscription by type and ID', async () => {
    const w = await world();
    const c = caseOf(type)(w);
    const target = c.addTarget('beta');

    const preview = await w.send('POST', '/api/subscription-previews', { url: target.url });
    expect(preview).toEqual({
      status: 200,
      body: { preview: { type, target: { id: target.id, title: expect.any(String), url: expect.any(String) }, subscription: null, settings: c.defaults, autoCollection: true } },
    });
    expect(await w.send('POST', '/api/subscription-previews', { url: target.itemUrl })).toMatchObject({ status: 400, body: { error: { code: 'invalid_subscription' } } });
    expect(await w.send('POST', '/api/subscription-previews', {})).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });

    expect(await w.send('POST', '/api/subscriptions', { url: target.url, settings: c.badPatch })).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(await w.send('POST', '/api/subscriptions', { url: target.itemUrl })).toMatchObject({ status: 400, body: { error: { code: 'invalid_subscription' } } });
    const accepted = await w.send('POST', '/api/subscriptions', { url: preview.body.preview.target.url, settings: c.patch });
    expect(accepted).toMatchObject({ status: 202, body: { job: { kind: c.addKind } } });
    const added = await w.settled(accepted.body.job.id);
    await w.settled(added.result.followUpJobId);
    expect((await w.send('POST', '/api/subscription-previews', { url: target.url })).body.preview)
      .toMatchObject({ type, subscription: { enabled: true, settings: { ...c.defaults, ...c.patch } } });

    const all = (await w.send('GET', '/api/subscriptions')).body;
    expect(Object.keys(all).sort()).toEqual(['pending', 'subscriptions', 'types', 'unsubscribed']);
    expect(all.subscriptions).toEqual([expect.objectContaining({ id: target.id, type, kindLabel: c.kindLabel, settings: { ...c.defaults, ...c.patch } })]);
    const ofType = (await w.send('GET', `/api/subscriptions?type=${type}`)).body;
    expect(ofType.subscriptions).toEqual(all.subscriptions);
    expect(ofType.types).toEqual([{ type, count: 1 }]);
    const other = type === 'youtube' ? 'fake' : 'youtube';
    expect((await w.send('GET', `/api/subscriptions?type=${other}`)).body).toMatchObject({ subscriptions: [], types: [{ type: other, count: 0 }] });
    expect(await w.send('GET', '/api/subscriptions?type=rss')).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(await w.send('GET', '/api/subscriptions?channel=x')).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });

    const detail = await w.send('GET', `/api/subscriptions/${type}/${encodeURIComponent(target.id)}`);
    expect(detail.status).toBe(200);
    expect(Object.keys(detail.body).sort()).toEqual(['collection', 'subscription']);
    expect(detail.body.subscription).toMatchObject({ id: target.id, type, documentCount: 1 });
    expect(detail.body.collection.map((entry: { kind: string }) => entry.kind)).toEqual(['check', 'collected']);
    expect(detail.body.collection[0]).toMatchObject({ trigger: 'subscribe', created: 1, failed: 0, error: null });
    expect(await w.send('GET', `/api/subscriptions/${type}/missing`)).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    expect(await w.send('GET', `/api/subscriptions/rss/${encodeURIComponent(target.id)}`)).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    await w.close();
  });

  it('changes, pauses, resumes, applies, checks and removes a subscription', async () => {
    const w = await world();
    const c = caseOf(type)(w);
    const first = c.addTarget('gamma');
    const second = c.addTarget('delta');
    await w.subscribe(first.url);
    await w.subscribe(second.url);
    const route = (id: string) => `/api/subscriptions/${type}/${encodeURIComponent(id)}`;

    expect(await w.send('PATCH', route(first.id), { settings: c.patch })).toMatchObject({
      status: 200, body: { subscription: { id: first.id, settings: { ...c.defaults, ...c.patch } }, submission: null },
    });
    expect(await w.send('PATCH', route(first.id), { settings: c.badPatch })).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(await w.send('PATCH', route(first.id), { color: 'red' })).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(await w.send('PATCH', route('missing'), { enabled: false })).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    expect(await w.send('PATCH', `/api/subscriptions/rss/${first.id}`, { enabled: false })).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });

    expect(await w.send('POST', `${route(first.id)}/apply-settings`)).toEqual({ status: 200, body: { updated: 1, paused: 0 } });
    expect(await w.send('POST', `${route('missing')}/apply-settings`)).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });

    expect(await w.send('PATCH', route(second.id), { enabled: false })).toMatchObject({ status: 200, body: { subscription: { enabled: false, settings: { ...c.defaults, ...c.patch } }, submission: null } });
    const paused = await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type, id: first.id }, { type, id: second.id }] });
    expect(paused).toMatchObject({ status: 409, body: { error: { code: 'subscription_paused' } } });
    expect(await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type, id: 'missing' }] })).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    expect(await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type: 'rss', id: first.id }] })).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    for (const body of [{ subscriptions: [] }, { subscriptions: [first.id] }, { subscriptions: [{ type, id: first.id, extra: 1 }] }, { ids: [first.id] }]) {
      expect(await w.send('POST', '/api/subscription-checks', body)).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    }

    const checked = await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type, id: first.id }] });
    expect(checked).toMatchObject({ status: 202, body: { submissions: [{ job: { source: { type, id: first.id }, scope: { trigger: 'manual' } } }] } });
    expect(checked.body.submissions[0].job).not.toHaveProperty('checkpoint');
    await w.settled(checked.body.submissions[0].job.id);

    const resumed = await w.send('PATCH', route(second.id), { enabled: true });
    expect(resumed).toMatchObject({ status: 200, body: { subscription: { enabled: true }, submission: { job: { scope: { trigger: 'resume' } } } } });
    await w.settled(resumed.body.submission.job.id);

    const everything = await w.send('POST', '/api/subscription-checks');
    expect(everything.status).toBe(202);
    expect(everything.body.submissions.map((submission: { job: { source: { id: string } } }) => submission.job.source.id).sort()).toEqual([first.id, second.id].sort());
    await Promise.all(everything.body.submissions.map((submission: { job: { id: string } }) => w.settled(submission.job.id)));

    expect(await w.send('DELETE', `${route(first.id)}?documents=all`)).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(await w.send('DELETE', route(first.id))).toEqual({ status: 200, body: { removed: true, documentsKept: 1, documentsDeleted: 0, documentsFailed: 0 } });
    expect(await w.send('DELETE', route(first.id))).toMatchObject({ status: 404, body: { error: { code: 'subscription_not_found' } } });
    expect(await w.send('DELETE', `${route(second.id)}?documents=delete`)).toEqual({ status: 200, body: { removed: true, documentsKept: 0, documentsDeleted: 1, documentsFailed: 0 } });
    expect((await w.send('GET', `/api/subscriptions?type=${type}`)).body.subscriptions).toEqual([]);
    await w.close();
  });

  it('saves documents as the subscription or the single-item request chose, and never changes a saved one (#311)', async () => {
    const w = await world();
    const c = caseOf(type)(w);
    const status = async (key: string) => /^status: (\S+)$/mu.exec(await readFile(path.join(w.root, 'documents', type, `${key}.md`), 'utf8'))?.[1];
    const drafts = c.addTarget('drafts');
    const finals = c.addTarget('finals');
    await w.settled((await w.send('POST', '/api/subscriptions', { url: drafts.url, settings: { documentStatus: 'draft' } })).body.job.id)
      .then((added) => w.settled(added.result.followUpJobId));
    await w.subscribe(finals.url);
    expect([await status(drafts.itemKey), await status(finals.itemKey)]).toEqual(['draft', 'published']);

    const route = `/api/subscriptions/${type}/${encodeURIComponent(drafts.id)}`;
    expect(await w.send('PATCH', route, { settings: { documentStatus: 'published' } })).toMatchObject({
      status: 200, body: { subscription: { settings: { ...c.defaults, documentStatus: 'published' } } },
    });
    expect(await status(drafts.itemKey)).toBe('draft');
    for (const [method, url, body] of [
      ['PATCH', route, { settings: { documentStatus: 'final' } }],
      ['POST', '/api/subscriptions', { url: c.addTarget('rejected').url, settings: { documentStatus: 'final' } }],
      ['POST', '/api/items', { url: finals.itemUrl, status: 'final' }],
      ['POST', '/api/submissions', { url: finals.itemUrl, status: 'final' }],
    ] as const) {
      expect(await w.send(method, url, body), `${method} ${url}`).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    }

    const chosen = c.publishNewestItem(finals.id, 'chosen');
    const plain = c.publishNewestItem(finals.id, 'plain');
    const submitted = c.publishNewestItem(finals.id, 'submitted');
    await w.settled((await w.send('POST', '/api/items', { url: chosen.url, status: 'draft' })).body.job.id);
    await w.settled((await w.send('POST', '/api/items', { url: plain.url })).body.job.id);
    await w.settled((await w.send('POST', '/api/submissions', { url: submitted.url, status: 'draft' })).body.job.id);
    expect([await status(chosen.key), await status(plain.key), await status(submitted.key)]).toEqual(['draft', 'published', 'draft']);
    await w.settled((await w.send('POST', '/api/items', { url: chosen.url, status: 'published' })).body.job.id);
    expect(await status(chosen.key)).toBe('draft');

    const retried = c.publishNewestItem(finals.id, 'retried');
    const restore = c.failCapturesUntilRestored(retried.key);
    const failed = await w.settled((await w.send('POST', '/api/items', { url: retried.url, status: 'draft' })).body.job.id);
    expect(failed.state).toBe('failed');
    restore();
    await w.settled((await w.send('POST', `/api/jobs/${failed.id}/retry`)).body.job.id);
    expect(await status(retried.key)).toBe('draft');
    await w.close();
  });

  it('reports the schedule and pacing groups and offers recognition actions on the shared routes', async () => {
    const w = await world();
    const c = caseOf(type)(w);
    const target = c.addTarget('epsilon');
    const paused = c.addTarget('zeta');

    const unsubscribed = (await w.send('POST', '/api/url-recognitions', { url: target.url })).body.recognition;
    expect(unsubscribed.actions).toEqual([expect.objectContaining({ id: 'subscribe', request: { method: 'POST', path: '/api/subscriptions', body: { url: expect.any(String) } } })]);
    const item = (await w.send('POST', '/api/url-recognitions', { url: target.itemUrl })).body.recognition;
    expect(item.actions).toEqual([expect.objectContaining({ id: 'collect', request: { method: 'POST', path: '/api/items', body: { url: expect.any(String) } } })]);
    const performed = await w.send(unsubscribed.actions[0].request.method, unsubscribed.actions[0].request.path, unsubscribed.actions[0].request.body);
    expect(performed.status).toBe(202);
    await w.settled((await w.settled(performed.body.job.id)).result.followUpJobId);
    expect((await w.send(item.actions[0].request.method, item.actions[0].request.path, item.actions[0].request.body)).status).toBe(202);

    await w.subscribe(paused.url);
    await w.send('PATCH', `/api/subscriptions/${type}/${encodeURIComponent(paused.id)}`, { enabled: false });
    const resume = (await w.send('POST', '/api/url-recognitions', { url: paused.url })).body.recognition;
    expect(resume.actions).toEqual([expect.objectContaining({
      id: 'resume', request: { method: 'PATCH', path: `/api/subscriptions/${type}/${encodeURIComponent(paused.id)}`, body: { enabled: true } },
    })]);
    const resumed = await w.send(resume.actions[0].request.method, resume.actions[0].request.path, resume.actions[0].request.body);
    expect(resumed).toMatchObject({ status: 200, body: { subscription: { enabled: true } } });
    await w.settled(resumed.body.submission.job.id);

    const schedule = (await w.send('GET', '/api/schedule')).body.schedule;
    expect(schedule).toMatchObject({ enabled: true });
    expect(schedule).not.toHaveProperty('status');
    expect(Object.keys(schedule.lastCheck).sort()).toEqual(['at', 'subscriptionId', 'title', 'type']);
    expect(schedule.lastCheck).toMatchObject({ type });
    expect(Object.keys(schedule.nextCheck).sort()).toEqual(['at', 'subscriptionId', 'title', 'type']);
    const disabledSchedule = await w.send('PUT', '/api/schedule', { enabled: false });
    expect(disabledSchedule).toMatchObject({ status: 200, body: { schedule: { enabled: false } } });
    expect(disabledSchedule.body.schedule).not.toHaveProperty('status');
    expect(disabledSchedule.body.schedule).not.toHaveProperty('nextCheck');
    expect(await w.send('PUT', '/api/schedule', { enabled: 'no' })).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });

    const pacing = (await w.send('GET', '/api/pacing')).body;
    expect(pacing.groups.map((group: { group: string; label: string }) => [group.group, group.label])).toEqual([['youtube', 'YouTube'], ['fake-net', FAKE.urlCollection.pacing!.label]]);
    expect(pacing.groups[0]).toMatchObject({ state: expect.any(String), level: 0, waitRangeMs: { min: expect.any(Number), max: expect.any(Number) } });
    expect(pacing.groups[0]).not.toHaveProperty('cooldownUntil');
    await w.close();
  });
});

describe('a route the API does not have', () => {
  it('answers 404 not_found with the error body, to the UI and to an Agent', async () => {
    const w = await world();
    for (const app of [w.ui, w.agent]) {
      for (const [method, url] of [['GET', '/api/no-such-route'], ['POST', '/api/youtube/no-such-route']] as const) {
        expect(await w.send(method, url, method === 'POST' ? {} : undefined, app), `${method} ${url}`)
          .toEqual({ status: 404, body: { error: { code: 'not_found', message: expect.any(String) } } });
      }
    }
    await w.close();
  });
});

describe('the jobs page routes (N69-T9)', () => {
  it('answers the overview and removes a failed item from it', async () => {
    const w = await world();
    w.fake.fail('broken-1', new CollectorError('video_unavailable', '文章不存在。'));
    const failed = await w.settled((await w.send('POST', '/api/items', { url: 'https://fake.example/item/broken-1' })).body.job.id);
    expect(failed).toMatchObject({ state: 'failed' });
    const fromAgent = await w.send('GET', '/api/jobs/overview');
    expect(fromAgent).toMatchObject({ status: 200, body: { overview: { running: [], queued: [], failed: [{
      jobId: failed.id, type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/broken-1', publisher: null,
      error: { code: 'video_unavailable' }, failedAt: failed.finishedAt,
    }] } } });
    expect(Object.keys(fromAgent.body.overview.failed[0]).sort()).toEqual(
      ['error', 'failedAt', 'jobId', 'publisher', 'role', 'title', 'type', 'url'],
    );
    const skill = await readFile(path.resolve('skills/xr-collector-agent/SKILL.md'), 'utf8');
    for (const field of Object.keys(fromAgent.body.overview.failed[0])) expect(skill, field).toContain(`\`${field}\``);

    w.fake.held.add('held-1');
    const runningFirst = await w.send('POST', '/api/items', { url: 'https://fake.example/item/held-1' });
    await w.fake.holds.reach(['held-1']);
    const runningSecond = await w.send('POST', '/api/items', { url: 'https://fake.example/item/held-2' });
    await eventually(async () => expect((await w.send('GET', `/api/jobs/${runningSecond.body.job.id}`)).body.job.state).toBe('running'));
    const queuedItem = await w.send('POST', '/api/items', { url: 'https://fake.example/item/queued-1' });
    const activeOverview = (await w.send('GET', '/api/jobs/overview')).body.overview;
    expect(activeOverview.running).toEqual(expect.arrayContaining([
      {
        jobId: runningFirst.body.job.id, type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/held-1', publisher: null,
        progress: null, status: { state: 'downloading' },
      },
      {
        jobId: runningSecond.body.job.id, type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/held-2', publisher: null,
        progress: null, status: { state: 'downloading' },
      },
    ]));
    expect(activeOverview.running).toHaveLength(2);
    expect(activeOverview.queued).toEqual([{
      jobId: queuedItem.body.job.id, type: 'fake', role: 'item', title: null, url: 'https://fake.example/item/queued-1', publisher: null,
      progress: null, status: { state: 'queued' },
    }]);
    for (const entry of [...activeOverview.running, ...activeOverview.queued]) {
      expect(Object.keys(entry).sort()).toEqual(['jobId', 'progress', 'publisher', 'role', 'status', 'title', 'type', 'url']);
      for (const field of Object.keys(entry)) expect(skill, field).toContain(`\`${field}\``);
    }
    w.fake.release('held-1');
    await w.settled(runningFirst.body.job.id);
    await w.settled(runningSecond.body.job.id);
    await w.settled(queuedItem.body.job.id);

    const dismissed = await w.send('POST', `/api/jobs/${failed.id}/dismiss`);
    expect(dismissed).toMatchObject({ status: 200, body: { job: { id: failed.id, dismissedAt: expect.any(String) } } });
    expect((await w.send('GET', '/api/jobs/overview', undefined, w.ui)).body.overview.failed).toEqual([]);
    expect(await w.send('POST', `/api/jobs/${failed.id}/dismiss`)).toMatchObject({ status: 409, body: { error: { code: 'job_not_dismissable' } } });
    expect(await w.send('POST', '/api/jobs/missing/dismiss')).toMatchObject({ status: 404, body: { error: { code: 'job_not_found' } } });
    expect((await w.agent.inject({ method: 'GET', url: '/api/jobs/overview' })).statusCode).toBe(401);
    await w.close();
  });
});

describe('the Skill and the subscription routes (B-T3)', () => {
  it('names every field the routes return', async () => {
    const w = await world();
    const skill = await readFile(path.resolve('skills/xr-collector-agent/SKILL.md'), 'utf8');
    for (const c of w.cases) {
      const target = c.addTarget('shared');
      await w.subscribe(target.url);
      expect((await w.send('PATCH', `/api/subscriptions/${c.type}/${encodeURIComponent(target.id)}`, { settings: c.patch })).status).toBe(200);
    }
    expect((await w.send('GET', '/api/subscriptions')).body.subscriptions.map((entry: { type: string; settings: unknown }) => [entry.type, entry.settings])).toEqual([
      ['youtube', { ...w.cases[0]!.defaults, ...w.cases[0]!.patch }], ['fake', { ...w.cases[1]!.defaults, ...w.cases[1]!.patch }],
    ]);

    const list = (await w.send('GET', '/api/subscriptions')).body;
    const detail = (await w.send('GET', '/api/subscriptions/fake/shared')).body;
    const preview = (await w.send('POST', '/api/subscription-previews', { url: 'https://fake.example/feed/shared' })).body.preview;
    const schedule = (await w.send('GET', '/api/schedule')).body.schedule;
    const pacing = (await w.send('GET', '/api/pacing')).body;
    const patched = (await w.send('PATCH', '/api/subscriptions/fake/shared', { enabled: false })).body;
    const checks = (await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type: 'youtube', id: list.subscriptions[0].id }] })).body;
    const fields = new Set([
      ...Object.keys(list), ...Object.keys(list.subscriptions[0]), ...Object.keys(detail), ...detail.collection.flatMap((entry: object) => Object.keys(entry)),
      ...Object.keys(preview), ...Object.keys(preview.target), ...Object.keys(schedule), ...Object.keys(schedule.lastCheck),
      ...Object.keys(pacing), ...Object.keys(pacing.groups[0]), ...Object.keys(patched), ...Object.keys(checks),
    ]);
    const unnamed = [...fields].filter((field) => !skill.includes(`\`${field}\``));
    const storedRecordFields = ['title', 'url', 'id', 'addedAt', 'updatedAt'];
    expect(unnamed.filter((field) => !storedRecordFields.includes(field))).toEqual([]);
    await eventually(async () => expect((await w.send('GET', '/api/jobs?state=active')).body.jobs).toEqual([]));
    await w.close();
  });
});

describe('requests the server cannot read', () => {
  it('answers 400 invalid_request to an empty or unparsable JSON body, and 500 only to a server error', async () => {
    const w = await world();
    const routes = [['POST', '/api/subscription-checks'], ['POST', '/api/subscriptions'], ['PUT', '/api/schedule']] as const;
    const answer = async (method: 'POST' | 'PUT', url: string, payload: string) => {
      const response = await w.agent.inject({
        method, url, payload, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      });
      return [response.statusCode, response.json().error];
    };
    for (const [method, url] of routes) {
      expect(await answer(method, url, '')).toEqual([400, { code: 'invalid_request', message: '請求宣告為 JSON，但內容是空的。' }]);
      expect(await answer(method, url, '{"enabled":')).toEqual([400, { code: 'invalid_request', message: '請求內容不是有效的 JSON。' }]);
    }
    vi.spyOn(w.scheduler, 'runNow').mockRejectedValueOnce(new Error('disk failure'));
    expect(await answer('POST', '/api/subscription-checks', '{}')).toEqual([500, { code: 'internal_error', message: '發生未預期的錯誤。' }]);
    await w.close();
  });
});

function switchableNetwork() {
  const network = {
    state: 'online' as 'online' | 'offline',
    reachable: true,
    checks: 0,
    checkedAt: null as string | null,
    status: () => ({ state: network.state, checkedAt: network.checkedAt }),
    check: async () => {
      network.checks += 1;
      network.checkedAt = '2026-10-15T04:05:00.000Z';
      network.state = network.reachable ? 'online' : 'offline';
      return network.state;
    },
    confirm: () => network.check(),
  };
  return network;
}

describe('a preview while its source cools down', () => {
  it('answers rate_limited at once, to the UI and to an Agent, without asking the source', async () => {
    const w = await world();
    const c = caseOf('fake')(w);
    const target = c.addTarget('cooling');
    const resolve = vi.spyOn(w.fake, 'resolve');
    resolve.mockRejectedValueOnce(new CollectorError('rate_limited', '暫時限制連線。'));
    expect(await w.send('POST', '/api/subscription-previews', { url: target.url }))
      .toMatchObject({ status: 503, body: { error: { code: 'rate_limited' } } });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect((await w.send('GET', '/api/pacing')).body.groups.find((group: { group: string }) => group.group === FAKE.urlCollection.pacing!.group))
      .toMatchObject({ state: 'cooldown' });

    for (const app of [w.agent, w.ui]) {
      expect(await w.send('POST', '/api/subscription-previews', { url: target.url }, app))
        .toMatchObject({ status: 503, body: { error: { code: 'rate_limited' } } });
    }
    expect(resolve).toHaveBeenCalledTimes(1);
    await w.close();
  });
});

describe('without a network (#128)', () => {
  it('refuses work that needs the network with offline, and starts no job', async () => {
    const network = switchableNetwork();
    const w = await world(network);
    const c = caseOf('youtube')(w);
    const kept = c.addTarget('kept');
    await w.subscribe(kept.url);
    const broken = c.addTarget('broken');
    w.youtube.failures.set(new URL(broken.itemUrl).searchParams.get('v')!, new CollectorError('video_unavailable', '影片不存在。'));
    const failed = await w.settled((await w.send('POST', '/api/items', { url: broken.itemUrl })).body.job.id);
    expect(failed).toMatchObject({ state: 'failed' });
    const fresh = c.addTarget('new');
    const jobCount = async () => (await w.send('GET', '/api/jobs?state=all&limit=100')).body.jobs.length;
    const before = await jobCount();

    network.state = 'offline';
    network.reachable = false;
    network.checkedAt = '2026-10-15T04:01:00.000Z';
    const refused = [
      ['/api/submissions', { url: fresh.itemUrl }],
      ['/api/items', { url: fresh.itemUrl }],
      ['/api/subscriptions', { url: fresh.url }],
      ['/api/subscription-previews', { url: fresh.url }],
      ['/api/url-recognitions', { url: fresh.url }],
      [`/api/jobs/${failed.id}/retry`, undefined],
    ] as const;
    for (const [route, body] of refused) {
      for (const app of [w.agent, w.ui]) {
        expect({ route, ...(await w.send('POST', route, body, app)) }).toEqual({
          route, status: 503, body: { error: { code: 'offline', message: '目前沒有網路，恢復後再試。' } },
        });
      }
    }
    expect(network.checks).toBe(0);
    expect(await jobCount()).toBe(before);

    expect(await w.send('POST', '/api/subscription-checks')).toMatchObject({ status: 503, body: { error: { code: 'offline' } } });
    expect(await w.send('POST', '/api/subscription-checks', { subscriptions: [{ type: 'youtube', id: kept.id }] }))
      .toMatchObject({ status: 503, body: { error: { code: 'offline' } } });
    expect(network.checks).toBe(2);
    expect(await jobCount()).toBe(before);

    network.reachable = true;
    expect(await w.send('POST', '/api/subscription-checks')).toMatchObject({ status: 202, body: { submissions: [{ job: { kind: 'youtube.channel' } }] } });
    expect(network.checks).toBe(3);
    expect((await w.send('POST', '/api/items', { url: fresh.itemUrl })).status).toBe(202);
    await w.close();
  });

  it('confirms the network when a preview cannot reach the source, and answers offline when it is gone', async () => {
    const network = switchableNetwork();
    const w = await world(network);
    const c = caseOf('youtube')(w);
    const target = c.addTarget('preview');
    const resolve = vi.spyOn(w.youtube, 'resolveChannel');
    resolve.mockRejectedValueOnce(new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。'));
    network.reachable = false;
    expect(await w.send('POST', '/api/subscription-previews', { url: target.url }))
      .toMatchObject({ status: 503, body: { error: { code: 'offline', message: '目前沒有網路，恢復後再試。' } } });
    expect(network.status().state).toBe('offline');

    network.state = 'online';
    network.reachable = true;
    resolve.mockRejectedValueOnce(new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。'));
    expect(await w.send('POST', '/api/subscription-previews', { url: target.url }))
      .toMatchObject({ status: 503, body: { error: { code: 'network_error' } } });
    expect(network.checks).toBe(2);
    await w.close();
  });

  it('reports the network in health and the schedule to the UI and Agents alike', async () => {
    const network = switchableNetwork();
    const w = await world(network);
    expect((await w.send('GET', '/api/health')).body.connectivity).toEqual({ state: 'online', checkedAt: null });
    network.state = 'offline';
    network.checkedAt = '2026-10-15T04:01:00.000Z';
    for (const app of [w.agent, w.ui]) {
      expect((await w.send('GET', '/api/health', undefined, app)).body.connectivity).toEqual({ state: 'offline', checkedAt: '2026-10-15T04:01:00.000Z' });
      expect((await w.send('GET', '/api/schedule', undefined, app)).body.schedule.connectivity).toEqual({ state: 'offline', checkedAt: '2026-10-15T04:01:00.000Z' });
    }
    expect((await w.send('PUT', '/api/schedule', { enabled: false })).body.schedule).toMatchObject({ enabled: false, connectivity: { state: 'offline' } });
    await w.close();
  });

  it('rejects empty-string unknown keys even when paired with another unknown key across subscription and schedule routes', async () => {
    const w = await world();
    const target = caseOf('youtube')(w).addTarget('emptykey');
    await w.subscribe(target.url);

    for (const payload of [{ '': 1 }, { '': 1, bogus: 2 }]) {
      expect(await w.send('PATCH', `/api/subscriptions/youtube/${target.id}`, payload))
        .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的欄位：""' } } });
      expect(await w.send('POST', '/api/subscription-checks', payload))
        .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的欄位：""' } } });
      expect(await w.send('PUT', '/api/schedule', payload))
        .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的設定欄位：""' } } });
      expect(await w.send('PATCH', `/api/subscriptions/youtube/${target.id}`, { settings: payload }))
        .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的設定欄位：""' } } });
    }
    expect(await w.send('PATCH', `/api/subscriptions/youtube/${target.id}`, { '': 1, enabled: false }))
      .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的欄位：""' } } });
    expect(await w.send('PUT', '/api/schedule', { '': 1, enabled: false }))
      .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的設定欄位：""' } } });
    for (const query of ['=1', '=1&bogus=2']) {
      expect(await w.send('GET', `/api/subscriptions?${query}`))
        .toMatchObject({ status: 400, body: { error: { code: 'invalid_request', message: '不支援的查詢參數：""' } } });
    }
    await w.close();
  });
});
