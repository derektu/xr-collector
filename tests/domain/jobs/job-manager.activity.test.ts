// Broken, manual retry fails, errors exceed 500 characters, or real jobs emit wrong activity event fields and summaries.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openJobRecords, type JobRecords } from '../../../src/app/runtime/job-records.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import { EMPTY_LISTING } from '../../support/document-vault-stubs.js';
import {
  ScriptedYouTubeSource,
  TestResources,
  createManualClock,
  createTickingClock,
  subscribeYouTube,
  waitForJobSettled,
  watchUrl,
} from '../../support/job-harness.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { MemoryDocuments } from '../../support/synthetic-youtube.js';
import { eventually } from '../../support/wait.js';

const VAULT = '/vaults/activity';
const VAULT_ID = 'vault-id';
const T0 = new Date('2026-10-15T06:00:00.000Z');
const noSubtitles = () => new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。');
const network = () => new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。', { detail: 'ERROR: Unable to download webpage: <urlopen error timed out>' });
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

function build(options: { records?: JobRecords; clock?: () => Date; limits?: { capture?: number } } = {}) {
  const clock = options.clock ?? createTickingClock(T0);
  const records = options.records ?? resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now: clock }));
  const store = records.jobs;
  const vault = new MemoryDocuments(clock);
  const source = new ScriptedYouTubeSource();
  resources.onDispose(() => source.releaseAll());
  const plugin = youtubePlugin(source);
  const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
  const manualTimers = createManualClock(T0);
  let sequence = 0;
  const manager = resources.track(createJobManager({
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    vaultPath: VAULT,
    vaultId: VAULT_ID,
    store,
    plugins: [plugin],
    documents,
    now: clock,
    createId: () => `job-${++sequence}`,
    ...(options.limits ? { limits: options.limits } : {}),
    timers: manualTimers.timers,
  }));
  const events = async (query: Parameters<typeof records.views.query>[0] = {}) => (await records.views.query(query, { vaultPath: VAULT })).events;
  return { manager, store, records, source, plugin, documents, vault, clock, runNextTimers: manualTimers.fireNext, events };
}

function setup(options: { records?: JobRecords; clock?: () => Date; limits?: { capture?: number } } = {}) {
  const subs = new SubscriptionRecorder();
  const world = build(options);
  subs.attach(world.manager, { plugins: [world.plugin], documents: world.documents, now: world.clock });
  return { ...world, subs };
}

async function setupWithService() {
  const root = await resources.tempDir('xr-activity-subscriptions-');
  const clock = createTickingClock(T0);
  const channelStore = new JsonSubscriptionStore(new VaultFileWriter(root, PRODUCT_SOURCES), 'youtube', { now: clock });
  const world = build({ clock });
  const recordEvent = vaultEventRecorder({ vaultPath: VAULT, vaultId: VAULT_ID }, world.store);
  const coordinator = new SubscriptionJobCoordinator({
    type: 'youtube',
    sources: PRODUCT_SOURCES,
    store: channelStore,
    jobs: world.manager,
    log: recordingLog(),
    recordEvent,
    resolveTarget: (url, context) => world.plugin.urlCollection.subscription.resolveTarget(url, context),
    listSubscriptionItems: (target, context) => world.plugin.urlCollection.subscription.listSubscriptionItems(target, context),
    isKnownDocument: (key) => world.documents.isKnown({ sourceType: 'youtube', sourceId: key }),
    now: clock,
  });
  coordinator.attach();
  const service = new SubscriptionService('youtube', channelStore, coordinator, {
    log: recordingLog(),
    sources: PRODUCT_SOURCES,
    recordEvent,
    autoCollection: async () => true,
    resolveTarget: (url) => world.source.resolveChannel(url),
    documents: EMPTY_LISTING,
    deleteDocument: async () => undefined,
    now: clock,
  });
  return { ...world, channelStore, service };
}

function subscription(id: string): SubscriptionRecord {
  return {
    id,
    title: `頻道 ${id}`,
    url: `https://www.youtube.com/channel/${id}/videos`,
    enabled: true,
    addedAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    settings: { ...DEFAULT_POLICY, documentStatus: 'published' },
    nextCheckAt: null,
    lastDispatchedAt: null,
    lastCheckedAt: null,
    checkFailures: null,
    autoPausedAt: null,
  };
}

function subscribe(subs: SubscriptionRecorder, id: string) {
  return subscribeYouTube(subs, id, { settings: { ...DEFAULT_POLICY, documentStatus: 'published' } });
}

describe('manual retry (A-T9)', () => {
  it('retries a failed video with a new job, and refuses a job that did not fail', async () => {
    const { manager, source, events } = setup();
    source.captureFailures.set('aaaaaaaaaaa', [noSubtitles()]);
    const failed = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl('aaaaaaaaaaa'))).job.id);
    expect(failed).toMatchObject({ state: 'failed', error: { code: 'no_subtitles' } });

    const retried = await manager.retry(failed.id);
    expect(retried.deduplicated).toBe(false);
    expect(retried.job).toMatchObject({ retryOf: failed.id, state: 'queued' });
    expect(retried.job.retry).toBeNull();
    expect(manager.get(failed.id).retriedBy).toBe(retried.job.id);
    expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });

    await expect(manager.retry(retried.job.id)).rejects.toMatchObject({ code: 'job_not_retryable' });
    await expect(manager.retry('missing')).rejects.toMatchObject({ code: 'job_not_found' });

    const forOriginal = (await events({ jobId: failed.id })).map((entry) => entry.eventType).reverse();
    expect(forOriginal).toEqual(['job.accepted', 'job.started', 'job.failed', 'job.accepted', 'job.retry_requested']);
    const requested = (await events({ eventType: ['job.retry_requested'] }))[0]!;
    expect(requested).toMatchObject({ jobId: retried.job.id, retryOf: failed.id, sourceId: 'aaaaaaaaaaa', severity: 'info' });
  });

  it('gives a job whose automatic retries ran out a fresh attempt budget', async () => {
    const { manager, source, runNextTimers, events } = setup();
    source.captureFailures.set('bbbbbbbbbbb', [network(), network(), network()]);
    const id = (await manager.submitItem('youtube', watchUrl('bbbbbbbbbbb'))).job.id;
    for (let retry = 0; retry < 2; retry += 1) await runNextTimers();
    const failed = await waitForJobSettled(manager, id);
    expect(failed).toMatchObject({ state: 'failed', retry: { attempts: 3 } });
    const failure = (await events({ jobId: id, eventType: ['job.failed'] }))[0]!;
    expect(failure.detail).toContain('Unable to download webpage');
    expect((await events({ jobId: id, eventType: ['job.retry_scheduled'] })).map((event) => event.severity)).toEqual(['warning', 'warning']);
    const starts = await events({ jobId: id, eventType: ['job.started'] });
    expect(starts.map((event) => event.severity)).toEqual(['debug', 'debug', 'info']);

    const retried = await manager.retry(id);
    const done = await waitForJobSettled(manager, retried.job.id);
    expect(done).toMatchObject({ state: 'completed', retryOf: id });
    expect(done.retry).toBeNull();
    const retryEvents = (await events({ jobId: retried.job.id })).reverse().map((event) => event.eventType);
    expect(retryEvents.slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
  });

  it('subscribes again with the settings a failed subscription request was accepted with', async () => {
    const { manager, source, subs, events } = setup();
    source.resolveFailures.push(new CollectorError('invalid_subscription', '無法辨認這個 YouTube 頻道。'));
    const settings = { intervalMinutes: 120, backfillDays: 7, backfillMaxItems: 5, documentStatus: 'published' as const };
    const failed = await waitForJobSettled(manager, (await subs.submitAdd('youtube', 'https://www.youtube.com/@retry', settings)).job.id);
    expect(failed.state).toBe('failed');
    const retried = await manager.retry(failed.id);
    expect(retried.job).toMatchObject({ kind: 'youtube.channel-add', retryOf: failed.id, scope: { trigger: 'subscribe' } });
    const done = await waitForJobSettled(manager, retried.job.id);
    expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    const { subscriptionId } = createdSubscription(done);
    expect(subs.events).toContainEqual(expect.objectContaining({ eventType: 'subscription.added', subscriptionId }));
    expect(subs.get('youtube', subscriptionId)!.settings).toEqual(settings);
    const retryEvents = (await events({ jobId: retried.job.id })).reverse().map((event) => event.eventType);
    expect(retryEvents.slice(0, 3)).toEqual(['job.accepted', 'job.retry_requested', 'job.started']);
  });

  it('checks the subscription of a failed channel job now, and follows its pause or removal', async () => {
    const { manager, source, channelStore, service } = await setupWithService();
    await channelStore.add(subscription('UC1'));
    await channelStore.add(subscription('UC2'));
    source.channelVideos.set('UC1', [{ id: 'ddddddddddd', title: '新影片', url: watchUrl('ddddddddddd'), publishedAt: T0.toISOString(), upcoming: false }]);
    source.discoverFailures.push(new CollectorError('capture_failed', '字幕取得失敗，請稍後再試。'));
    const [first] = await service.startRun({ trigger: 'scheduled', subscriptionIds: ['UC1'] });
    const failed = await waitForJobSettled(manager, first!.job.id);
    expect(failed.state).toBe('failed');

    const retried = await manager.retry(failed.id);
    expect(retried.job).toMatchObject({ kind: 'youtube.channel', retryOf: failed.id, scope: { trigger: 'manual' } });
    expect(await waitForJobSettled(manager, retried.job.id)).toMatchObject({ state: 'completed', progress: { created: 1 } });

    source.discoverFailures.push(new CollectorError('capture_failed', '字幕取得失敗，請稍後再試。'));
    const [second] = await service.startRun({ trigger: 'manual', subscriptionIds: ['UC2'] });
    const failedAgain = await waitForJobSettled(manager, second!.job.id);
    await channelStore.update('UC2', { enabled: false });
    await expect(manager.retry(failedAgain.id)).rejects.toMatchObject({ code: 'subscription_paused' });
    await channelStore.remove('UC2');
    await expect(manager.retry(failedAgain.id)).rejects.toMatchObject({ code: 'subscription_not_found' });
    expect(manager.get(failedAgain.id).retriedBy).toBeNull();
  });

  it('retries a channel job with failed videos as a check of its subscription now, and refuses a clean one', async () => {
    const { manager, source, subs, events } = setup();
    const channel = subscribe(subs, 'UC4');
    const video = (id: string) => ({ id, title: `頻道影片 ${id}`, url: watchUrl(id), publishedAt: T0.toISOString(), upcoming: false });
    source.channelVideos.set('UC4', [video('ooooooooooo'), video('ppppppppppp')]);
    source.captureFailures.set('ppppppppppp', [noSubtitles()]);
    const partial = await waitForJobSettled(manager, (await subs.submitCheck('youtube', channel, 'scheduled')).job.id);
    expect(partial).toMatchObject({ state: 'completed', result: { outcome: 'partial' } });
    expect((await events({ jobId: partial.id, eventType: ['subscription.item_failed'] }))[0]).toMatchObject({
      sourceTitle: '頻道影片 ppppppppppp',
      namesSource: true,
      severity: 'warning',
    });

    const retried = await manager.retry(partial.id);
    expect(retried.job).toMatchObject({ kind: 'youtube.channel', retryOf: partial.id, scope: { trigger: 'manual' } });
    const done = await waitForJobSettled(manager, retried.job.id);
    expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' }, items: [expect.objectContaining({ sourceId: 'ppppppppppp' })] });
    expect(subs.get('youtube', channel.id)?.lastDispatchedAt).not.toBeNull();
    expect(subs.checkEndWrites('youtube', channel.id)).toHaveLength(2);
    expect(manager.get(partial.id).retriedBy).toBe(retried.job.id);
    await expect(manager.retry(done.id)).rejects.toMatchObject({ code: 'job_not_retryable' });
  });
});

describe('job errors (A-T6)', () => {
  it('keeps the error a job shows as the source wrote it, cut to 500 characters', async () => {
    const { manager, source } = setup();
    const written = 'Set-Cookie: SameSite ?key=value';
    source.captureFailures.set('lllllllllll', [new CollectorError('capture_failed', written)]);
    source.captureFailures.set('mmmmmmmmmmm', [new CollectorError('capture_failed', 'E'.repeat(600))]);
    const verbatim = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl('lllllllllll'))).job.id);
    const long = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl('mmmmmmmmmmm'))).job.id);
    expect([verbatim.error!.message, long.error!.message.length]).toEqual([written, 500]);
  });
});

describe('channel event fields and live summary', () => {
  it('updates manager summary counts before and after a manual retry', async () => {
    const { manager, source } = setup({ limits: { capture: 2 } });
    source.captureFailures.set('eeeeeeeeeee', [noSubtitles()]);
    const failed = await waitForJobSettled(manager, (await manager.submitItem('youtube', watchUrl('eeeeeeeeeee'))).job.id);
    source.holdCaptures.add('hhhhhhhhhhh');
    await manager.submitItem('youtube', watchUrl('hhhhhhhhhhh'));

    expect(manager.summary('2026-10-15T00:00:00+08:00')).toEqual({
      active: 1,
      completed: 0,
      failed: 1,
      since: '2026-10-14T16:00:00.000Z',
    });
    await waitForJobSettled(manager, (await manager.retry(failed.id)).job.id);
    expect(manager.summary('2026-10-15T00:00:00+08:00')).toMatchObject({ active: 1, completed: 1, failed: 0 });
    await source.holds.started('hhhhhhhhhhh');
    source.release('hhhhhhhhhhh');
  });

  it('records title, subscription, parent and trigger on the events of a channel job and its videos', async () => {
    const { manager, source, channelStore, service, events } = await setupWithService();
    await channelStore.add(subscription('UC9'));
    source.channelVideos.set('UC9', [{ id: 'iiiiiiiiiii', title: '頻道影片', url: watchUrl('iiiiiiiiiii'), publishedAt: T0.toISOString(), upcoming: false }]);
    const [submission] = await service.startRun({ trigger: 'scheduled', subscriptionIds: ['UC9'] });
    await waitForJobSettled(manager, submission!.job.id);
    const saved = (await events({ eventType: ['document.saved'] }))[0]!;
    expect(saved).toMatchObject({ subscriptionId: 'UC9', parentJobId: submission!.job.id, sourceTitle: '影片 iiiiiiiiiii', documentId: 'youtube:iiiiiiiiiii' });
    const accepted = (await events({ jobId: submission!.job.id, eventType: ['job.accepted'] })).find((entry) => entry.jobId === submission!.job.id)!;
    expect(accepted).toMatchObject({ trigger: 'scheduled', sourceTitle: '頻道 UC9', subscriptionId: 'UC9', jobRole: 'check' });
    const completed = (await events({ jobId: submission!.job.id, eventType: ['job.completed'] })).find((entry) => entry.jobId === submission!.job.id)!;
    expect(completed).toMatchObject({ outcome: 'created', message: '收集完成：新增 1 支影片。', check: { created: 1, existing: 0, failed: 0, skipped: 0 } });
    const videoAccepted = (await events({ eventType: ['job.accepted'] })).find((entry) => entry.parentJobId === submission!.job.id)!;
    expect(videoAccepted).toMatchObject({ sourceTitle: '頻道影片', jobRole: 'item' });
    const chronology = await events({ jobId: submission!.job.id });
    expect(chronology.findIndex((entry) => entry.eventId === videoAccepted.eventId))
      .toBeLessThan(chronology.findIndex((entry) => entry.eventType === 'channel.discovered'));
    expect((await events({ subscriptionId: 'UC9' })).length).toBeGreaterThanOrEqual(6);
    await service.setEnabled('UC9', false);
    expect((await events({ subscriptionId: 'UC9', eventType: ['subscription.paused'] }))[0]).toMatchObject({ sourceTitle: '頻道 UC9', namesSource: true });
  });
});

describe('check summaries and retention smoke (#96 A2, L6, A-T3)', () => {
  it('summarizes scheduled checks that cannot list the channel as one network error run between empty runs', async () => {
    const { manager, source, subs, records, runNextTimers } = setup();
    const channel = subscribe(subs, 'UC-runs');
    const check = async (failing: boolean) => {
      if (failing) source.discoverFailures.push(network(), network(), network());
      const id = (await subs.submitCheck('youtube', channel, 'scheduled')).job.id;
      if (failing) for (let retry = 0; retry < 2; retry += 1) await runNextTimers();
      return waitForJobSettled(manager, id);
    };
    const states = [];
    for (const failing of [false, false, true, true, false]) states.push((await check(failing)).state);
    expect(states).toEqual(['completed', 'completed', 'failed', 'failed', 'completed']);

    const summary = await records.views.summary({ view: 'summary', sourceType: 'youtube', subscriptionId: 'UC-runs' }, { vaultPath: VAULT });
    const runs = summary.entries.filter((entry) => entry.kind === 'check').map((entry) => [entry.result, entry.count]);
    expect(runs).toEqual([['empty', 1], ['network_error', 2], ['empty', 2]]);
  });

  it('shows a first collection of three videos as one subscription, one start, three documents and one result, with queue events only at DEBUG', async () => {
    const { manager, source, service, records } = await setupWithService();
    const id = (await source.resolveChannel('https://www.youtube.com/@lifecycle')).id;
    source.channelVideos.set(id, ['lllllllll01', 'lllllllll02', 'lllllllll03'].map((video) => ({
      id: video, title: `影片 ${video}`, url: watchUrl(video), publishedAt: T0.toISOString(), upcoming: false,
    })));
    await waitForJobSettled(manager, (await service.add('https://www.youtube.com/@lifecycle')).job.id);
    const scope = { vaultPath: VAULT };
    await eventually(async () => expect((await records.views.summary({ view: 'summary', subscriptionId: id }, scope)).entries
      .some((entry) => entry.kind === 'check')).toBe(true));

    const info: ['info', 'warning', 'error'] = ['info', 'warning', 'error'];
    const summary = (await records.views.summary({ view: 'summary', subscriptionId: id, severity: info }, scope)).entries;
    const shown = summary.map((entry) => (entry.kind === 'check' ? `check:${entry.result}:${entry.created}` : entry.event.eventType)).sort();
    expect(shown).toEqual(['check:other:3', 'document.saved', 'document.saved', 'document.saved', 'job.started', 'subscription.added']);
    const raw = (await records.views.query({ subscriptionId: id, severity: info }, scope)).events.map((event) => event.eventType);
    expect(raw.filter((type) => type === 'document.saved')).toHaveLength(3);
    expect(raw).not.toContain('job.accepted');
    const debug = (await records.views.query({ subscriptionId: id }, scope)).events.map((event) => event.eventType);
    expect(debug).toContain('job.accepted');
  });

  it('keeps an interrupted job intact and resumable after expired activity events are purged', async () => {
    const directory = await resources.tempDir('xr-activity-jobs-');
    let now = T0;
    const records = resources.trackStore(await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog(), now: () => now }));
    const first = setup({ records, clock: () => now });
    first.source.holdCaptures.add('jjjjjjjjjjj');
    const interrupted = (await first.manager.submitItem('youtube', watchUrl('jjjjjjjjjjj'))).job.id;
    await first.source.holds.started('jjjjjjjjjjj');
    await records.jobs.flush();
    await records.activity.flush();
    expect((await records.views.query({ jobId: interrupted }, { vaultPath: VAULT })).events.length).toBeGreaterThan(0);

    now = new Date(T0.getTime() + 40 * 86_400_000);
    const reopenedRecords = resources.trackStore(await openJobRecords(directory, PRODUCT_SOURCES, { log: recordingLog(), now: () => now }));
    await reopenedRecords.activity.purge();
    const before = await readFile(path.join(directory, 'jobs.json'), 'utf8');
    expect((await reopenedRecords.views.query({ jobId: interrupted }, { vaultPath: VAULT })).events
      .every((entry) => entry.timestamp >= new Date(now.getTime() - 30 * 86_400_000).toISOString())).toBe(true);
    expect(reopenedRecords.jobs.get(interrupted)).toMatchObject({ state: 'interrupted' });
    expect(await readFile(path.join(directory, 'jobs.json'), 'utf8')).toBe(before);

    const second = setup({ records: reopenedRecords, clock: () => now });
    await second.manager.resume();
    expect(await waitForJobSettled(second.manager, interrupted)).toMatchObject({ state: 'completed', recovery: { resumedCount: 1 } });
  });
});
