// Broken, jobs reach YouTube during a cooldown, or fail and stall while waiting one out.
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openJobRecords, type JobRecords } from '../../../src/app/runtime/job-records.js';
import { PacingGate } from '../../../src/domain/pacing/pacing-gate.js';
import type {
  CaptureOptions,
  CapturedTranscript,
  DiscoveredYouTubeVideo,
  ListingPage,
  RequestOptions,
  ResolvedYouTubeChannel,
  YouTubeSource,
} from '../../../src/domain/sources/youtube/adapter.js';
import { YOUTUBE_PACING, youtubePlugin } from '../../../src/domain/sources/youtube/server.js';
import { DEFAULT_POLICY } from '../../../src/domain/sources/youtube/settings.js';
import type { YouTubeVideoRef } from '../../../src/domain/sources/youtube/url.js';
import { DocumentService } from '../../../src/domain/vault/documents/document-service.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import type { SubscriptionTarget } from '../../../src/shared/sources/source-contract.js';
import { readEventFiles } from '../../support/event-files.js';
import { HeldCaptures } from '../../support/held-captures.js';
import { TestResources, createManualClock, subscribeYouTube, waitForJobSettled, watchUrl } from '../../support/job-harness.js';
import { createJobManager } from '../../support/job-manager.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { SubscriptionRecorder } from '../../support/subscription-recorder.js';
import { MemoryDocuments } from '../../support/synthetic-youtube.js';
import { eventually } from '../../support/wait.js';

const VAULT = '/vaults/pacing';
const VAULT_ID = 'vault-id';
const T0 = Date.parse('2026-10-15T06:00:00.000Z');
const MINUTE = 60_000;
const limited = () => new CollectorError('rate_limited', 'YouTube 暫時限制連線。', { detail: 'ERROR: HTTP Error 429: Too Many Requests' });
const resources = new TestResources();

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
      videoId: video.videoId,
      sourceUrl: video.canonicalUrl,
      title: `影片 ${video.videoId}`,
      channelId: null,
      channelTitle: '頻道',
      publishedAt: null,
      languageCode: 'en-orig',
      languageName: null,
      subtitleKind: 'automatic',
      bodyMarkdown: 'Body.',
    };
  }
}

afterEach(async () => {
  await resources.dispose();
});

async function world(options: { disk?: boolean; waitMs?: number } = {}) {
  const directory = options.disk ? await resources.tempDir('xr-youtube-pacing-') : null;
  const clock = createManualClock(T0);
  const vault = new MemoryDocuments(clock.now);
  const subs = new SubscriptionRecorder();
  const statePath = directory ? path.join(directory, 'youtube-pacing.json') : null;
  const jobsPath = directory ? path.join(directory, 'jobs') : null;
  const openedRecords: JobRecords[] = [];
  let sequence = 0;
  const wait = options.waitMs ?? 0;

  const boot = async () => {
    const gate = resources.track(await PacingGate.open(YOUTUBE_PACING, {
      log: recordingLog(),
      statePath,
      now: clock.now,
      random: () => 0,
      timers: clock.timers,
      waitRangeMs: { min: wait, max: wait },
    }));
    const records = resources.trackStore(jobsPath
      ? await openJobRecords(jobsPath, PRODUCT_SOURCES, { log: recordingLog(), now: clock.now })
      : memoryJobRecords(PRODUCT_SOURCES, { log: recordingLog(), now: clock.now }));
    openedRecords.push(records);
    const store = records.jobs;
    const source = new GatedSource(gate);
    resources.onDispose(() => source.releaseHeld());
    const plugins = [youtubePlugin(source)];
    const documents = new DocumentService(vault, { index: async () => undefined }, { log: recordingLog() });
    const manager = resources.track(createJobManager({
      log: recordingLog(),
      sources: PRODUCT_SOURCES,
      vaultPath: VAULT,
      vaultId: VAULT_ID,
      store,
      plugins,
      documents,
      now: clock.now,
      timers: clock.timers,
      createId: () => `job-${++sequence}`,
      pacing: [gate],
    }));
    subs.attach(manager, { plugins, documents, now: clock.now });
    return { gate, store, records, source, manager };
  };

  const events = async () => {
    if (jobsPath) {
      for (const records of openedRecords) await records.activity.flush();
      return (await readEventFiles(jobsPath)).filter((event) => event.vaultPath === VAULT);
    }
    const latest = openedRecords.at(-1);
    return latest ? (await latest.views.query({ limit: 500 }, { vaultPath: VAULT })).events : [];
  };

  return { boot, advance: clock.advance, advanceUntil: clock.advanceUntil, vault, subs, events };
}

describe('jobs during a YouTube cooldown (P-T5)', () => {
  it('waits for the cooldown without spending an attempt, marks queued and late jobs as waiting, and completes them once it ends', async () => {
    const w = await world();
    const p = await w.boot();
    p.source.failures.set('info:aaaaaaaaaaa', [limited()]);
    const first = await p.manager.submitItem('youtube', watchUrl('aaaaaaaaaaa'));
    const queued = await p.manager.submitItem('youtube', watchUrl('bbbbbbbbbbb'));
    const until = new Date(T0 + 5 * MINUTE).toISOString();
    await eventually(() => expect(p.manager.get(first.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } }));
    expect(p.manager.get(first.job.id).retry).toBeNull();
    expect(p.gate.status()).toMatchObject({ state: 'cooldown', cooldownUntil: until, level: 1 });
    expect(p.manager.get(queued.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } });

    const late = await p.manager.submitItem('youtube', watchUrl('lllllllllll'));
    expect(p.manager.get(late.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } });
    w.advance(5 * MINUTE - 1);
    expect(p.source.requests).toEqual(['info:aaaaaaaaaaa']);
    expect(p.manager.get(queued.job.id).state).toBe('queued');

    w.advance(1);
    for (const id of [first.job.id, queued.job.id, late.job.id]) {
      const done = await waitForJobSettled(p.manager, id);
      expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
      expect(done.wait).toBeNull();
      expect(done.retry).toBeNull();
    }
    expect(p.source.requests).toEqual([
      'info:aaaaaaaaaaa', 'info:aaaaaaaaaaa', 'subtitles:aaaaaaaaaaa',
      'info:bbbbbbbbbbb', 'subtitles:bbbbbbbbbbb',
      'info:lllllllllll', 'subtitles:lllllllllll',
    ]);
    expect(p.gate.status().level).toBe(0);

    p.source.holdNext = true;
    const after = await p.manager.submitItem('youtube', watchUrl('mmmmmmmmmmm'));
    expect(p.manager.get(after.job.id).wait).toBeNull();
    await p.source.holds.count(1);
    p.source.releaseHeld();
    await waitForJobSettled(p.manager, after.job.id);

    const events = await w.events();
    expect(events.find((event) => event.eventType === 'youtube.rate_limited')).toMatchObject({
      severity: 'warning', jobId: null, until, level: 1, detail: 'ERROR: HTTP Error 429: Too Many Requests',
    });
    expect(events.find((event) => event.eventType === 'job.deferred')).toMatchObject({ jobId: first.job.id, until });
    expect(events.some((event) => event.eventType === 'youtube.cooldown_ended')).toBe(true);
    expect(events.some((event) => event.eventType === 'job.retry_scheduled' || event.eventType === 'job.failed')).toBe(false);
  });

  it('shows the wait on the channel item and resumes a channel check after the cooldown', async () => {
    const w = await world();
    const p = await w.boot();
    const channel = subscribeYouTube(w.subs, 'UCpacingpacingpacingpaci', { title: '節奏頻道', settings: { ...DEFAULT_POLICY } });
    p.source.channelVideos.set(channel.id, [{ id: 'ccccccccccc', title: '影片', url: watchUrl('ccccccccccc'), publishedAt: null, upcoming: false }]);
    p.source.failures.set('subtitles:ccccccccccc', [limited()]);
    const accepted = await w.subs.submitCheck('youtube', channel, 'manual');
    const until = new Date(T0 + 5 * MINUTE).toISOString();
    await eventually(() => expect(p.manager.get(accepted.job.id).items![0]).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited', until } }));
    w.advance(5 * MINUTE);
    const done = await waitForJobSettled(p.manager, accepted.job.id);
    expect(done).toMatchObject({ state: 'completed', progress: { created: 1 } });
    expect(done.items![0]!.wait).toBeNull();
    expect(w.subs.get('youtube', channel.id)?.failures).toBeUndefined();
    expect(w.vault.documents.has('ccccccccccc')).toBe(true);
  });

  it('defers a channel check limited while listing and resumes it once the cooldown ends', async () => {
    const w = await world();
    const p = await w.boot();
    const channel = subscribeYouTube(w.subs, 'UCpacingpacingpacingpaci', { title: '節奏頻道', settings: { ...DEFAULT_POLICY } });
    p.source.failures.set(`list:${channel.id}`, [limited()]);
    const check = await w.subs.submitCheck('youtube', channel, 'manual');
    await eventually(() => expect(p.manager.get(check.job.id)).toMatchObject({ state: 'queued', wait: { reason: 'rate_limited' } }));
    w.advance(5 * MINUTE);
    expect(await waitForJobSettled(p.manager, check.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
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
    expect(await waitForJobSettled(p.manager, first.job.id)).toMatchObject({ state: 'completed' });
  });
});

describe('cooldown across restarts (P-T6)', () => {
  it.each([
    ['keeps waiting jobs behind the remaining cooldown after a 2-minute downtime', 'hhhhhhhhhhh', 2, true],
    ['continues at once when the cooldown expired during a 6-minute downtime', 'iiiiiiiiiii', 6, false],
  ] as const)('%s', async (_name, id, downtimeMinutes, stillCooling) => {
    const w = await world({ disk: true });
    const first = await w.boot();
    first.source.failures.set(`info:${id}`, [limited()]);
    const job = await first.manager.submitItem('youtube', watchUrl(id));
    await eventually(() => expect(first.manager.get(job.job.id).wait).not.toBeNull());
    await first.manager.close();
    await first.records.close();
    await first.gate.close();

    w.advance(downtimeMinutes * MINUTE);
    const second = await w.boot();
    if (stillCooling) {
      expect(second.gate.status()).toMatchObject({ state: 'cooldown', level: 1 });
      await second.manager.resume();
      await eventually(() => expect(second.manager.get(job.job.id)).toMatchObject({
        state: 'queued',
        wait: { reason: 'rate_limited', until: new Date(T0 + 5 * MINUTE).toISOString() },
      }));
      expect(second.source.requests).toEqual([]);
      w.advance((5 - downtimeMinutes) * MINUTE);
    } else {
      expect(second.gate.status().state).toBe('idle');
      await second.manager.resume();
    }
    const done = await waitForJobSettled(second.manager, job.job.id);
    expect(done).toMatchObject({ state: 'completed' });
    expect(done.wait).toBeNull();
  });
});
