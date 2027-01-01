import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ACTIVITY_CHECK_RESULTS, eventSpec, isEventSeverity, isEventType } from '../../shared/activity/event-catalog.js';
import type { ActivityLogHealth, EventPayload, EventRecorder, JobEvent, NewJobEvent } from '../../shared/activity/activity-types.js';
import { PAUSE_REASONS } from '../../shared/jobs/collection-pause.js';
import { CHECK_JOB_TRIGGERS, JOB_OUTCOMES, JOB_PHASES, JOB_ROLES, JOB_STOP_KINDS, SKIP_REASONS } from '../../shared/jobs/job-values.js';
import { errorCode, errorMessage } from '../../shared/lib/errors.js';
import { isNonNegativeInt, isOneOf, parseOneOf } from '../../shared/lib/guards.js';
import { findUnknownKey, isRecord } from '../../shared/lib/records.js';
import { limitText } from '../../shared/lib/text.js';
import { SerialQueue } from '../../shared/lib/serial.js';
import { backgroundTimers, type Timers } from '../../shared/lib/time.js';
import type { LogWriter } from '../../shared/log/log-types.js';

export const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const PURGE_INTERVAL_MS = 3_600_000;
const FLUSH_INTERVAL_MS = 1_000;
const MESSAGE_LIMIT = 500;
const DETAIL_LIMIT = 2000;
const TITLE_LIMIT = 300;
const SEQUENCE_DIGITS = 12;
const SEQUENCE = new RegExp(`^(\\d{${SEQUENCE_DIGITS}})-`, 'u');

const SEGMENT_DIRECTORY = 'events';
const SEGMENT_NAME = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u;

export interface ActivityLogOptions {
  log: LogWriter;
  now?: () => Date;
  timers?: Timers;
  append?: (file: string, data: string) => Promise<void>;
  onRecorded?: (event: JobEvent) => void;
}

export type ActivityScope =
  | { vaultPath: null }
  | { vaultPath: string; vaultId?: string };

function inScope(event: JobEvent, scope: ActivityScope): boolean {
  if (scope.vaultPath === null || event.vaultPath === null) return true;
  if (scope.vaultId !== undefined && event.vaultId) return event.vaultId === scope.vaultId;
  return event.vaultPath === scope.vaultPath;
}

interface CachedFile {
  size: number;
  events: JobEvent[];
  partialLine: Buffer;
  skipped: number;
}

export class ActivityLog implements EventRecorder {
  private readonly now: () => Date;
  private sequence = 0;
  private readonly timers: Timers;
  private readonly append: (file: string, data: string) => Promise<void>;
  private readonly memory: JobEvent[] = [];
  private pending: JobEvent[] = [];
  private readonly writes = new SerialQueue();
  private readonly cache = new Map<string, CachedFile>();
  private cancelPurge: (() => void) | null = null;
  private cancelFlush: (() => void) | null = null;
  private closed = false;
  private healthValue: Omit<ActivityLogHealth, 'skippedLines'> = { dropped: 0, lastFailureAt: null, lastError: null };

  private constructor(private readonly directory: string | null, private readonly options: ActivityLogOptions) {
    this.now = options.now ?? (() => new Date());
    this.timers = options.timers ?? backgroundTimers;
    this.append = options.append ?? ((file, data) => appendFile(file, data, { encoding: 'utf8', mode: 0o600 }));
  }

  static memory(options: ActivityLogOptions): ActivityLog {
    return new ActivityLog(null, options);
  }

  static async open(directory: string, options: ActivityLogOptions): Promise<ActivityLog> {
    const log = new ActivityLog(directory, options);
    await log.purge();
    for (const event of await log.readAll()) {
      const sequence = SEQUENCE.exec(event.eventId)?.[1];
      if (sequence) log.sequence = Math.max(log.sequence, Number(sequence));
    }
    log.schedulePurge();
    return log;
  }

  event(entry: NewJobEvent): void {
    const eventId = `${String(++this.sequence).padStart(SEQUENCE_DIGITS, '0')}-${randomUUID()}`;
    const event: JobEvent = {
      ...entry, eventId, timestamp: this.now().toISOString(), severity: entry.severity ?? eventSpec(entry.eventType).severity,
    };
    this.record(event);
    this.options.onRecorded?.(event);
  }

  record(entry: JobEvent): void {
    const event = withinLimits(entry);
    const directory = this.directory;
    if (!directory) {
      this.memory.push(event);
      return;
    }
    this.pending.push(event);
    if (this.closed) this.kick(directory);
    else this.scheduleFlush(directory);
  }

  async flush(): Promise<void> {
    if (this.directory) this.kick(this.directory);
    await this.writes.idle();
  }

  health(): ActivityLogHealth {
    let skippedLines = 0;
    for (const file of this.cache.values()) skippedLines += file.skipped;
    return { ...this.healthValue, skippedLines };
  }

  private retentionStart(): Date {
    return new Date(this.now().getTime() - RETENTION_DAYS * DAY_MS);
  }

  async read(scope: ActivityScope): Promise<JobEvent[]> {
    const cutoff = this.retentionStart().toISOString();
    return (await this.readAll())
      .filter((event) => event.timestamp >= cutoff && inScope(event, scope));
  }

  async purge(): Promise<void> {
    if (!this.directory) {
      const cutoff = this.retentionStart().toISOString();
      const kept = this.memory.filter((event) => event.timestamp >= cutoff);
      this.memory.splice(0, this.memory.length, ...kept);
      return;
    }
    const cutoff = this.retentionStart();
    const segments = path.join(this.directory, SEGMENT_DIRECTORY);
    let names: string[] = [];
    try {
      names = await readdir(segments);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    for (const name of names) {
      const day = SEGMENT_NAME.exec(name)?.[1];
      if (!day || Date.parse(`${day}T00:00:00.000Z`) + DAY_MS > cutoff.getTime()) continue;
      const file = path.join(segments, name);
      await rm(file, { force: true });
      this.cache.delete(file);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelPurge?.();
    this.cancelFlush?.();
    this.cancelFlush = null;
    await this.flush();
  }

  private schedulePurge(): void {
    if (this.closed) return;
    this.cancelPurge = this.timers.after(PURGE_INTERVAL_MS, () => {
      void this.purge().catch((error: unknown) => this.options.log.write({ level: 'error', source: 'activity', message: 'Activity log purge failed', error }))
        .finally(() => this.schedulePurge());
    });
  }

  private scheduleFlush(directory: string): void {
    if (this.cancelFlush) return;
    this.cancelFlush = this.timers.after(FLUSH_INTERVAL_MS, () => {
      this.cancelFlush = null;
      this.kick(directory);
    });
  }

  private kick(directory: string): void {
    void this.writes.run(() => this.drain(directory));
  }

  private async drain(baseDirectory: string): Promise<void> {
    const directory = path.join(baseDirectory, SEGMENT_DIRECTORY);
    for (let first = this.pending[0]; first; first = this.pending[0]) {
      const day = first.timestamp.slice(0, 10);
      const nextDay = this.pending.findIndex((item) => item.timestamp.slice(0, 10) !== day);
      const count = nextDay < 0 ? this.pending.length : nextDay;
      const batch = this.pending.slice(0, count);
      try {
        await mkdir(directory, { recursive: true });
        const file = path.join(directory, `${day}.jsonl`);
        const lines = batch.map((event) => `${JSON.stringify(event)}\n`).join('');
        await this.append(file, (await endsMidLine(file) ? '\n' : '') + lines);
      } catch (error) {
        this.healthValue = {
          dropped: this.healthValue.dropped + batch.length,
          lastFailureAt: this.now().toISOString(),
          lastError: errorMessage(error),
        };
        this.options.log.write({ level: 'error', source: 'activity', message: 'Activity log write failed; its events are dropped', error });
      }
      this.pending.splice(0, count);
    }
  }

  private async readAll(): Promise<JobEvent[]> {
    const directory = this.directory;
    if (!directory) return [...this.memory];
    const files: string[] = [];
    try {
      const names = (await readdir(path.join(directory, SEGMENT_DIRECTORY))).filter((name) => SEGMENT_NAME.test(name)).sort();
      files.push(...names.map((name) => path.join(directory, SEGMENT_DIRECTORY, name)));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    const seen = new Set<string>();
    const events: JobEvent[] = [];
    const add = (event: JobEvent) => {
      if (seen.has(event.eventId)) return;
      seen.add(event.eventId);
      events.push(event);
    };
    for (const file of files) for (const event of await this.readFile(file)) add(event);
    for (const event of this.pending) add(event);
    return events;
  }

  private async readFile(file: string): Promise<JobEvent[]> {
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      this.cache.delete(file);
      return [];
    }
    let cached = this.cache.get(file);
    if (!cached || size < cached.size) cached = { size: 0, events: [], partialLine: Buffer.alloc(0), skipped: 0 };
    if (size > cached.size) {
      const handle = await open(file, 'r');
      try {
        const buffer = Buffer.alloc(size - cached.size);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, cached.size);
        const data = Buffer.concat([cached.partialLine, buffer.subarray(0, bytesRead)]);
        const end = data.lastIndexOf(0x0a);
        const complete = end >= 0 ? data.subarray(0, end).toString('utf8') : '';
        const events = [...cached.events];
        let skipped = cached.skipped;
        for (const line of end >= 0 ? complete.split('\n') : []) {
          if (line.trim() === '') continue;
          const event = parseEvent(line);
          if (event) events.push(event);
          else skipped += 1;
        }
        cached = { size: cached.size + bytesRead, events, partialLine: end >= 0 ? data.subarray(end + 1) : data, skipped };
      } finally {
        await handle.close();
      }
    }
    this.cache.set(file, cached);
    return cached.events;
  }
}

function withinLimits(event: JobEvent): JobEvent {
  const result: JobEvent = { ...event, message: limitText(event.message, MESSAGE_LIMIT, 'head') };
  if (event.detail !== undefined) result.detail = limitText(event.detail, DETAIL_LIMIT, 'tail');
  if (event.sourceTitle !== undefined) result.sourceTitle = limitText(event.sourceTitle, TITLE_LIMIT, 'head');
  return result;
}

type OptionalPayload = Omit<EventPayload, 'eventType' | 'message'>;

type ExtraFieldSetter<K extends keyof OptionalPayload> = (value: unknown, target: Pick<OptionalPayload, K>) => boolean;

const parseString = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const parseNonNegativeInt = (value: unknown): number | null => (isNonNegativeInt(value) ? value : null);

const CHECK_KEYS: { readonly [K in keyof NonNullable<EventPayload['check']>]-?: K } = {
  trigger: 'trigger',
  result: 'result',
  created: 'created',
  existing: 'existing',
  failed: 'failed',
  skipped: 'skipped',
};

function parseCheck(value: unknown): NonNullable<EventPayload['check']> | null {
  if (!isRecord(value)) return null;
  if (findUnknownKey(value, (key) => Object.hasOwn(CHECK_KEYS, key)) !== null) return null;
  const { trigger, result, created, existing, failed, skipped } = value;
  if (
    !isOneOf(trigger, CHECK_JOB_TRIGGERS)
    || !isOneOf(result, ACTIVITY_CHECK_RESULTS)
    || !isNonNegativeInt(created)
    || !isNonNegativeInt(existing)
    || !isNonNegativeInt(failed)
    || !isNonNegativeInt(skipped)
  ) {
    return null;
  }
  return { trigger, result, created, existing, failed, skipped };
}

function fieldSetter<K extends keyof OptionalPayload>(
  key: K,
  parse: (value: unknown) => NonNullable<OptionalPayload[K]> | null,
): ExtraFieldSetter<K> {
  return (value, target) => {
    const parsed = parse(value);
    if (parsed === null) return false;
    target[key] = parsed;
    return true;
  };
}

const EXTRA_FIELD_SETTERS: { readonly [K in keyof OptionalPayload]-?: ExtraFieldSetter<K> } = {
  phase: fieldSetter('phase', (value) => parseOneOf(value, JOB_PHASES)),
  outcome: fieldSetter('outcome', (value) => parseOneOf(value, JOB_OUTCOMES)),
  skipReason: fieldSetter('skipReason', (value) => parseOneOf(value, SKIP_REASONS)),
  errorCode: fieldSetter('errorCode', parseString),
  detail: fieldSetter('detail', parseString),
  attempt: fieldSetter('attempt', parseNonNegativeInt),
  nextAttemptAt: fieldSetter('nextAttemptAt', parseString),
  until: fieldSetter('until', parseString),
  level: fieldSetter('level', parseNonNegativeInt),
  stopReason: fieldSetter('stopReason', (value) => parseOneOf(value, JOB_STOP_KINDS)),
  documentId: fieldSetter('documentId', parseString),
  sourceType: fieldSetter('sourceType', parseString),
  sourceId: fieldSetter('sourceId', parseString),
  sourceTitle: fieldSetter('sourceTitle', parseString),
  namesSource: fieldSetter('namesSource', (value) => (value === true ? true : null)),
  indexed: fieldSetter('indexed', (value) => (value === false ? false : null)),
  jobRole: fieldSetter('jobRole', (value) => parseOneOf(value, JOB_ROLES)),
  subscriptionId: fieldSetter('subscriptionId', parseString),
  parentJobId: fieldSetter('parentJobId', parseString),
  trigger: fieldSetter('trigger', (value) => parseOneOf(value, CHECK_JOB_TRIGGERS)),
  retryOf: fieldSetter('retryOf', parseString),
  pauseReason: fieldSetter('pauseReason', (value) => parseOneOf(value, PAUSE_REASONS)),
  check: fieldSetter('check', parseCheck),
};

const EXTRA_SETTER_ENTRIES: ReadonlyArray<readonly [string, (value: unknown, target: OptionalPayload) => boolean]> =
  Object.entries(EXTRA_FIELD_SETTERS);

function parseOptionalPayload(rest: Record<string, unknown>): OptionalPayload | null {
  if (findUnknownKey(rest, (key) => Object.hasOwn(EXTRA_FIELD_SETTERS, key)) !== null) return null;
  const extras: OptionalPayload = {};
  for (const [key, set] of EXTRA_SETTER_ENTRIES) {
    if (!Object.hasOwn(rest, key)) continue;
    if (!set(rest[key], extras)) return null;
  }
  return extras;
}

function parseEvent(line: string): JobEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) return null;
    const { eventId, timestamp, eventType, message, severity, vaultPath, vaultId, jobId, ...rest } = parsed;
    if (typeof eventId !== 'string' || typeof timestamp !== 'string' || typeof eventType !== 'string'
      || typeof message !== 'string' || Number.isNaN(Date.parse(timestamp))) return null;
    if (!isEventType(eventType)) return null;
    const extras = parseOptionalPayload(rest);
    if (extras === null) return null;
    const spec = eventSpec(eventType);
    return {
      ...extras,
      eventId,
      timestamp: new Date(timestamp).toISOString(),
      severity: isEventSeverity(severity) ? severity : spec.severity,
      eventType,
      message,
      vaultPath: typeof vaultPath === 'string' ? vaultPath : null,
      ...(typeof vaultId === 'string' ? { vaultId } : {}),
      jobId: typeof jobId === 'string' ? jobId : null,
    };
  } catch {
    return null;
  }
}

async function endsMidLine(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}
