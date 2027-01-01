// Broken, a source type other than YouTube fails to collect, subscribe, pace, delete or resume.
import { everyDocument, memoryCatalogVault, testDocumentService } from '../../support/document-vault-stubs.js';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { CollectionPause } from '../../../src/shared/jobs/collection-pause.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { JobView } from '../../../src/shared/jobs/job-types.js';
import type { SubscriptionRecord } from '../../../src/shared/subscriptions/subscription-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createdSubscription, createJobManager } from '../../support/job-manager.js';
import { vaultEventRecorder } from '../../../src/domain/activity/vault-events.js';
import { openJobRecords } from '../../../src/app/runtime/job-records.js';
import { PacingGate } from '../../../src/domain/pacing/pacing-gate.js';
import { CollectionScheduler, type ScheduleStore, type StoredSchedule } from '../../../src/domain/subscriptions/scheduling/scheduler.js';
import { SubscriptionJobCoordinator } from '../../../src/domain/subscriptions/checks/subscription-job-coordinator.js';
import { SubscriptionService } from '../../../src/domain/subscriptions/subscription-service.js';
import { JsonSubscriptionStore } from '../../../src/domain/subscriptions/storage/subscription-store.js';
import { importNewVault } from '../../../src/domain/vault/exchange/vault-import.js';
import { itemStates } from '../../../src/domain/vault/exchange/vault-merge.js';
import { registeredFiles, registeredSource } from '../../../src/domain/vault/exchange/vault-package.js';
import { VaultSelection } from '../../../src/domain/vault/vault-selection.js';
import type { VaultWorkspace } from '../../../src/app/runtime/vault-workspace.js';
import type { CapturedDocument, SourcePlugin } from '../../../src/shared/sources/source-contract.js';
import { createFakePlugin, FAKE, FAKE2, FAKE_DEFAULTS, FakeSource, type FakeSettings } from '../../support/fake-source-plugin.js';
import { youtubePlugins } from '../../support/youtube-sources.js';
import { productSourcesWith } from '../../support/product-sources.js';
import { cleanUp, exportFile, importFile, machine, open, seed, temp, type Machine } from '../../support/exchange-fixtures.js';
import { waitForJobSettled } from '../../support/job-harness.js';
import { eventually } from '../../support/wait.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { timersAfter } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const SOURCES = productSourcesWith(FAKE, FAKE2);

const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })));
});

class MemoryScheduleStore implements ScheduleStore {
  constructor(private value: StoredSchedule = { enabled: true }) {}
  async load(): Promise<StoredSchedule> { return { ...this.value }; }
  async save(value: StoredSchedule): Promise<void> { this.value = { ...value }; }
}

interface Timer { ms: number; run: () => void; cancelled: boolean }

const itemUrl = (type: string, key: string) => `https://${type}.example/item/${key}`;
const feedUrl = (type: string, id: string) => `https://${type}.example/feed/${id}`;

async function world(options: { retry?: { maxAttempts: number; delaysMs: number[] }; capture?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-core-agnostic-'));
  const jobsDirectory = await mkdtemp(path.join(tmpdir(), 'xr-core-agnostic-jobs-'));
  roots.push(root, jobsDirectory);
  const clock = { now: new Date('2026-10-15T04:00:00.000Z') };
  const now = () => clock.now;
  const timers: Timer[] = [];
  const manualTimers = timersAfter((ms, run) => {
    const timer: Timer = { ms, run, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  });
  const sources = { fake: new FakeSource('fake'), fake2: new FakeSource('fake2') };
  const gates = {
    fake: await PacingGate.open(FAKE.urlCollection.pacing!, { log: recordingLog(), now, timers: manualTimers, statePath: null }),
    fake2: await PacingGate.open(FAKE2.urlCollection.pacing!, { log: recordingLog(), now, timers: manualTimers, statePath: null }),
  };
  const plugins = [createFakePlugin(FAKE, sources.fake, gates.fake), createFakePlugin(FAKE2, sources.fake2, gates.fake2)];
  const indexed = new Set<string>();
  const search = {
    index: async (document: { id: string }) => { indexed.add(document.id); },
    remove: async (id: string) => { indexed.delete(id); },
  };
  const schedule = new MemoryScheduleStore();
  const build = async () => {
    const records = await openJobRecords(jobsDirectory, SOURCES, { log: recordingLog(), now });
    const store = records.jobs;
    const vault = memoryCatalogVault(new VaultFileWriter(root, SOURCES), { now });
    const recordEvent = vaultEventRecorder({ vaultPath: root, vaultId: 'vault-id' }, store);
    const documents: DocumentService = testDocumentService(vault, { search, recordEvent });
    const stores = { fake: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake', { now }), fake2: new JsonSubscriptionStore(new VaultFileWriter(root, SOURCES), 'fake2', { now }) };
    const jobs: JobManager = createJobManager({
      log: recordingLog(),
      sources: SOURCES,
      vaultPath: root, vaultId: 'vault-id', store, plugins, documents, now, timers: manualTimers,
      pacing: [gates.fake, gates.fake2],
      limits: { discovery: 1, capture: options.capture ?? 2 },
      retry: options.retry ?? { maxAttempts: 1, delaysMs: [MINUTE] },
    });
    let scheduler!: CollectionScheduler;
    const service = (type: 'fake' | 'fake2') => {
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
        recentTarget: () => undefined,
        onAutoPaused: () => undefined,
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
        loginRequired: () => !sources[type].signedIn,
        now,
      });
    };
    const services = { fake: service('fake'), fake2: service('fake2') };
    scheduler = new CollectionScheduler([services.fake, services.fake2], schedule, {
      log: recordingLog(),
      recordEvent,
      pause: new CollectionPause(),
      now,
      pollIntervalMs: 24 * 60 * MINUTE,
    });
    return { records, store, vault, documents, stores, jobs, services, scheduler };
  };
  let current = await build();
  const w = {
    root, jobsDirectory, clock, sources, gates, timers, indexed,
    get jobs() { return current.jobs; },
    get records() { return current.records; },
    get documents() { return current.documents; },
    get vault() { return current.vault; },
    get stores() { return current.stores; },
    get store() { return current.store; },
    get scheduler() { return current.scheduler; },
    service(type: 'fake' | 'fake2') { return current.services[type]; },
    advance(ms: number) { clock.now = new Date(clock.now.getTime() + ms); },
    fire() {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
    },
    async subscribe(type: 'fake' | 'fake2', id: string, settings: Partial<FakeSettings> = {}): Promise<JobView> {
      const added = await waitForJobSettled(current.jobs, (await current.services[type].add(feedUrl(type, id), settings)).job.id);
      expect(added.result).toMatchObject({ outcome: 'created' });
      return waitForJobSettled(current.jobs, createdSubscription(added).followUpJobId);
    },
    async subscription(type: 'fake' | 'fake2', id: string): Promise<SubscriptionRecord | undefined> {
      return (await current.stores[type].list()).find((record) => record.id === id);
    },
    async checkStatus(type: 'fake' | 'fake2', id: string) {
      return (await current.services[type].listSubscriptions()).find((entry) => entry.id === id)?.checkStatus;
    },
    async idle() {
      await current.scheduler.idle();
      await eventually(() => expect(current.jobs.isBusy()).toBe(false));
      (await current.jobs.hold())();
    },
    async restart() {
      await current.jobs.close();
      await current.records.close();
      current = await build();
      await current.jobs.resume();
    },
    async close() {
      await current.scheduler.close();
      await current.jobs.close();
      await current.records.close();
    },
  };
  return w;
}

const itemsOf = (job: JobView) => job.items!.map((item) => [item.sourceId, item.outcome === 'skipped' ? item.skipReason : item.outcome]);

describe('single items of a type the core does not name (P-T2)', () => {
  it('collects one item into its type\'s folder with the type\'s own frontmatter, and deduplicates a repeated request', async () => {
    const w = await world();
    const first = await w.jobs.submitItem('fake', itemUrl('fake', 'alpha-1'));
    const repeated = await w.jobs.submitItem('fake', itemUrl('fake', 'alpha-1'));
    expect(first.job.kind).toBe('fake.item');
    expect(repeated).toMatchObject({ deduplicated: true, job: { id: first.job.id } });
    expect(await waitForJobSettled(w.jobs, first.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created', documentId: 'fake:alpha-1' } });

    const again = await w.jobs.submitItem('fake', itemUrl('fake', 'alpha-1'));
    expect(await waitForJobSettled(w.jobs, again.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'existing', documentId: 'fake:alpha-1' } });
    expect(w.sources.fake.captures).toEqual(['alpha-1']);

    const file = path.join(w.root, 'documents/fake/alpha-1.md');
    const front = parse((await readFile(file, 'utf8')).split('\n---\n')[0]!.replace(/^---\n/u, '')) as Record<string, unknown>;
    expect(front).toMatchObject({
      type: 'Article', title: '單篇 alpha-1', resource: itemUrl('fake', 'alpha-1'),
      collector: { id: 'fake:alpha-1', source: 'fake', source_id: 'alpha-1', publisher: 'fake 作者', fake_detail: { rating: 7 } },
    });
    expect(front.collector).not.toHaveProperty('subtitle');
    const document = await w.documents.read('fake:alpha-1');
    expect(document).toMatchObject({ sourceType: 'fake', sourceId: 'alpha-1', type: 'Article', details: { rating: 7, note: null } });
    expect(w.indexed.has('fake:alpha-1')).toBe(true);
    await w.close();
  });

  it('keeps two types apart: the same key is two documents, and an address of one type is not the other\'s', async () => {
    const w = await world();
    const one = await w.jobs.submitItem('fake', itemUrl('fake', 'same-key'));
    const two = await w.jobs.submitItem('fake2', itemUrl('fake2', 'same-key'));
    expect(two.deduplicated).toBe(false);
    await waitForJobSettled(w.jobs, one.job.id);
    await waitForJobSettled(w.jobs, two.job.id);
    expect((await everyDocument(w.documents)).map((document) => document.id).sort()).toEqual(['fake2:same-key', 'fake:same-key']);
    expect(existsSync(path.join(w.root, 'documents/fake2/same-key.md'))).toBe(true);
    await expect(w.jobs.submitItem('fake', itemUrl('fake2', 'other'))).rejects.toMatchObject({ code: 'invalid_url' });
    await w.close();
  });
});

describe('subscriptions of a type the core does not name (P-T2)', () => {
  it('previews, subscribes and collects the newest items within the range at the first check', async () => {
    const w = await world();
    const keys = w.sources.fake.addFeed('news', w.clock.now, [1, 2, 3, 4, 5, 60]);
    const preview = await w.service('fake').preview(feedUrl('fake', 'news'));
    expect(preview).toEqual({
      type: 'fake', target: { id: 'news', title: 'fake 動態 news', url: feedUrl('fake', 'news') },
      subscription: null, settings: { ...FAKE_DEFAULTS, documentStatus: 'published' }, autoCollection: true,
    });

    const first = await w.subscribe('fake', 'news', { maxItems: 3 });
    expect(first).toMatchObject({ kind: 'fake.feed', state: 'completed', scope: { trigger: 'subscribe' }, source: { type: 'fake', id: 'news' } });
    expect(itemsOf(first)).toEqual([[keys[0], 'created'], [keys[1], 'created'], [keys[2], 'created']]);
    expect(await w.subscription('fake', 'news')).toMatchObject({ enabled: true, settings: { ...FAKE_DEFAULTS, maxItems: 3 } });
    expect(JSON.parse(await readFile(path.join(w.root, 'settings/fake-feeds.json'), 'utf8'))).toMatchObject({ version: 1, feeds: [{ id: 'news' }] });
    expect(await w.service('fake').preview(feedUrl('fake', 'news'))).toMatchObject({ subscription: { enabled: true, settings: { maxItems: 3 } } });
    expect((await w.documents.read(`fake:${keys[0]}`))).toMatchObject({ publisher: { id: 'news', name: 'fake 動態 news' }, details: { note: '來自 fake 動態 news' } });
    await w.close();
  });

  it('retries a transient failure automatically and leaves other failures to the next check', async () => {
    const w = await world({ retry: { maxAttempts: 3, delaysMs: [MINUTE] } });
    const [key] = w.sources.fake.addFeed('flaky', w.clock.now, [1]);
    w.sources.fake.fail(key!, new CollectorError('network_error', '連線中斷。'));
    const request = await w.jobs.submitItem('fake', itemUrl('fake', key!));
    await eventually(() => expect(w.jobs.get(request.job.id)).toMatchObject({ state: 'queued', retry: { attempts: 1, maxAttempts: 3 } }));
    w.fire();
    expect(await waitForJobSettled(w.jobs, request.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' }, retry: { attempts: 1 } });
    expect(w.sources.fake.captures).toEqual([key, key]);

    const [other] = w.sources.fake.addFeed('broken', w.clock.now, [1]);
    w.sources.fake.fail(other!, new CollectorError('capture_failed', '擷取失敗。'));
    const failed = await waitForJobSettled(w.jobs, (await w.jobs.submitItem('fake', itemUrl('fake', other!))).job.id);
    expect(failed).toMatchObject({ state: 'failed', error: { code: 'capture_failed' } });
    expect(failed.retry).toBeNull();
    await w.close();
  });

  it('holds only the requests of the group the source limited', async () => {
    const w = await world();
    const recorded = vi.spyOn(w.store, 'event');
    const events = () => recorded.mock.calls.map(([entry]) => entry.eventType);
    w.sources.fake.fail('limited-1', new CollectorError('rate_limited', '來源暫時限制連線。'));
    const limited = await w.jobs.submitItem('fake', itemUrl('fake', 'limited-1'));
    await eventually(() => expect(w.jobs.get(limited.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited' } }));
    expect(w.gates.fake.status()).toMatchObject({ state: 'cooldown' });
    expect(w.gates.fake2.status()).toMatchObject({ state: 'idle' });

    const held = await w.jobs.submitItem('fake', itemUrl('fake', 'waiting-1'));
    const other = await w.jobs.submitItem('fake2', itemUrl('fake2', 'free-1'));
    expect(await waitForJobSettled(w.jobs, other.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(w.jobs.get(held.job.id).state).toBe('queued');
    expect(w.sources.fake.captures).toEqual(['limited-1']);
    expect(events()).toContain('fake-net.rate_limited');

    w.advance(10 * MINUTE);
    w.fire();
    expect(await waitForJobSettled(w.jobs, limited.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(await waitForJobSettled(w.jobs, held.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(events()).toContain('fake-net.cooldown_ended');
    expect(events().some((event) => event.startsWith('fake2-net.'))).toBe(false);
    await w.close();
  });

  it('pauses and resumes a subscription', async () => {
    const w = await world();
    w.sources.fake.addFeed('rest', w.clock.now, [1]);
    await w.subscribe('fake', 'rest');
    const paused = await w.service('fake').setEnabled('rest', false);
    expect(paused).toMatchObject({ subscription: { id: 'rest', enabled: false }, submission: null });
    await expect(w.service('fake').startRun({ trigger: 'manual', subscriptionIds: ['rest'] })).rejects.toMatchObject({ code: 'subscription_paused' });
    w.sources.fake.feed('rest').items.unshift({ key: 'rest-back', title: '回來', publishedAt: w.clock.now.toISOString() });
    const resumed = await w.service('fake').setEnabled('rest', true);
    const check = await waitForJobSettled(w.jobs, resumed.submission!.job.id);
    expect(check).toMatchObject({ kind: 'fake.feed', scope: { trigger: 'resume' } });
    expect(itemsOf(check)).toEqual([['rest-back', 'created']]);
    await w.close();
  });

  it('removes a subscription with its documents into the trash; an item still capturing saves nothing and nothing of it reaches the trash', async () => {
    const w = await world();
    const keys = w.sources.fake.addFeed('leaving', w.clock.now, [1]);
    await w.subscribe('fake', 'leaving');
    w.sources.fake.feed('leaving').items.unshift({ key: 'leaving-late', title: '晚到', publishedAt: w.clock.now.toISOString() });
    w.sources.fake.held.add('leaving-late');
    w.advance(MINUTE);
    const [check] = await w.service('fake').startRun({ trigger: 'manual', subscriptionIds: ['leaving'] });
    await w.sources.fake.holds.reach(['leaving-late']);

    expect(await w.service('fake').remove('leaving', { documents: 'delete' })).toEqual({ documentsKept: 0, documentsDeleted: 1, documentsFailed: 0 });
    w.sources.fake.release('leaving-late');
    const done = await waitForJobSettled(w.jobs, check!.job.id);
    expect(done.items).toEqual([expect.objectContaining({ sourceId: 'leaving-late', skipReason: 'subscription_removed' })]);
    expect(await everyDocument(w.documents)).toEqual([]);
    expect(await w.stores.fake.list()).toEqual([]);
    expect((await w.documents.trash.list()).map((document) => document.id)).toEqual([`fake:${keys[0]}`]);
    expect(await readFile(path.join(w.root, '.trash', 'fake', `${keys[0]}.md`), 'utf8')).toContain('deleted_at: ');
    await w.close();
  });

  it('passes over a deleted item in later checks and collects it again on an explicit request', async () => {
    const w = await world();
    const [key] = w.sources.fake.addFeed('kept', w.clock.now, [1]);
    await w.subscribe('fake', 'kept');
    await w.documents.delete(`fake:${key}`);
    w.advance(MINUTE);
    const check = await waitForJobSettled(w.jobs, (await w.service('fake').startRun({ trigger: 'manual', subscriptionIds: ['kept'] }))[0]!.job.id);
    expect(itemsOf(check)).toEqual([]);
    expect(w.sources.fake.captures).toEqual([key]);

    const explicit = await waitForJobSettled(w.jobs, (await w.jobs.submitItem('fake', itemUrl('fake', key!))).job.id);
    expect(explicit).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(await w.documents.read(`fake:${key}`)).toMatchObject({ sourceType: 'fake', sourceId: key });
    await w.close();
  });

  it('keeps a job of a type no plugin provides as interrupted and warns instead of running it', async () => {
    const w = await world({ capture: 1 });
    w.sources.fake2.held.add('busy-1');
    await w.jobs.submitItem('fake2', itemUrl('fake2', 'busy-1'));
    await w.sources.fake2.holds.reach(['busy-1']);
    const job = await w.jobs.submitItem('fake2', itemUrl('fake2', 'orphan-1'));
    const closing = w.close();
    w.sources.fake2.release('busy-1');
    await closing;
    expect(w.sources.fake2.captures).toEqual(['busy-1']);

    const reopened = (await openJobRecords(w.jobsDirectory, SOURCES, { log: recordingLog(), now: () => w.clock.now })).jobs;
    const log = recordingLog();
    const remaining = new FakeSource('fake');
    const manager = createJobManager({
      log,
      sources: SOURCES,
      vaultPath: w.root, vaultId: 'vault-id', store: reopened, plugins: [createFakePlugin(FAKE, remaining)],
      documents: testDocumentService(memoryCatalogVault(new VaultFileWriter(w.root, SOURCES))),
    });
    await manager.resume();
    await eventually(() => expect(manager.isBusy()).toBe(false));
    expect(manager.get(job.job.id)).toMatchObject({ kind: 'fake2.item', state: 'interrupted' });
    expect(remaining.captures).toEqual([]);
    expect(w.sources.fake2.captures).toEqual(['busy-1']);
    expect(log.records).toEqual([expect.objectContaining({ level: 'warn', message: expect.stringContaining('fake2.item') })]);
    await manager.close();
  });
});

describe('the status of a subscription of a type the core does not name (P-T2)', () => {
  it('reports every check status, including a source that needs the user to sign in again', async () => {
    const w = await world({ capture: 1 });
    w.sources.fake.addFeed('status', w.clock.now, [1]);
    w.sources.fake.addFeed('other', w.clock.now, [1]);
    await w.subscribe('fake', 'status');
    await w.subscribe('fake', 'other');
    await w.scheduler.start();
    await w.scheduler.idle();
    expect(await w.checkStatus('fake', 'status')).toEqual({ state: 'scheduled', nextCheckAt: (await w.subscription('fake', 'status'))!.nextCheckAt });

    w.sources.fake.feed('status').items.unshift({ key: 'status-new', title: '新', publishedAt: w.clock.now.toISOString() });
    w.sources.fake.held.add('status-new');
    w.advance(MINUTE);
    await w.service('fake').startRun({ trigger: 'manual', subscriptionIds: ['status'] });
    await w.sources.fake.holds.reach(['status-new']);
    expect(await w.checkStatus('fake', 'status')).toEqual({ state: 'downloading', done: 0, total: 1 });
    w.sources.fake.release('status-new');
    await w.idle();

    w.sources.fake.listFailures.push(new CollectorError('rate_limited', '來源暫時限制連線。'));
    const [limited] = await w.service('fake').startRun({ trigger: 'manual', subscriptionIds: ['other'] });
    await eventually(() => expect(w.jobs.get(limited!.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited' } }));
    expect(await w.checkStatus('fake', 'other')).toEqual({ state: 'retrying', at: w.jobs.get(limited!.job.id).wait!.until, cause: { reason: 'rate_limited' } });
    w.advance(10 * MINUTE);
    w.fire();
    await waitForJobSettled(w.jobs, limited!.job.id);

    await w.service('fake').setEnabled('status', false);
    expect(await w.checkStatus('fake', 'status')).toEqual({ state: 'paused' });
    await w.service('fake').setEnabled('status', true);
    await w.idle();

    await w.scheduler.updateSchedule({ enabled: false });
    expect(await w.checkStatus('fake', 'status')).toEqual({ state: 'auto_check_off' });
    await w.scheduler.updateSchedule({ enabled: true });

    w.sources.fake.signedIn = false;
    expect(await w.checkStatus('fake', 'status')).toEqual({ state: 'login_required' });
    expect(await w.checkStatus('fake2', 'status')).toBeUndefined();
    w.sources.fake.signedIn = true;
    expect((await w.checkStatus('fake', 'status'))?.state).toBe('scheduled');
    await w.close();
  });
});

describe('exchanging a Vault that holds several source types (P-T2)', () => {
  afterEach(cleanUp);

  const at = (n: number) => `2030-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  const plugins = (): SourcePlugin[] => [
    ...youtubePlugins(), createFakePlugin(FAKE, new FakeSource('fake')), createFakePlugin(FAKE2, new FakeSource('fake2')),
  ];
  const document = (type: string, key: string): CapturedDocument => ({
    sourceType: type, key, sourceUrl: itemUrl(type, key), title: `${type} ${key}`, publisher: { id: null, name: `${type} 作者` },
    publishedAt: null, bodyMarkdown: `${key} 的內容。`, contentExtent: 'full', details: { rating: 3, note: null },
  });
  const feed = (type: string, id: string): SubscriptionRecord => ({
    id, title: `${type} 動態 ${id}`, url: feedUrl(type, id), enabled: true, addedAt: '2026-09-18T00:00:00.000Z', updatedAt: '2026-09-18T00:00:00.000Z',
    settings: { ...FAKE_DEFAULTS, documentStatus: 'published' }, nextCheckAt: '2099-01-01T00:00:00.000Z', lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null,
  });
  const items = async (root: string) => new Map([...await itemStates(SOURCES, registeredSource(await registeredFiles(root, SOURCES)))]
    .map(([key, state]) => [key, state.state === 'present' ? `present:${state.digest}` : `deleted:${state.at}`]));
  async function using<T>(machineOf: Machine, use: (workspace: VaultWorkspace) => Promise<T>): Promise<T> {
    const workspace = await open(machineOf, { sources: SOURCES, plugins: plugins() }, false);
    try { return await use(workspace); } finally { await workspace.close(); }
  }
  async function exportFrom(machineOf: Machine, name: string): Promise<string> {
    await mkdir(machineOf.exports, { recursive: true });
    return using(machineOf, (workspace) => exportFile(workspace, path.join(machineOf.exports, `${name}.zip`)));
  }

  it('exports, compares, merges and replaces documents and subscriptions of every type beside YouTube\'s', async () => {
    const root = await temp();
    const a = await machine('A', root);
    const b = await machine('B', root);
    await seed(a.vault);
    await memoryCatalogVault(new VaultFileWriter(a.vault, SOURCES)).add(document('fake', 'shared-1'));
    await memoryCatalogVault(new VaultFileWriter(a.vault, SOURCES)).add(document('fake2', 'shared-2'));
    await new JsonSubscriptionStore(new VaultFileWriter(a.vault, SOURCES), 'fake').add(feed('fake', 'news'));
    const first = await exportFrom(a, 'a-1');
    const created = await importNewVault({ log: recordingLog(), sources: SOURCES, packageFile: first, folder: b.vault, createdBy: 'XR Collector test' });
    await new VaultSelection(b.profile).write(created);
    expect(await items(b.vault)).toEqual(await items(a.vault));

    await memoryCatalogVault(new VaultFileWriter(b.vault, SOURCES), { now: () => new Date(at(1)) }).add(document('fake', 'b-only'));
    await testDocumentService(memoryCatalogVault(new VaultFileWriter(b.vault, SOURCES), { now: () => new Date(at(1)) })).delete('fake2:shared-2');
    await new JsonSubscriptionStore(new VaultFileWriter(b.vault, SOURCES), 'fake2', { now: () => new Date(at(1)) }).add(feed('fake2', 'b-feed'));
    const file = await exportFrom(b, 'b-1');
    const replacing = await machine('A-replace', root);
    await cp(a.vault, replacing.vault, { recursive: true });

    await using(a, async (workspace) => {
      const { preview, status } = await importFile(workspace, file);
      expect(preview).toMatchObject({
        merge: { documents: { added: 1, updated: 0, removed: 1 }, subscriptions: { added: 1, updated: 0, removed: 0 } },
        localNewer: 0,
      });
      expect(status).toMatchObject({ state: 'completed', operation: 'import' });
      expect((await everyDocument(workspace.documents)).map((entry) => entry.id).sort()).toEqual(['fake:b-only', 'fake:shared-1', 'youtube:dQw4w9WgXcQ']);
      expect((await workspace.subscriptions.of('youtube')!.list()).map((row) => row.id)).toEqual(['UC123']);
      expect((await workspace.subscriptions.of('fake')!.list()).map((row) => row.id)).toEqual(['news']);
      expect((await workspace.subscriptions.of('fake2')!.list()).map((row) => row.id)).toEqual(['b-feed']);
    });
    expect(await items(a.vault)).toEqual(await items(b.vault));
    expect(existsSync(path.join(a.vault, 'settings/fake2-feeds.json'))).toBe(true);

    await using(replacing, async (workspace) => { await importFile(workspace, file, 'replace'); });
    expect(await items(replacing.vault)).toEqual(await items(b.vault));
  });

  it('carries failed items of a subscription through export, merge, replace and a Vault made from a package (N69-T8)', async () => {
    const root = await temp();
    const a = await machine('A', root);
    const b = await machine('B', root);
    await seed(a.vault);
    const failed = (key: string, attempts: number) => ({ key, title: key, attempts, errorCode: 'no_subtitles', failedAt: at(1), skipped: attempts >= 3, url: null });
    await new JsonSubscriptionStore(new VaultFileWriter(a.vault, SOURCES), 'fake').add({ ...feed('fake', 'news'), failures: [failed('news-a', 1)] });
    const first = await exportFrom(a, 'a-1');
    const created = await importNewVault({ log: recordingLog(), sources: SOURCES, packageFile: first, folder: b.vault, createdBy: 'XR Collector test' });
    await new VaultSelection(b.profile).write(created);
    const failuresIn = async (vault: string, type: string, id: string) =>
      (await new JsonSubscriptionStore(new VaultFileWriter(vault, SOURCES), type).list()).find((row) => row.id === id)?.failures;
    expect(await failuresIn(b.vault, 'fake', 'news')).toEqual([failed('news-a', 1)]);

    const later = new JsonSubscriptionStore(new VaultFileWriter(b.vault, SOURCES), 'fake', { now: () => new Date(at(2)) });
    await later.update('news', { title: '新名稱', failures: [failed('news-b', 3)] });
    await new JsonSubscriptionStore(new VaultFileWriter(b.vault, SOURCES), 'fake2', { now: () => new Date(at(2)) }).add({ ...feed('fake2', 'b-feed'), failures: [failed('b-1', 2)] });
    const file = await exportFrom(b, 'b-1');
    const replacing = await machine('A-replace', root);
    await cp(a.vault, replacing.vault, { recursive: true });

    await using(a, async (workspace) => { await importFile(workspace, file); });
    const merged = (await new JsonSubscriptionStore(new VaultFileWriter(a.vault, SOURCES), 'fake').list()).find((row) => row.id === 'news')!;
    expect(merged).toMatchObject({ title: '新名稱', failures: [failed('news-a', 1)] });
    expect(await failuresIn(a.vault, 'fake2', 'b-feed')).toEqual([failed('b-1', 2)]);

    await using(replacing, async (workspace) => { await importFile(workspace, file, 'replace'); });
    expect((await new JsonSubscriptionStore(new VaultFileWriter(replacing.vault, SOURCES), 'fake').list()).find((row) => row.id === 'news'))
      .toMatchObject({ title: '新名稱', failures: [failed('news-a', 1)] });
    expect(await failuresIn(replacing.vault, 'fake2', 'b-feed')).toEqual([failed('b-1', 2)]);
  });

  it('derives a subscription\'s sign-in status from its plugin when the workspace assembles it', async () => {
    const root = await temp();
    const a = await machine('A', root);
    await seed(a.vault);
    await new JsonSubscriptionStore(new VaultFileWriter(a.vault, SOURCES), 'fake').add(feed('fake', 'news'));
    const source = new FakeSource('fake');
    const workspace = await open(a, { sources: SOURCES, plugins: [...youtubePlugins(), createFakePlugin(FAKE, source), createFakePlugin(FAKE2, new FakeSource('fake2'))] }, false);
    try {
      const status = async () => (await workspace.subscriptions.of('fake')!.listSubscriptions()).find((entry) => entry.id === 'news')?.checkStatus.state;
      expect(await status()).not.toBe('login_required');
      source.signedIn = false;
      expect(await status()).toBe('login_required');
      expect((await workspace.subscriptions.of('youtube')!.listSubscriptions()).map((entry) => entry.checkStatus.state)).not.toContain('login_required');
      source.signedIn = true;
      expect(await status()).not.toBe('login_required');
    } finally {
      await workspace.close();
    }
  });
});

describe('failed items of a type the core does not name (N69-T5–T7)', () => {
  const failure = (code: string) => new CollectorError(code, `${code}（測試）`);
  const check = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
    w.advance(MINUTE);
    const [submission] = await w.service('fake').startRun({ trigger: 'manual', subscriptionIds: [id] });
    return waitForJobSettled(w.jobs, submission!.job.id);
  };
  const failuresOf = async (w: Awaited<ReturnType<typeof world>>, id: string) =>
    [...(await w.subscription('fake', id))?.failures ?? []].sort((left, right) => left.key.localeCompare(right.key));

  it('lists running, queued and failed work for the jobs page, in the order it starts (N69-T5)', async () => {
    const w = await world({ capture: 1, retry: { maxAttempts: 3, delaysMs: [MINUTE] } });
    w.sources.fake2.fail('retry-1', failure('network_error'));
    const retrying = await w.jobs.submitItem('fake2', itemUrl('fake2', 'retry-1'));
    await eventually(() => expect(w.jobs.get(retrying.job.id)).toMatchObject({ retry: { attempts: 1 } }));
    w.sources.fake.addFeed('busy', w.clock.now, [1, 2, 3]);
    w.sources.fake.held.add('busy-00');
    const subscribed = await w.service('fake').add(feedUrl('fake', 'busy'));
    const check = createdSubscription(await waitForJobSettled(w.jobs, subscribed.job.id)).followUpJobId;
    await w.sources.fake.holds.reach(['busy-00']);
    const named = await w.jobs.submitItem('fake', itemUrl('fake', 'single-1'));
    w.sources.fake.fail('gone-1', failure('video_unavailable'));
    const failedOne = await w.jobs.submitItem('fake', itemUrl('fake', 'gone-1'));

    let overview = await w.jobs.overview();
    expect(overview.running.map((entry) => [entry.jobId, entry.role, entry.status.state])).toEqual(expect.arrayContaining([
      [check, 'check', 'downloading'], [retrying.job.id, 'item', 'retrying'],
    ]));
    expect(overview.running).toHaveLength(2);
    expect(overview.running.find((entry) => entry.jobId === check)).toMatchObject({ title: 'fake 動態 busy', progress: { done: 0, total: 3 } });
    expect(overview.queued.map((entry) => [entry.jobId, entry.role, entry.title, entry.status.state])).toEqual([
      [named.job.id, 'item', null, 'queued'], [failedOne.job.id, 'item', null, 'queued'],
    ]);
    const retryingEntry = overview.running.find((entry) => entry.jobId === retrying.job.id);
    expect(retryingEntry).toMatchObject({
      url: itemUrl('fake2', 'retry-1'), status: { cause: { reason: 'failed', error: { code: 'network_error' }, attempt: 2, maxAttempts: 3 } },
    });
    expect(overview.failed).toEqual([]);

    w.sources.fake.release('busy-00');
    await eventually(async () => expect((await w.jobs.overview()).failed.map((entry) => entry.jobId)).toEqual([failedOne.job.id]));
    w.fire();
    await w.idle();
    overview = await w.jobs.overview();
    expect(overview).toMatchObject({ running: [], queued: [] });
    expect(overview.failed).toEqual([expect.objectContaining({
      jobId: failedOne.job.id, role: 'item', type: 'fake', error: { code: 'video_unavailable', message: expect.any(String) }, failedAt: expect.any(String),
    })]);
    expect(w.jobs.get(named.job.id).source).toMatchObject({ title: '單篇 single-1', publisher: 'fake 作者' });
    expect(w.jobs.summary(new Date(0).toISOString())).toMatchObject({ active: 0, failed: 1 });
    await w.close();
  });

  it('keeps a failed single item until a retry succeeds, the user removes it, the item has a document or 7 days pass (N69-T6)', async () => {
    const w = await world();
    const failed = async (key: string, code = 'no_subtitles') => {
      w.sources.fake.fail(key, failure(code));
      return waitForJobSettled(w.jobs, (await w.jobs.submitItem('fake', itemUrl('fake', key))).job.id);
    };
    const listed = async () => (await w.jobs.overview()).failed.map((entry) => entry.url);

    const retried = await failed('retry-1');
    w.sources.fake.fail('retry-1', failure('no_subtitles'));
    const again = await waitForJobSettled(w.jobs, (await w.jobs.retry(retried.id)).job.id);
    expect((await w.jobs.overview()).failed.map((entry) => entry.jobId)).toEqual([again.id]);
    expect(await waitForJobSettled(w.jobs, (await w.jobs.retry(again.id)).job.id)).toMatchObject({ state: 'completed' });
    expect(await listed()).toEqual([]);

    const removed = await failed('remove-1');
    await expect(w.jobs.dismiss(again.id)).rejects.toMatchObject({ code: 'job_not_dismissable' });
    expect((await w.jobs.dismiss(removed.id)).dismissedAt).toBe(w.clock.now.toISOString());
    expect(await listed()).toEqual([]);
    await expect(w.jobs.dismiss(removed.id)).rejects.toMatchObject({ code: 'job_not_dismissable' });

    w.sources.fake.addFeed('later', w.clock.now, [1]);
    const [inFeed] = w.sources.fake.feed('later').items.map((item) => item.key);
    await failed(inFeed!);
    expect((await w.jobs.overview()).failed).toHaveLength(1);
    await w.subscribe('fake', 'later');
    expect(await listed()).toEqual([]);

    const old = await failed('old-1');
    w.advance(7 * DAY - MINUTE);
    expect((await w.jobs.overview()).failed.map((entry) => entry.jobId)).toEqual([old.id]);
    w.advance(2 * MINUTE);
    expect(await listed()).toEqual([]);
    await w.restart();
    expect(await listed()).toEqual([]);
    await w.close();
  });

  it('builds the collection record from documents, failures and activity check summaries, newest first, a check before the items of the same instant since it ends after them (N69-T7)', async () => {
    const { collectionRecord, COLLECTION_LIMIT } = await import('../../../src/domain/sources/source-catalog.js');
    const w = await world();
    const [failing, gone, ok] = w.sources.fake.addFeed('r', w.clock.now, [1, 2, 3]);
    w.sources.fake.fail(failing!, failure('no_subtitles'), failure('no_subtitles'));
    w.sources.fake.fail(gone!, failure('video_unavailable'));
    await w.subscribe('fake', 'r');
    const empty = await check(w, 'r');
    await w.service('fake').setEnabled('r', false);
    const failures = await w.service('fake').itemFailures('r');
    const documents = (await everyDocument(w.documents)).filter((document) => document.publisher?.id === 'r');
    const page = await w.records.views.summary(
      { view: 'summary', sourceType: 'fake', subscriptionId: 'r', limit: 30 },
      { vaultPath: w.root, vaultId: 'vault-id' },
    );
    const summaries = page.entries.filter((entry) => entry.kind === 'check');
    const record = collectionRecord(SOURCES, 'fake', failures, documents, summaries);
    expect(record.map((entry) => entry.kind === 'check' ? `check:${entry.created}/${entry.failed}` : `${entry.kind}:${'key' in entry ? entry.key : undefined}`)).toEqual([
      'check:0/1', `failed:${failing}`, 'check:1/2', `collected:${ok}`, `skipped:${gone}`,
    ]);
    expect(record.find((entry) => entry.kind === 'failed')).toMatchObject({ reason: '沒有內文', attempts: 2, maxAttempts: 3, url: itemUrl('fake', failing!) });
    expect(record.find((entry) => entry.kind === 'skipped')).toMatchObject({ reason: '文章不存在', skippedBy: 'failure' });
    expect(empty.result?.outcome).toBe('partial');
    expect(COLLECTION_LIMIT).toBe(30);
    await w.close();
  });
});
