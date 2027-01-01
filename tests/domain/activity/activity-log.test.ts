// Broken, the activity page misses or repeats events, keeps them past 30 days, rewrites what a source wrote, or fills
// with text too long to read.
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityLog, RETENTION_DAYS } from '../../../src/domain/activity/activity-log.js';
import { ActivityViews } from '../../../src/domain/activity/activity-views.js';
import type { CollectionJob } from '../../../src/shared/jobs/job-types.js';
import type { JobEvent } from '../../../src/shared/activity/activity-types.js';
import { readEventFiles } from '../../support/event-files.js';
import { stoppedTimers, timersAfter } from '../../support/timers.js';
import { eventually } from '../../support/wait.js';
import { recordingLog } from '../../support/log.js';

const DAY = 86_400_000;
const VAULT = '/vaults/a';
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-activity-'));
  directories.push(directory);
  return directory;
}

class Clock {
  constructor(public now: Date) {}
  advance(ms: number): void { this.now = new Date(this.now.getTime() + ms); }
}

class ManualTimers {
  readonly waiting: Array<{ callback: () => void; ms: number }> = [];
  readonly timers = timersAfter((ms, callback) => {
    const entry = { callback, ms };
    this.waiting.push(entry);
    return () => { const index = this.waiting.indexOf(entry); if (index >= 0) this.waiting.splice(index, 1); };
  });
  fire(ms: number): void {
    for (const entry of this.waiting.filter((candidate) => candidate.ms === ms)) {
      this.waiting.splice(this.waiting.indexOf(entry), 1);
      entry.callback();
    }
  }
}

let sequence = 0;
function event(timestamp: string, overrides: Partial<JobEvent> = {}): JobEvent {
  sequence += 1;
  return {
    eventId: `e-${String(sequence).padStart(5, '0')}`, timestamp, severity: 'info', eventType: 'job.started',
    message: `事件 ${sequence}`, vaultPath: VAULT, jobId: null, ...overrides,
  };
}

const lines = (events: JobEvent[]) => events.map((entry) => `${JSON.stringify(entry)}\n`).join('');

describe('activity log files (A-T1)', () => {
  it('reads every day file, skipping broken and half-written lines', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const old = [event('2026-10-14T01:00:00.000Z', { jobId: 'job-video', eventType: 'job.accepted' }), event('2026-10-14T02:00:00.000Z', { vaultId: 'vault-a' })];
    await mkdir(path.join(directory, 'events'), { recursive: true });
    await writeFile(
      path.join(directory, 'events', '2026-10-14.jsonl'),
      `${lines(old)}not json\n{"eventId":"x"}\n[]\n"text"\nnull\n${JSON.stringify({ ...event('2026-10-14T03:00:00.000Z', { eventType: 'job.resumed' }), severity: 'fatal', vaultId: 123 })}\n{"eventId":"half","timest`,
    );
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    const titles: Record<string, string> = { 'job-video': '影片標題', 'job-channel': '頻道' };
    const views = new ActivityViews(log, { sourceTitle: (id) => titles[id] });
    log.record(event('2026-10-15T05:00:00.000Z', { eventType: 'job.completed' }));
    await log.flush();

    const page = await views.query({}, { vaultPath: VAULT });
    expect(page.events.map((entry) => entry.eventType)).toEqual(['job.completed', 'job.resumed', 'job.started', 'job.accepted']);
    expect(page.events[1]?.severity).toBe('info');
    expect(page.events[1]).not.toHaveProperty('vaultId');
    expect(page.events[2]).toMatchObject({ vaultId: 'vault-a' });
    expect(page.events[3]).toMatchObject({ sourceTitle: '影片標題' });
    expect(page.events[3]).not.toHaveProperty('vaultId');
    expect(page.events[3]).not.toHaveProperty('parentJobId');
    expect(page.events[3]).not.toHaveProperty('subscriptionId');
    expect(page.log.skippedLines).toBe(5);
    expect((await readdir(path.join(directory, 'events'))).sort()).toEqual(['2026-10-14.jsonl', '2026-10-15.jsonl']);
    expect(page.retentionDays).toBe(RETENTION_DAYS);
    await log.close();
  });

  it('writes the events recorded within a second in one append, and answers with them before', async () => {
    const directory = await tempDirectory();
    const timers = new ManualTimers();
    let appends = 0;
    const log = await ActivityLog.open(directory, {
      log: recordingLog(),
      now: () => new Date('2026-10-15T06:00:00.000Z'), timers: timers.timers,
      append: async (file, data) => { appends += 1; await appendFile(file, data); },
    });
    for (let index = 0; index < 5; index += 1) log.record(event('2026-10-15T05:00:00.000Z', { message: `第 ${index} 筆` }));
    expect(appends).toBe(0);
    expect(timers.waiting.filter((entry) => entry.ms === 1_000)).toHaveLength(1);
    expect((await new ActivityViews(log).query({}, { vaultPath: VAULT })).events).toHaveLength(5);

    timers.fire(1_000);
    await log.flush();
    expect(appends).toBe(1);
    expect(await readEventFiles(directory)).toHaveLength(5);
    await log.close();
  });

  it('writes each event to the file of its UTC day', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T23:30:00.000Z'));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    log.record(event('2026-10-15T23:59:59.999Z'));
    log.record(event('2026-10-16T00:00:00.000Z'));
    await log.flush();
    expect((await readdir(path.join(directory, 'events'))).sort()).toEqual(['2026-10-15.jsonl', '2026-10-16.jsonl']);
    await log.close();
  });

  it('persists DEBUG unchanged and returns it only when the query includes it (L1, L4)', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    let log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    log.record(event('2026-10-15T05:00:00.000Z', { severity: 'debug', eventType: 'job.accepted' }));
    log.record(event('2026-10-15T05:01:00.000Z', { severity: 'info', eventType: 'job.started' }));
    await log.close();
    log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    expect((await new ActivityViews(log).query({}, { vaultPath: VAULT })).events.map((entry) => entry.severity)).toEqual(['info', 'debug']);
    expect((await new ActivityViews(log).query({ severity: ['info', 'warning', 'error'] }, { vaultPath: VAULT })).events.map((entry) => entry.severity)).toEqual(['info']);
    expect(JSON.stringify(await readEventFiles(directory))).toContain('"severity":"debug"');
    await log.close();
  });
});

describe('retention (A-T2)', () => {
  it('removes expired day files at start and every hour', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const timers = new ManualTimers();
    const segments = path.join(directory, 'events');
    await mkdir(segments, { recursive: true });
    const daysAgo = (days: number, hour = 6) => new Date(Date.UTC(2026, 9, 15 - days, hour)).toISOString();
    await writeFile(path.join(segments, `${daysAgo(31).slice(0, 10)}.jsonl`), lines([event(daysAgo(31))]));
    await writeFile(path.join(segments, `${daysAgo(30).slice(0, 10)}.jsonl`), lines([event(daysAgo(30, 5), { message: '邊界前' }), event(daysAgo(30, 7), { message: '邊界後' })]));
    await writeFile(path.join(segments, `${daysAgo(29).slice(0, 10)}.jsonl`), lines([event(daysAgo(29), { message: '29 天前' })]));

    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now, timers: timers.timers });
    expect((await readdir(segments)).sort()).toEqual([`${daysAgo(30).slice(0, 10)}.jsonl`, `${daysAgo(29).slice(0, 10)}.jsonl`]);
    let messages = (await new ActivityViews(log).query({}, { vaultPath: VAULT })).events.map((entry) => entry.message);
    expect(messages).toEqual(['29 天前', '邊界後']);

    clock.advance(DAY);
    timers.fire(3_600_000);
    await eventually(() => expect(timers.waiting.some((entry) => entry.ms === 3_600_000)).toBe(true));
    expect(await readdir(segments)).toEqual([`${daysAgo(29).slice(0, 10)}.jsonl`]);
    messages = (await new ActivityViews(log).query({}, { vaultPath: VAULT })).events.map((entry) => entry.message);
    expect(messages).toEqual(['29 天前']);
    await log.close();
  });

  it('counts local days across a UTC day boundary when the page asks for today', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-14T16:30:00.000Z'));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    log.record(event('2026-10-14T15:59:00.000Z', { message: '本機昨天 23:59' }));
    log.record(event('2026-10-14T16:01:00.000Z', { message: '本機今天 00:01' }));
    log.record(event('2026-10-15T01:00:00.000Z', { message: '本機今天 09:00' }));
    await log.flush();
    expect((await readdir(path.join(directory, 'events'))).sort()).toEqual(['2026-10-14.jsonl', '2026-10-15.jsonl']);

    const since = '2026-10-15T00:00:00+08:00';
    const page = await new ActivityViews(log).query({ since }, { vaultPath: VAULT });
    expect(page.events.map((entry) => entry.message)).toEqual(['本機今天 09:00', '本機今天 00:01']);
    await log.close();
  });
});

describe('cursor pages (A-T4)', () => {
  it('pages newest first without repeats or gaps while events are added and old files removed', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    const stamps: string[] = [];
    for (let index = 0; index < 250; index += 1) {
      const at = new Date(Date.UTC(2026, 9, 1, 0, 0, Math.floor(index / 2))).toISOString();
      stamps.push(at);
      log.record(event(at));
    }
    await log.flush();
    const all = (await new ActivityViews(log).query({ limit: 100 }, { vaultPath: VAULT }));
    const first = all.events;
    expect(first).toHaveLength(100);
    log.record(event('2026-10-15T05:59:00.000Z', { message: '翻頁中新增' }));
    await log.flush();
    const second = await new ActivityViews(log).query({ limit: 100, cursor: all.nextCursor! }, { vaultPath: VAULT });
    const third = await new ActivityViews(log).query({ limit: 100, cursor: second.nextCursor! }, { vaultPath: VAULT });
    const seen = [...first, ...second.events, ...third.events];
    expect(seen).toHaveLength(250);
    expect(new Set(seen.map((entry) => entry.eventId)).size).toBe(250);
    expect(seen.some((entry) => entry.message === '翻頁中新增')).toBe(false);
    expect(third.nextCursor).toBeNull();
    for (let index = 1; index < seen.length; index += 1) {
      const [a, b] = [seen[index - 1]!, seen[index]!];
      expect(a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.eventId > b.eventId)).toBe(true);
    }

    await expect(new ActivityViews(log).query({ limit: 100, cursor: all.nextCursor!, severity: ['error'] }, { vaultPath: VAULT }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await expect(new ActivityViews(log).query({ cursor: 'garbage' }, { vaultPath: VAULT })).rejects.toMatchObject({ code: 'invalid_request' });
    await log.close();
  });

  it('keeps a cursor valid after the files before it are removed', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    for (const day of [14, 15]) for (let hour = 0; hour < 3; hour += 1) log.record(event(new Date(Date.UTC(2026, 9, 10 + day - 14, hour)).toISOString()));
    for (let hour = 0; hour < 3; hour += 1) log.record(event(new Date(Date.UTC(2026, 8, 15, hour)).toISOString()));
    await log.flush();
    const page = await new ActivityViews(log).query({ limit: 4 }, { vaultPath: VAULT });
    clock.advance(DAY);
    await log.purge();
    const rest = await new ActivityViews(log).query({ limit: 10, cursor: page.nextCursor! }, { vaultPath: VAULT });
    expect(rest.events.map((entry) => entry.timestamp)).toEqual(['2026-10-10T01:00:00.000Z', '2026-10-10T00:00:00.000Z']);
    await log.close();
  });
});

describe('filters (A-T5)', () => {
  it('filters by severity, type, job with its videos and retries, subscription, time and Vault', async () => {
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const jobs: Record<string, CollectionJob> = {
      channel: { id: 'channel', kind: 'youtube.channel', parentId: null, source: { type: 'youtube', id: 'UC1', url: 'u', title: '頻道一' } } as CollectionJob,
      child: { id: 'child', kind: 'youtube.video', parentId: 'channel', source: { type: 'youtube', id: 'v1', url: 'u', title: '影片一' } } as CollectionJob,
    };
    const log = ActivityLog.memory({ log: recordingLog(), now: () => clock.now });
    const views = new ActivityViews(log, { sourceTitle: (id) => jobs[id]?.source.title ?? undefined });
    log.record(event('2026-10-15T01:00:00.000Z', { jobId: 'channel', severity: 'debug', eventType: 'job.accepted', subscriptionId: 'UC1' }));
    log.record(event('2026-10-15T01:01:00.000Z', { jobId: 'child', parentJobId: 'channel', subscriptionId: 'UC1', eventType: 'document.saved', documentId: 'youtube:v1' }));
    log.record(event('2026-10-15T01:02:00.000Z', { jobId: 'child', parentJobId: 'channel', subscriptionId: 'UC1', severity: 'warning', eventType: 'job.retry_scheduled' }));
    log.record(event('2026-10-15T01:03:00.000Z', { jobId: 'other', severity: 'error', eventType: 'job.failed', subscriptionId: 'UC2' }));
    log.record(event('2026-10-15T01:04:00.000Z', { jobId: 'again', eventType: 'job.retry_requested', retryOf: 'other' }));
    log.record(event('2026-10-15T01:05:00.000Z', { eventType: 'subscription.paused', sourceId: 'UC1', subscriptionId: 'UC1' }));
    log.record(event('2026-10-15T01:06:00.000Z', { vaultPath: '/vaults/b', eventType: 'job.started' }));
    log.record(event('2026-10-15T01:07:00.000Z', { vaultPath: null, eventType: 'vault.imported' }));
    const types = async (query: Parameters<ActivityViews['query']>[0], vaultPath: string | null = VAULT) =>
      (await views.query(query, { vaultPath })).events.map((entry) => entry.eventType).reverse();

    expect(await types({})).toEqual(['job.accepted', 'document.saved', 'job.retry_scheduled', 'job.failed', 'job.retry_requested', 'subscription.paused', 'vault.imported']);
    expect(await types({}, null)).toHaveLength(8);
    expect(await types({ severity: ['warning', 'error'] })).toEqual(['job.retry_scheduled', 'job.failed']);
    expect(await types({ severity: ['info', 'warning', 'error'] })).toEqual([
      'document.saved', 'job.retry_scheduled', 'job.failed', 'job.retry_requested', 'subscription.paused', 'vault.imported',
    ]);
    expect(await types({ severity: ['error'] })).toEqual(['job.failed']);
    expect(await types({ eventType: ['document.saved'] })).toEqual(['document.saved']);
    expect(await types({ jobId: 'channel' })).toEqual(['job.accepted', 'document.saved', 'job.retry_scheduled']);
    expect(await types({ jobId: 'other' })).toEqual(['job.failed', 'job.retry_requested']);
    expect(await types({ subscriptionId: 'UC1' })).toEqual(['job.accepted', 'document.saved', 'job.retry_scheduled', 'subscription.paused']);
    expect(await types({ since: '2026-10-15T01:02:00.000Z', until: '2026-10-15T01:04:00.000Z' })).toEqual(['job.retry_scheduled', 'job.failed']);
  });

  it('scopes events by vaultId when given, falling back to vaultPath when either side lacks a vaultId', async () => {
    const log = ActivityLog.memory({ log: recordingLog(), now: () => new Date('2026-10-15T06:00:00.000Z') });
    log.record(event('2026-10-15T01:00:00.000Z', { message: 'same-id-same-path', vaultPath: VAULT, vaultId: 'vault-a' }));
    log.record(event('2026-10-15T01:01:00.000Z', { message: 'same-id-moved-path', vaultPath: '/vaults/moved', vaultId: 'vault-a' }));
    log.record(event('2026-10-15T01:02:00.000Z', { message: 'other-id-same-path', vaultPath: VAULT, vaultId: 'vault-b' }));
    log.record(event('2026-10-15T01:03:00.000Z', { message: 'path-only-same', vaultPath: VAULT }));
    log.record(event('2026-10-15T01:04:00.000Z', { message: 'path-only-other', vaultPath: '/vaults/b' }));
    log.record(event('2026-10-15T01:05:00.000Z', { message: 'device-wide', vaultPath: null }));

    const messages = async (scope: Parameters<ActivityLog['read']>[0]) =>
      (await log.read(scope)).map((entry) => entry.message);

    expect(await messages({ vaultPath: VAULT, vaultId: 'vault-a' })).toEqual([
      'same-id-same-path', 'same-id-moved-path', 'path-only-same', 'device-wide',
    ]);
    expect(await messages({ vaultPath: VAULT })).toEqual([
      'same-id-same-path', 'other-id-same-path', 'path-only-same', 'device-wide',
    ]);
    expect(await messages({ vaultPath: null })).toHaveLength(6);
  });
});

describe('text limits (A-T6)', () => {
  it('keeps text that looks like a credential as the source wrote it, and shortens long text on disk and in answers', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    const verbatim = { sourceTitle: 'Understanding Bearer JWT', message: 'Set-Cookie: SameSite 說明', detail: 'GET https://example.test/feed?key=value' };
    log.record(event('2026-10-15T02:00:00.000Z', verbatim));
    log.record(event('2026-10-15T03:00:00.000Z', { message: '長'.repeat(2000), detail: `${'x'.repeat(10_000)}\nERROR: stopped` }));
    await log.flush();

    const answer = (await new ActivityViews(log).query({}, { vaultPath: VAULT })).events;
    for (const events of [await readEventFiles(directory), answer]) {
      expect(events.find((entry) => entry.message === verbatim.message)).toMatchObject(verbatim);
      const long = events.find((entry) => entry.message.startsWith('長'))!;
      expect([[...long.message].length, [...long.detail!].length]).toEqual([500, 2000]);
      expect(long.detail!.endsWith('ERROR: stopped')).toBe(true);
    }
    await log.close();
  });
});

describe('write failures (A-T7)', () => {
  it('drops a batch whose write fails, counts what it dropped, and writes the events after it', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const programLog = recordingLog();
    let failing = true;
    const log = await ActivityLog.open(directory, {
      log: programLog,
      now: () => clock.now, timers: stoppedTimers,
      append: async (file, data) => {
        if (failing) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        await appendFile(file, data);
      },
    });
    log.record(event('2026-10-15T05:00:00.000Z', { message: '第一筆' }));
    log.record(event('2026-10-15T05:00:01.000Z', { message: '第二筆' }));
    await log.flush();
    expect(log.health()).toMatchObject({ dropped: 2, lastFailureAt: clock.now.toISOString(), lastError: 'EACCES: permission denied' });
    expect(programLog.records).toHaveLength(1);

    failing = false;
    log.record(event('2026-10-15T05:00:02.000Z', { message: '第三筆' }));
    await log.flush();
    expect((await readEventFiles(directory)).map((entry) => entry.message)).toEqual(['第三筆']);
    expect(log.health()).toMatchObject({ dropped: 2 });
    await log.close();
  });

  it('keeps a half-written batch from joining the events written after it', async () => {
    const directory = await tempDirectory();
    let partial = true;
    const log = await ActivityLog.open(directory, {
      log: recordingLog(),
      now: () => new Date('2026-10-15T06:00:00.000Z'), timers: stoppedTimers,
      append: async (file, data) => {
        if (partial) {
          partial = false;
          await appendFile(file, data.slice(0, 40));
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        await appendFile(file, data);
      },
    });
    log.record(event('2026-10-15T05:00:00.000Z', { message: '第一筆' }));
    await log.flush();
    log.record(event('2026-10-15T05:00:01.000Z', { message: '第二筆' }));
    await log.close();

    const lines = (await readFile(path.join(directory, 'events', '2026-10-15.jsonl'), 'utf8')).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    const reopened = await ActivityLog.open(directory, { log: recordingLog(), now: () => new Date('2026-10-15T06:00:00.000Z'), timers: stoppedTimers });
    expect((await new ActivityViews(reopened).query({}, { vaultPath: VAULT })).events.map((entry) => entry.message)).toEqual(['第二筆']);
    expect(reopened.health().skippedLines).toBe(1);
    await reopened.close();
  });
});

describe('event IDs and kinds (#262)', () => {
  const recorded = { message: '事件', vaultPath: VAULT, jobId: null } as const;
  const sequenceOf = (entry: JobEvent) => Number(entry.eventId.slice(0, 12));

  it('continues the sequence after a restart without repeating or skipping a number, even after the clock went back', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    let log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    for (let index = 0; index < 3; index += 1) { log.event({ ...recorded, eventType: 'job.started' }); clock.advance(1_000); }
    clock.advance(-60 * 60_000);
    log.event({ ...recorded, eventType: 'job.completed' });
    await log.close();

    log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    log.event({ ...recorded, eventType: 'job.started' });
    log.event({ ...recorded, eventType: 'job.completed' });
    await log.close();

    const sequences = (await readEventFiles(directory)).map(sequenceOf).sort((a, b) => a - b);
    expect(sequences).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('records an event without a severity at its kind\'s default, and keeps a severity the emitter gives', async () => {
    const log = ActivityLog.memory({ log: recordingLog(), now: () => new Date('2026-10-15T06:00:00.000Z') });
    log.event({ ...recorded, eventType: 'schedule.dispatched' });
    log.event({ ...recorded, eventType: 'fake.rate_limited' });
    log.event({ ...recorded, eventType: 'job.started', severity: 'debug' });
    const events = (await new ActivityViews(log).query({}, { vaultPath: VAULT })).events;
    expect(events.map((entry) => [entry.eventType, entry.severity])).toEqual([
      ['job.started', 'debug'], ['fake.rate_limited', 'warning'], ['schedule.dispatched', 'debug'],
    ]);
  });

  it('skips a stored line whose kind the catalog does not list', async () => {
    const directory = await tempDirectory();
    await mkdir(path.join(directory, 'events'), { recursive: true });
    const stored = [event('2026-10-15T01:00:00.000Z'), event('2026-10-15T02:00:00.000Z', { eventType: 'job.archived' as JobEvent['eventType'] })];
    await writeFile(path.join(directory, 'events', '2026-10-15.jsonl'), lines(stored));
    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => new Date('2026-10-15T06:00:00.000Z') });
    const page = await new ActivityViews(log).query({}, { vaultPath: VAULT });
    expect(page.events.map((entry) => entry.eventType)).toEqual(['job.started']);
    expect(page.log.skippedLines).toBe(1);
    await log.close();
  });

  it('round-trips every allowed optional payload field and rejects malformed or unknown extra fields', async () => {
    const directory = await tempDirectory();
    const clock = new Clock(new Date('2026-10-15T06:00:00.000Z'));
    const full = event('2026-10-15T01:00:00.000Z', {
      eventType: 'job.completed',
      phase: 'capture',
      outcome: 'partial',
      skipReason: 'out_of_range',
      errorCode: 'network_error',
      detail: 'stderr line',
      attempt: 2,
      nextAttemptAt: '2026-10-15T02:00:00.000Z',
      until: '2026-10-15T02:05:00.000Z',
      level: 1,
      stopReason: 'shutdown',
      documentId: 'youtube:abc',
      sourceType: 'youtube',
      sourceId: 'UC1',
      sourceTitle: 'Channel One',
      namesSource: true,
      indexed: false,
      jobRole: 'check',
      subscriptionId: 'UC1',
      parentJobId: 'parent-1',
      trigger: 'manual',
      retryOf: 'job-0',
      pauseReason: 'offline',
      check: { trigger: 'manual', result: 'other', created: 2, existing: 1, skipped: 3, failed: 1 },
    });
    const badCheckBase = { trigger: 'scheduled', result: 'other', created: 0, existing: 0, skipped: 0, failed: 0 };
    const invalidLines: Record<string, unknown>[] = [
      { ...event('2026-10-15T01:01:00.000Z'), check: 'not-an-object' },
      { ...event('2026-10-15T01:01:30.000Z'), check: null },
      { ...event('2026-10-15T01:02:00.000Z'), check: { ...badCheckBase, trigger: 'bogus' } },
      { ...event('2026-10-15T01:03:00.000Z'), check: { ...badCheckBase, result: 'bogus' } },
      { ...event('2026-10-15T01:04:00.000Z'), check: { ...badCheckBase, created: -1 } },
      { ...event('2026-10-15T01:05:00.000Z'), check: { ...badCheckBase, failed: '2' } },
      { ...event('2026-10-15T01:05:30.000Z'), check: { trigger: 'scheduled', result: 'other', created: 0, existing: 0, skipped: 0 } },
      { ...event('2026-10-15T01:06:00.000Z'), check: { ...badCheckBase, extra: 1 } },
      { ...event('2026-10-15T01:07:00.000Z'), phase: 'bogus' },
      { ...event('2026-10-15T01:08:00.000Z'), outcome: 'bogus' },
      { ...event('2026-10-15T01:09:00.000Z'), skipReason: 'bogus' },
      { ...event('2026-10-15T01:10:00.000Z'), jobRole: 'bogus' },
      { ...event('2026-10-15T01:11:00.000Z'), stopReason: 'bogus' },
      { ...event('2026-10-15T01:12:00.000Z'), trigger: 'bogus' },
      { ...event('2026-10-15T01:13:00.000Z'), pauseReason: 'bogus' },
      { ...event('2026-10-15T01:14:00.000Z'), attempt: '1' },
      { ...event('2026-10-15T01:15:00.000Z'), level: 1.5 },
      { ...event('2026-10-15T01:16:00.000Z'), namesSource: false },
      { ...event('2026-10-15T01:17:00.000Z'), indexed: true },
      { ...event('2026-10-15T01:18:00.000Z'), errorCode: 500 },
      { ...event('2026-10-15T01:19:00.000Z'), unexpectedField: 'injected' },
    ];
    await mkdir(path.join(directory, 'events'), { recursive: true });
    await writeFile(
      path.join(directory, 'events', '2026-10-15.jsonl'),
      `${JSON.stringify(full)}\n${invalidLines.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );

    const log = await ActivityLog.open(directory, { log: recordingLog(), now: () => clock.now });
    const page = await new ActivityViews(log).query({}, { vaultPath: VAULT });
    expect(page.events).toEqual([full]);
    expect(page.log.skippedLines).toBe(invalidLines.length);
    await log.close();
  });
});
