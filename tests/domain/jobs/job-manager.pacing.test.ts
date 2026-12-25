// Broken, jobs reach YouTube during a cooldown, or fail and stall while waiting one out.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PacingGate } from '../../../src/domain/pacing/pacing-gate.js';
import { YOUTUBE_PACING } from '../../../src/domain/sources/youtube/server.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import type { DocumentVault } from '../../../src/shared/documents/document-vault.js';
import { EMPTY_TRASH, MemoryListing, unusedVaultWrite } from '../../support/document-vault-stubs.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { DocumentSummary, SavedDocument } from '../../../src/shared/documents/document-types.js';
import type { JobManager } from '../../../src/domain/jobs/job-manager.js';
import { createJobManager } from '../../support/job-manager.js';
import type { JobStore } from '../../../src/domain/jobs/job-store.js';
import { openJobRecords, type JobRecords } from '../../../src/app/runtime/job-records.js';
import type {
  CaptureOptions,
  DiscoveredYouTubeVideo,
  ListingPage,
  RequestOptions,
  ResolvedYouTubeChannel,
  YouTubeSource,
  CapturedTranscript,
} from '../../../src/domain/sources/youtube/adapter.js';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import { readEventFiles } from '../../support/event-files.js';
import type {
  YouTubeVideoRef,
} from '../../../src/domain/sources/youtube/url.js';
import { youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import type { CapturedDocument, SubscriptionTarget } from '../../../src/shared/sources/source-contract.js';
import type { DocumentKey } from '../../../src/shared/documents/document-types.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { HeldCaptures } from '../../support/held-captures.js';
import { transcriptOf } from '../../support/youtube-documents.js';
import { eventually } from '../../support/wait.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { timersAfter } from '../../support/timers.js';
import { recordingLog } from '../../support/log.js';

const VAULT = '/vaults/pacing';
const VAULT_ID = 'vault-id';
const T0 = Date.parse('2026-10-15T06:00:00.000Z');
const MINUTE = 60_000;
const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const limited = () => new CollectorError('rate_limited', 'YouTube 暫時限制連線。', { detail: 'ERROR: HTTP Error 429: Too Many Requests' });
const network = () => new CollectorError('network_error', '無法連線到 YouTube，請稍後再試。');

class MemoryVault extends MemoryListing implements DocumentVault {
  readonly sources = PRODUCT_SOURCES;
  readonly documents = new Map<string, SavedDocument>();
  async getByKey({ sourceId }: DocumentKey) { return this.documents.get(sourceId) ?? null; }
  async add(item: CapturedDocument) {
    const capture = transcriptOf(item);
    const document: SavedDocument = {
      id: `youtube:${capture.videoId}`, type: 'Transcript', title: capture.title, sourceUrl: capture.sourceUrl,
      sourceType: 'youtube', sourceId: capture.videoId, publisher: { id: capture.channelId, name: capture.channelTitle },
      publishedAt: null, collectedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), revision: 'rev-test', status: 'published', contentExtent: 'full',
      details: { languageCode: capture.languageCode, languageName: null, subtitleKind: 'automatic' }, bodyMarkdown: capture.bodyMarkdown,
    };
    this.documents.set(capture.videoId, document);
    return document;
  }
  protected held() { return this.documents.values(); }
  async read(id: string) { return [...this.documents.values()].find((document) => document.id === id) ?? null; }
  readonly writeEdit = unusedVaultWrite;
  readonly trash = EMPTY_TRASH;
  readonly now = () => new Date();
}

interface Timer { at: number; callback: () => void; cancelled: boolean }

class GatedSource implements YouTubeSource {
  readonly requests: string[] = [];
  readonly failures = new Map<string, CollectorError[]>();
  readonly channelVideos = new Map<string, DiscoveredYouTubeVideo[]>();
  holdNext = false;
  readonly holds = new HeldCaptures();

  constructor(private readonly gate: PacingGate) {}

  releaseHeld(): void { for (const name of this.holds.running()) this.holds.release(name); }

  private request<T>(name: string, answer: () => T, options: RequestOptions = {}): Promise<T> {
    return this.gate.run(options.priority ?? 'background', async () => {
      this.requests.push(name);
      if (this.holdNext) {
        this.holdNext = false;
        await this.holds.hold(name);
      }
      const failure = this.failures.get(name)?.shift();
      if (failure) throw failure;
      return answer();
    }, options.signal);
  }

  resolveChannel(url: string, options?: RequestOptions): Promise<ResolvedYouTubeChannel> {
    return this.request(`resolve:${url}`, () => ({ id: 'UCpacingpacingpacingpaci', title: '節奏頻道', url }), options);
  }

  discover(channel: SubscriptionTarget, page: ListingPage, options?: RequestOptions): Promise<DiscoveredYouTubeVideo[]> {
    return this.request(`list:${channel.id}`, () => (this.channelVideos.get(channel.id) ?? []).slice(page.offset, page.offset + page.limit), options);
  }

  async capture(video: YouTubeVideoRef, options: CaptureOptions = {}): Promise<CapturedTranscript> {
    const request = { signal: options.signal } as RequestOptions;
    await this.request(`info:${video.videoId}`, () => undefined, request);
    await this.request(`subtitles:${video.videoId}`, () => undefined, request);
    return {
      videoId: video.videoId, sourceUrl: video.canonicalUrl, title: `影片 ${video.videoId}`, channelId: null, channelTitle: '頻道',
      publishedAt: null, languageCode: 'en-orig', languageName: null, subtitleKind: 'automatic', bodyMarkdown: 'Body.',
    };
  }
}

const directories: string[] = [];
const processes: Array<{ gate: PacingGate; manager: JobManager; store: JobStore; records: JobRecords }> = [];
afterEach(async () => {
  for (const running of processes.splice(0)) {
    await running.manager.close().catch(() => undefined);
    await running.records.close().catch(() => undefined);
    await running.gate.close();
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function world(options: { waitMs?: number } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-youtube-pacing-'));
  directories.push(directory);
  let now = T0;
  const timers: Timer[] = [];
  const clock = () => new Date(now);
  const manualTimers = timersAfter((ms, callback) => {
    const timer = { at: now + ms, callback, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  });
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      due.cancelled = true;
      due.callback();
    }
    now = target;
  };
  const advanceUntil = async (ms: number, done: () => boolean) => {
    const target = now + ms;
    while (!done()) {
      await eventually(() => expect(done() || timers.some((timer) => !timer.cancelled && timer.at <= target)).toBe(true));
      if (done()) break;
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0]!;
      now = Math.max(now, due.at);
      due.cancelled = true;
      due.callback();
    }
    now = Math.max(now, target);
  };
  const vault = new MemoryVault();
  const subs = new SubscriptionRecorder();
  const statePath = path.join(directory, 'youtube-pacing.json');
  const jobsPath = path.join(directory, 'jobs');
  let sequence = 0;
  const wait = options.waitMs ?? 0;

  const boot = async () => {
    const gate = await PacingGate.open(YOUTUBE_PACING, { log: recordingLog(), statePath, now: clock, random: () => 0, timers: manualTimers, waitRangeMs: { min: wait, max: wait } });
    const records = await openJobRecords(jobsPath, PRODUCT_SOURCES, { log: recordingLog(), now: clock });
    const store = records.jobs;
    const source = new GatedSource(gate);
    const plugins = [youtubePlugin(source)];
    const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
    const manager = createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: VAULT, vaultId: VAULT_ID, store, plugins, documents,
      now: clock, timers: manualTimers, createId: () => `job-${++sequence}`, pacing: [gate],
    });
    subs.attach(manager, { plugins, documents, now: clock });
    processes.push({ gate, store, records, manager });
    return { gate, store, records, source, manager };
  };
  const events = async () => {
    for (const { records } of processes) await records.activity.flush();
    return (await readEventFiles(jobsPath)).filter((event) => event.vaultPath === VAULT);
  };
  return { boot, advance, advanceUntil, clock: () => now, vault, subs, events };
}

describe('jobs during a YouTube cooldown (P-T5)', () => {
  it('waits for the cooldown without spending an attempt and then completes by itself', async () => {
    const w = await world();
    const p = await w.boot();
    p.source.failures.set('info:aaaaaaaaaaa', [limited()]);
    const first = await p.manager.submitItem('youtube', watchUrl('aaaaaaaaaaa'));
    const until = new Date(T0 + 5 * MINUTE).toISOString();
    await eventually(() => expect(p.manager.get(first.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } }));
    expect(p.manager.get(first.job.id).retry).toBeNull();
    expect(p.gate.status()).toMatchObject({ state: 'cooldown', cooldownUntil: until, level: 1 });

    const second = await p.manager.submitItem('youtube', watchUrl('bbbbbbbbbbb'));
    w.advance(5 * MINUTE - 1);
    expect(p.source.requests).toEqual(['info:aaaaaaaaaaa']);
    expect(p.manager.get(second.job.id).state).toBe('queued');

    w.advance(1);
    const done = await p.manager.whenSettled(first.job.id);
    expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(done.wait).toBeNull();
    expect(done.retry).toBeNull();
    expect(await p.manager.whenSettled(second.job.id)).toMatchObject({ state: 'completed' });
    expect(p.source.requests).toEqual([
      'info:aaaaaaaaaaa', 'info:aaaaaaaaaaa', 'subtitles:aaaaaaaaaaa', 'info:bbbbbbbbbbb', 'subtitles:bbbbbbbbbbb',
    ]);
    expect(p.gate.status().level).toBe(0);

    await p.store.flush();
    const events = await w.events();
    expect(events.find((event) => event.eventType === 'youtube.rate_limited')).toMatchObject({
      severity: 'warning', jobId: null, until, level: 1, detail: 'ERROR: HTTP Error 429: Too Many Requests',
    });
    expect(events.find((event) => event.eventType === 'job.deferred')).toMatchObject({ jobId: first.job.id, until });
    expect(events.some((event) => event.eventType === 'youtube.cooldown_ended')).toBe(true);
    expect(events.some((event) => event.eventType === 'job.retry_scheduled' || event.eventType === 'job.failed')).toBe(false);
  });

  it('shows the wait on every queued job and on jobs accepted during the cooldown', async () => {
    const w = await world();
    const p = await w.boot();
    p.source.failures.set('info:jjjjjjjjjjj', [limited()]);
    const limitedJob = await p.manager.submitItem('youtube', watchUrl('jjjjjjjjjjj'));
    const queuedJob = await p.manager.submitItem('youtube', watchUrl('kkkkkkkkkkk'));
    const until = new Date(T0 + 5 * MINUTE).toISOString();
    await eventually(() => expect(p.manager.get(limitedJob.job.id).wait).not.toBeNull());
    expect(p.manager.get(queuedJob.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } });
    const lateJob = await p.manager.submitItem('youtube', watchUrl('lllllllllll'));
    expect(p.manager.get(lateJob.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } });
    expect(p.source.requests).toEqual(['info:jjjjjjjjjjj']);

    w.advance(5 * MINUTE);
    for (const id of [limitedJob.job.id, queuedJob.job.id, lateJob.job.id]) {
      const done = await p.manager.whenSettled(id);
      expect(done).toMatchObject({ state: 'completed' });
      expect(done.wait).toBeNull();
    }
    p.source.holdNext = true;
    const after = await p.manager.submitItem('youtube', watchUrl('mmmmmmmmmmm'));
    expect(p.manager.get(after.job.id).wait).toBeNull();
    await p.source.holds.count(1);
    p.source.releaseHeld();
  });

  it('shows the wait on the channel item and resumes a channel check after the cooldown', async () => {
    const w = await world();
    const p = await w.boot();
    const channel = w.subs.add('youtube', {
      id: 'UCpacingpacingpacingpaci', title: '節奏頻道', url: 'https://www.youtube.com/channel/UCpacingpacingpacingpaci/videos',
    }, { settings: { ...DEFAULT_POLICY } });
    p.source.channelVideos.set(channel.id, [{ id: 'ccccccccccc', title: '影片', url: watchUrl('ccccccccccc'), publishedAt: null, upcoming: false }]);
    p.source.failures.set('subtitles:ccccccccccc', [limited()]);
    const accepted = await w.subs.submitCheck('youtube', channel, 'manual');
    const until = new Date(T0 + 5 * MINUTE).toISOString();
    await eventually(() => expect(p.manager.get(accepted.job.id).items![0]).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } }));
    w.advance(5 * MINUTE);
    const done = await p.manager.whenSettled(accepted.job.id);
    expect(done).toMatchObject({ state: 'completed', progress: { created: 1 } });
    expect(done.items![0]!.wait).toBeNull();
    expect(w.subs.get('youtube', channel.id)?.failures).toBeUndefined();
    expect(w.vault.documents.has('ccccccccccc')).toBe(true);
  });

  it('defers a channel check limited while listing, and keeps network errors at three attempts', async () => {
    const w = await world();
    const p = await w.boot();
    const channel = w.subs.add('youtube', {
      id: 'UCpacingpacingpacingpaci', title: '節奏頻道', url: 'https://www.youtube.com/channel/UCpacingpacingpacingpaci/videos',
    }, { settings: { ...DEFAULT_POLICY } });
    p.source.failures.set(`list:${channel.id}`, [limited()]);
    const check = await w.subs.submitCheck('youtube', channel, 'manual');
    await eventually(() => expect(p.manager.get(check.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited' } }));
    w.advance(5 * MINUTE);
    expect(await p.manager.whenSettled(check.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });

    p.source.failures.set('info:ddddddddddd', [network(), network(), network()]);
    const failing = await p.manager.submitItem('youtube', watchUrl('ddddddddddd'));
    await w.advanceUntil(10 * MINUTE, () => p.manager.get(failing.job.id).state === 'failed');
    expect(await p.manager.whenSettled(failing.job.id)).toMatchObject({
      state: 'failed', error: { code: 'network_error' }, retry: { attempts: 3, maxAttempts: 3 },
    });
  });

  it('fails a deterministic error at once', async () => {
    const w = await world();
    const p = await w.boot();
    p.source.failures.set('info:eeeeeeeeeee', [new CollectorError('no_subtitles', '這支影片沒有可取得的既有字幕。')]);
    const job = await p.manager.submitItem('youtube', watchUrl('eeeeeeeeeee'));
    expect(await p.manager.whenSettled(job.job.id)).toMatchObject({ state: 'failed', error: { code: 'no_subtitles' } });
    expect(p.source.requests).toEqual(['info:eeeeeeeeeee']);
  });

  it('holds and closes at once during a cooldown', async () => {
    const w = await world();
    const p = await w.boot();
    p.source.failures.set('info:fffffffffff', [limited()]);
    const job = await p.manager.submitItem('youtube', watchUrl('fffffffffff'));
    await eventually(() => expect(p.manager.get(job.job.id).wait).not.toBeNull());
    const release = await p.manager.hold();
    release();
    await p.manager.close();
    await p.store.flush();
    expect(p.store.get(job.job.id)).toMatchObject({ state: 'interrupted', wait: { reason: 'rate_limited' } });
  });

  it('returns a step waiting for its YouTube turn to the queue when a hold starts', async () => {
    const w = await world({ waitMs: 8_000 });
    const p = await w.boot();
    p.source.holdNext = true;
    const first = await p.manager.submitItem('youtube', watchUrl('ggggggggggg'));
    await p.source.holds.count(1);
    p.source.releaseHeld();
    await eventually(() => expect(p.gate.status().state).toBe('waiting'));
    expect(p.source.requests).toEqual(['info:ggggggggggg']);
    const release = await p.manager.hold();
    expect(p.manager.get(first.job.id)).toMatchObject({ state: 'queued' });
    expect(p.manager.get(first.job.id).retry).toBeNull();
    release();
    await w.advanceUntil(60_000, () => p.manager.get(first.job.id).state === 'completed');
    expect(await p.manager.whenSettled(first.job.id)).toMatchObject({ state: 'completed' });
  });
});

describe('cooldown across restarts (P-T6)', () => {
  it('keeps waiting jobs behind the cooldown after a restart', async () => {
    const w = await world();
    const first = await w.boot();
    first.source.failures.set('info:hhhhhhhhhhh', [limited()]);
    const job = await first.manager.submitItem('youtube', watchUrl('hhhhhhhhhhh'));
    await eventually(() => expect(first.manager.get(job.job.id).wait).not.toBeNull());
    await first.gate.close();
    await first.manager.close();
    await first.records.close();

    w.advance(2 * MINUTE);
    const second = await w.boot();
    expect(second.gate.status()).toMatchObject({ state: 'cooldown', level: 1 });
    await second.manager.resume();
    await eventually(() => expect(second.manager.get(job.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until: new Date(T0 + 5 * MINUTE).toISOString() } }));
    expect(second.source.requests).toEqual([]);
    w.advance(3 * MINUTE);
    expect(await second.manager.whenSettled(job.job.id)).toMatchObject({ state: 'completed' });
    await second.manager.close();
    await second.records.close();
  });

  it('continues at once when the cooldown ended while the service was stopped', async () => {
    const w = await world();
    const first = await w.boot();
    first.source.failures.set('info:iiiiiiiiiii', [limited()]);
    const job = await first.manager.submitItem('youtube', watchUrl('iiiiiiiiiii'));
    await eventually(() => expect(first.manager.get(job.job.id).wait).not.toBeNull());
    await first.gate.close();
    await first.manager.close();
    await first.records.close();

    w.advance(6 * MINUTE);
    const second = await w.boot();
    expect(second.gate.status().state).toBe('idle');
    await second.manager.resume();
    const done = await second.manager.whenSettled(job.job.id);
    expect(done).toMatchObject({ state: 'completed' });
    expect(done.wait).toBeNull();
    await second.manager.close();
    await second.records.close();
  });
});
