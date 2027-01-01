import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import type {
  CapturedTranscript,
  DiscoveredYouTubeVideo,
  ResolvedYouTubeChannel,
  YouTubeSource,
} from '../../src/domain/sources/youtube/adapter.js';
import type { YouTubeVideoRef } from '../../src/domain/sources/youtube/url.js';
import type { Change, NoteChange } from '../../src/shared/api/changes.js';
import type { JobState, JobView } from '../../src/shared/jobs/job-types.js';
import { CollectorError } from '../../src/shared/lib/collector-error.js';
import type { Timers } from '../../src/shared/lib/time.js';
import type { SubscriptionTarget } from '../../src/shared/sources/source-contract.js';
import type { SubscriptionSettings } from '../../src/shared/subscriptions/subscription-types.js';
import { HeldCaptures } from './held-captures.js';
import type { RecordedSubscription, SubscriptionRecorder } from './subscription-recorder.js';
import { timersAfter } from './timers.js';
import { eventually } from './wait.js';

export interface Closable {
  close(): Promise<unknown> | unknown;
}

/**
 * Tracks closable actors, stores, hold releasers, and temp directories so `afterEach` stops actors
 * first, unblocks held steps, closes stores, and only then removes temp directories.
 */
export class TestResources {
  private readonly actors: Closable[] = [];
  private readonly stores: Closable[] = [];
  private readonly releasers: Array<() => void> = [];
  private readonly directories: string[] = [];

  track<T extends Closable>(resource: T): T {
    this.actors.push(resource);
    return resource;
  }

  trackStore<T extends Closable>(resource: T): T {
    this.stores.push(resource);
    return resource;
  }

  onDispose(release: () => void): void {
    this.releasers.push(release);
  }

  async tempDir(prefix: string): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    this.directories.push(directory);
    return directory;
  }

  async dispose(): Promise<void> {
    const actorClosings = this.actors.splice(0).reverse().map(closeSafely);
    for (const release of this.releasers.splice(0)) release();
    await Promise.all(actorClosings);
    await Promise.all(this.stores.splice(0).reverse().map(closeSafely));
    for (const directory of this.directories.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

function closeSafely(resource: Closable): Promise<unknown> {
  try {
    return Promise.resolve(resource.close()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

export interface ManualTimerEntry {
  ms: number;
  at: number;
  run: () => void;
  cancelled: boolean;
}

export interface ManualClock {
  now: () => Date;
  timers: Timers;
  entries: ManualTimerEntry[];
  fireAll: () => void;
  fireNext: () => Promise<void>;
  advance: (ms: number) => void;
  advanceUntil: (ms: number, done: () => boolean) => Promise<void>;
}

/** Controllable clock and one-shot timer queue for job retry, pacing, and recovery tests. */
export function createManualClock(start: Date | number): ManualClock {
  let current = typeof start === 'number' ? start : start.getTime();
  const entries: ManualTimerEntry[] = [];
  const now = () => new Date(current);
  const timers = timersAfter((ms, run) => {
    const entry: ManualTimerEntry = { ms, at: current + ms, run, cancelled: false };
    entries.push(entry);
    return () => { entry.cancelled = true; };
  });
  const fireAll = () => {
    for (const entry of entries.splice(0)) {
      if (!entry.cancelled) entry.run();
    }
  };
  const nextDue = (target: number) =>
    entries.filter((entry) => !entry.cancelled && entry.at <= target).sort((a, b) => a.at - b.at)[0];

  return {
    now,
    timers,
    entries,
    fireAll,
    async fireNext() {
      await eventually(() => expect(entries.some((entry) => !entry.cancelled)).toBe(true));
      fireAll();
    },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = nextDue(target);
        if (!due) break;
        current = Math.max(current, due.at);
        due.cancelled = true;
        due.run();
      }
      current = target;
    },
    async advanceUntil(ms, done) {
      const target = current + ms;
      while (!done()) {
        await eventually(() => expect(done() || nextDue(target) !== undefined).toBe(true));
        if (done()) break;
        const due = nextDue(target)!;
        current = Math.max(current, due.at);
        due.cancelled = true;
        due.run();
      }
      current = Math.max(current, target);
    },
  };
}

/** A per-test monotonically advancing clock that increases by 1 ms on each read. */
export function createTickingClock(start: Date | number): () => Date {
  const base = typeof start === 'number' ? start : start.getTime();
  let tick = 0;
  return () => new Date(base + tick++);
}

/** Builds an 11-character YouTube video ID from a prefix and index. */
export function videoId(index: number, prefix = 'v'): string {
  return `${prefix}${String(index).padStart(10, '0')}`.slice(0, 11);
}

/** Canonical YouTube watch URL for a video ID. */
export function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

/** Builds a synthetic captured transcript for a video ID. */
export function capturedTranscript(id: string): CapturedTranscript {
  return {
    videoId: id,
    sourceUrl: watchUrl(id),
    title: `影片 ${id}`,
    channelId: null,
    channelTitle: '測試頻道',
    publishedAt: null,
    languageCode: 'zh-Hant',
    languageName: null,
    subtitleKind: 'manual',
    bodyMarkdown: '正文',
  };
}

/** Builds a list of discovered YouTube videos for channel discovery tests. */
export function listedVideos(count: number, prefix: string): DiscoveredYouTubeVideo[] {
  return Array.from({ length: count }, (_, index) => {
    const id = videoId(index, prefix);
    return { id, title: `影片 ${id}`, url: watchUrl(id), publishedAt: null, upcoming: false };
  });
}

/** Mutable state backing one or more generations of `ScriptedYouTubeSource`. */
export interface ScriptedYouTubeState {
  captures: string[];
  discoveries: number;
  resolves: number;
  captureFailures: Map<string, CollectorError[]>;
  discoverFailures: CollectorError[];
  resolveFailures: CollectorError[];
  channelVideos: Map<string, DiscoveredYouTubeVideo[]>;
}

/** Creates an empty `ScriptedYouTubeState`. */
export function createScriptedYouTubeState(): ScriptedYouTubeState {
  return {
    captures: [],
    discoveries: 0,
    resolves: 0,
    captureFailures: new Map(),
    discoverFailures: [],
    resolveFailures: [],
    channelVideos: new Map(),
  };
}

/** Scriptable `YouTubeSource` with controllable holds, queued failures, and cross-restart shared state. */
export class ScriptedYouTubeSource implements YouTubeSource {
  readonly state: ScriptedYouTubeState;
  readonly holds = new HeldCaptures();
  holdAllCaptures: boolean;
  holdCaptures = new Set<string>();
  holdDiscovery = false;
  holdResolve = false;
  private readonly blockers: Array<() => void> = [];

  constructor(state: ScriptedYouTubeState = createScriptedYouTubeState(), options: { holdAllCaptures?: boolean } = {}) {
    this.state = state;
    this.holdAllCaptures = options.holdAllCaptures ?? false;
  }

  get captures(): string[] { return this.state.captures; }
  get captureFailures(): Map<string, CollectorError[]> { return this.state.captureFailures; }
  get discoverFailures(): CollectorError[] { return this.state.discoverFailures; }
  get resolveFailures(): CollectorError[] { return this.state.resolveFailures; }
  get channelVideos(): Map<string, DiscoveredYouTubeVideo[]> { return this.state.channelVideos; }

  private block(): Promise<void> {
    return new Promise<void>((resolve) => { this.blockers.push(resolve); });
  }

  async resolveChannel(url: string): Promise<ResolvedYouTubeChannel> {
    this.state.resolves += 1;
    if (this.holdResolve) await this.block();
    const failure = this.state.resolveFailures.shift();
    if (failure) throw failure;
    const handle = url.split('/').pop()!.replace('@', '');
    const id = `UC${handle.padEnd(22, 'x')}`.slice(0, 24);
    return { id, title: `頻道 ${handle}`, url: `https://www.youtube.com/channel/${id}/videos` };
  }

  async discover(channel: SubscriptionTarget, page: { offset: number; limit: number }): Promise<DiscoveredYouTubeVideo[]> {
    this.state.discoveries += 1;
    if (this.holdDiscovery) await this.block();
    const failure = this.state.discoverFailures.shift();
    if (failure) throw failure;
    return (this.state.channelVideos.get(channel.id) ?? []).slice(page.offset, page.offset + page.limit);
  }

  async capture(video: YouTubeVideoRef): Promise<CapturedTranscript> {
    this.state.captures.push(video.videoId);
    if (this.holdAllCaptures || this.holdCaptures.has(video.videoId)) {
      await this.holds.hold(video.videoId);
    }
    const failure = this.state.captureFailures.get(video.videoId)?.shift();
    if (failure) throw failure;
    return capturedTranscript(video.videoId);
  }

  release(id: string): void {
    this.holds.release(id);
  }

  releaseAll(): void {
    for (const id of this.holds.running()) this.holds.release(id);
    for (const unblock of this.blockers.splice(0)) unblock();
  }
}

/** Registers a YouTube subscription in a `SubscriptionRecorder` with optional settings overrides. */
export function subscribeYouTube(
  subs: SubscriptionRecorder,
  id: string,
  options: { title?: string; settings?: Partial<SubscriptionSettings> } = {},
): RecordedSubscription {
  return subs.add(
    'youtube',
    { id, title: options.title ?? `頻道 ${id}`, url: `https://www.youtube.com/channel/${id}/videos` },
    options.settings ? { settings: options.settings } : {},
  );
}

export interface JobReader {
  get(id: string): JobView;
}

export interface JobChangeSource {
  subscribe(listener: (change: Change) => void): () => void;
}

/** Lightweight change fan-out wiring `JobStore`'s `noteChange` to `waitForJobSettled` in tests. */
export class TestJobChanges implements JobChangeSource {
  private readonly listeners = new Set<(change: Change) => void>();

  constructor(private readonly forward?: NoteChange) {}

  readonly note: NoteChange = (change) => {
    this.forward?.(change);
    for (const listener of [...this.listeners]) listener(change);
  };

  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

const jobChangesByObject = new WeakMap<object, JobChangeSource>();

/** Associates a test object (such as a `JobStore` or `JobRunner`) with its `JobChangeSource`. */
export function registerJobChanges(target: object, source: JobChangeSource): void {
  jobChangesByObject.set(target, source);
}

/** Copies any registered `JobChangeSource` from `from` (e.g. a `JobStore`) onto `target` (e.g. a `JobManager`). */
export function linkJobChanges(target: object, from: object): void {
  const source = jobChangesByObject.get(from);
  if (source) jobChangesByObject.set(target, source);
}

function isTerminalJobState(state: JobState): boolean {
  return state === 'completed' || state === 'failed' || state === 'interrupted';
}

/**
 * Waits until a job reaches a terminal state (`completed`, `failed`, or `interrupted`). Uses the
 * registered `JobChangeSource` when available (subscribing before reading `jobs.get(id)` so
 * synchronous completions are never missed), and falls back to `eventually` otherwise.
 */
export function waitForJobSettled(jobs: JobReader, id: string, changes?: JobChangeSource): Promise<JobView> {
  const source = changes ?? jobChangesByObject.get(jobs);
  if (!source) {
    return eventually(() => {
      const job = jobs.get(id);
      if (!isTerminalJobState(job.state)) {
        throw new Error(`Job ${id} has not settled (state: ${job.state})`);
      }
      return job;
    });
  }
  return new Promise<JobView>((resolve, reject) => {
    let settled = false;
    let unsubscribe: () => void = () => undefined;
    const check = () => {
      if (settled) return;
      try {
        const job = jobs.get(id);
        if (!isTerminalJobState(job.state)) return;
        settled = true;
        unsubscribe();
        resolve(job);
      } catch (error) {
        settled = true;
        unsubscribe();
        reject(error);
      }
    };
    unsubscribe = source.subscribe((change) => {
      if (change.kind === 'job' && change.id === id) check();
    });
    check();
  });
}
