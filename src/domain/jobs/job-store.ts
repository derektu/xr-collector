import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { errorCode } from '../../shared/lib/errors.js';
import { isOneOf } from '../../shared/lib/guards.js';
import { replaceFile, writeTextFile } from '../../shared/lib/json-file.js';
import { isRecord } from '../../shared/lib/records.js';
import { SerialQueue } from '../../shared/lib/serial.js';
import { inOwnStep, jobEventSubject } from '../../shared/jobs/job-role.js';
import {
  CHECK_JOB_TRIGGERS,
  JOB_PHASES,
  JOB_STATES,
  JOB_STOP_KINDS,
  SKIP_REASONS,
} from '../../shared/jobs/job-values.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import type { NoteChange } from '../../shared/api/changes.js';
import type {
  CheckJobScope,
  CheckJobTrigger,
  CollectionJob,
  JobCheckpoint,
  JobError,
  JobItem,
  JobPhase,
  JobProgress,
  JobRecovery,
  JobResult,
  JobRetry,
  JobState,
  JobStopKind,
  JobWait,
  SkipReason,
} from '../../shared/jobs/job-types.js';
import { parseDocumentStatus } from '../../shared/documents/document-status.js';
import type { DocumentStatus } from '../../shared/documents/document-types.js';
import type { EventRecorder, NewJobEvent } from '../../shared/activity/activity-types.js';
import type { LogWriter } from '../../shared/log/log-types.js';

const JOBS_FILE = 'jobs.json';
const FILE_VERSION = 1;
const FINISHED_JOB_LIMIT = 1000;

interface JobsFile {
  version: typeof FILE_VERSION;
  jobs: CollectionJob[];
}

export class JobStore {
  private readonly jobs = new Map<string, CollectionJob>();
  private readonly writes = new SerialQueue();
  private flushing: Promise<void> | null = null;
  private dirty = false;
  private writeFailure: CollectorError | null = null;

  private constructor(
    private readonly directory: string | null,
    private readonly sources: SourceDeclarations,
    private readonly events: EventRecorder,
    private readonly log: LogWriter,
    private readonly now: () => Date,
    private readonly noteChange: NoteChange = () => undefined,
  ) {}

  static memory(sources: SourceDeclarations, events: EventRecorder, log: LogWriter, now: () => Date = () => new Date(), noteChange?: NoteChange): JobStore {
    return new JobStore(null, sources, events, log, now, noteChange);
  }

  static async open(
    directory: string, sources: SourceDeclarations, events: EventRecorder, log: LogWriter, now: () => Date = () => new Date(), noteChange?: NoteChange,
  ): Promise<JobStore> {
    const store = new JobStore(directory, sources, events, log, now, noteChange);
    let contents: string | null = null;
    try {
      contents = await readFile(path.join(directory, JOBS_FILE), 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    if (contents !== null) {
      const jobs = parseJobs(contents);
      if (jobs) {
        for (const job of jobs) store.jobs.set(job.id, job);
      } else {
        const target = path.join(directory, JOBS_FILE);
        const corrupt = `${target}.corrupt-${now().toISOString().replace(/[:.]/gu, '-')}`;
        await replaceFile(target, corrupt);
        log.write({ level: 'error', source: 'jobs', message: `Collection jobs file is unreadable; moved it to ${corrupt} and started with no job history` });
      }
    }
    const stopped = [...store.jobs.values()].filter((job) => job.state === 'queued' || job.state === 'running');
    for (const job of stopped) {
      store.interrupt(job, '服務在工作完成前停止；已保存的內容保留。', { stop: 'crash', unclean: inOwnStep(sources, job) });
    }
    if (stopped.length > 0) await store.flushOrLog();
    return store;
  }

  get(id: string): CollectionJob | undefined {
    const job = this.jobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  /** Newest first; jobs created in the same millisecond keep their submission order. */
  list(vaultPath: string, vaultId: string): CollectionJob[] {
    return [...this.jobs.values()]
      .filter((job) => belongsTo(job, vaultPath, vaultId))
      .reverse()
      .sort(byCreatedAtDescending)
      .map((job) => structuredClone(job));
  }

  put(job: CollectionJob): void {
    this.jobs.set(job.id, structuredClone(job));
    pruneJobs(this.jobs);
    this.scheduleFlush();
    this.noteChange({ kind: 'job', id: job.id, parentId: job.parentId, state: job.state });
  }

  /**
   * Atomically writes a batch of job additions or updates to disk before applying them to the
   * queryable map and emitting change notifications. Rejects with `jobs_write_failed` without
   * mutating visible state or notifying listeners when the write fails.
   */
  async commit(entries: readonly CollectionJob[]): Promise<void> {
    if (entries.length === 0) return;
    const clones = entries.map((entry) => structuredClone(entry));
    await this.writes.run(async () => {
      if (this.directory !== null) {
        const candidate = new Map(this.jobs);
        for (const entry of clones) candidate.set(entry.id, entry);
        pruneJobs(candidate);
        const hadDirty = this.dirty;
        this.dirty = false;
        const failure = await this.writeSnapshot(this.directory, candidate);
        if (failure) {
          if (hadDirty) this.dirty = true;
          throw failure;
        }
        this.writeFailure = null;
      }
      for (const entry of clones) this.jobs.set(entry.id, entry);
      pruneJobs(this.jobs);
      for (const entry of clones) {
        if (this.jobs.has(entry.id)) {
          this.noteChange({ kind: 'job', id: entry.id, parentId: entry.parentId, state: entry.state });
        }
      }
    });
  }

  interrupt(job: CollectionJob, message: string, options: { stop: JobStopKind; unclean?: boolean }): void {
    const timestamp = this.now().toISOString();
    const interrupted: CollectionJob = {
      ...job,
      state: 'interrupted',
      recovery: {
        resumedCount: job.recovery?.resumedCount ?? 0,
        uncleanStops: (job.recovery?.uncleanStops ?? 0) + (options.unclean ? 1 : 0),
        lastInterruptedAt: timestamp,
        lastResumedAt: job.recovery?.lastResumedAt ?? null,
        lastStop: options.stop,
      },
      finishedAt: timestamp,
      updatedAt: timestamp,
      error: { code: 'interrupted', message },
      items: job.items?.map((item) => item.state === 'queued' || item.state === 'running'
        ? { ...item, state: 'interrupted' } : item) ?? null,
    };
    this.jobs.set(job.id, interrupted);
    this.noteChange({ kind: 'job', id: job.id, parentId: job.parentId, state: 'interrupted' });
    const planned = options.stop !== 'crash';
    this.event({
      severity: planned ? 'debug' : 'warning', eventType: 'job.interrupted', message, ...(job.phase ? { phase: job.phase } : {}),
      ...jobEventSubject(this.sources, job, (id) => this.jobs.get(id)),
    });
    this.scheduleFlush();
  }

  event(entry: NewJobEvent): void {
    this.events.event(entry);
  }

  /** The title of a job's item or target, once the job knows it. */
  sourceTitle(id: string): string | undefined {
    return this.jobs.get(id)?.source.title || undefined;
  }

  /**
   * Resolves once every job change so far is written to disk, writing again when the last write
   * failed; rejects with `jobs_write_failed` when the latest write fails. A memory store resolves at
   * once.
   */
  async flush(): Promise<void> {
    if (this.writeFailure) this.scheduleFlush();
    for (;;) {
      const active = this.activeFlush();
      if (active) {
        await active;
        continue;
      }
      if (this.isDirty()) {
        this.scheduleFlush();
        continue;
      }
      await this.writes.idle();
      if (!this.isDirty() && !this.activeFlush()) break;
    }
    if (this.writeFailure) throw this.writeFailure;
  }

  async close(): Promise<void> {
    await this.flushOrLog();
  }

  private activeFlush(): Promise<void> | null {
    return this.flushing;
  }

  private isDirty(): boolean {
    return this.dirty;
  }

  private async flushOrLog(): Promise<void> {
    await this.flush().catch((error: unknown) => this.log.write({ level: 'error', source: 'jobs', message: 'Collection jobs are not written', error }));
  }

  private scheduleFlush(): void {
    const { directory } = this;
    if (!directory) return;
    this.dirty = true;
    if (this.flushing) return;
    this.flushing = this.writes.run(async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          this.writeFailure = await this.writeSnapshot(directory, this.jobs);
        }
      } finally {
        this.flushing = null;
      }
    });
  }

  private async writeSnapshot(directory: string, jobs: ReadonlyMap<string, CollectionJob>): Promise<CollectorError | null> {
    const file: JobsFile = { version: FILE_VERSION, jobs: [...jobs.values()] };
    try {
      await writeTextFile(path.join(directory, JOBS_FILE), `${JSON.stringify(file)}\n`, { mode: 0o600 });
      return null;
    } catch (error) {
      this.log.write({ level: 'error', source: 'jobs', message: 'Collection jobs write failed', error });
      return new CollectorError('jobs_write_failed', '無法寫入工作紀錄，請確認磁碟空間後再試。', { cause: error });
    }
  }
}

function pruneJobs(jobs: Map<string, CollectionJob>): void {
  const finished = [...jobs.values()]
    .filter((job) => job.state === 'completed' || job.state === 'failed')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const job of finished.slice(0, Math.max(0, finished.length - FINISHED_JOB_LIMIT))) jobs.delete(job.id);
}

function belongsTo(job: CollectionJob, vaultPath: string, vaultId: string): boolean {
  return job.vaultPath === vaultPath && job.vaultId === vaultId;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return isOneOf(value, allowed) ? value : null;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function parseNullable<T>(value: unknown, parse: (entry: unknown) => T | null): T | null | undefined {
  if (value === null) return null;
  return parse(value) ?? undefined;
}

function parseJobError(value: unknown): JobError | null {
  if (!isRecord(value) || typeof value.code !== 'string' || typeof value.message !== 'string') return null;
  return { code: value.code, message: value.message };
}

function parseJobRetry(value: unknown): JobRetry | null {
  if (!isRecord(value) || !isNonNegativeInt(value.attempts) || !isNonNegativeInt(value.maxAttempts) || value.maxAttempts < 1) {
    return null;
  }
  const nextAttemptAt = parseNullableString(value.nextAttemptAt);
  const lastError = parseJobError(value.lastError);
  if (nextAttemptAt === undefined || lastError === null) return null;
  return { attempts: value.attempts, maxAttempts: value.maxAttempts, nextAttemptAt, lastError };
}

function parseJobWait(value: unknown): JobWait | null {
  if (!isRecord(value) || value.reason !== 'rate_limited' || typeof value.until !== 'string') return null;
  return { reason: 'rate_limited', until: value.until };
}

function parseJobRecovery(value: unknown): JobRecovery | null {
  if (!isRecord(value) || !isNonNegativeInt(value.resumedCount) || !isNonNegativeInt(value.uncleanStops)) return null;
  const lastResumedAt = parseNullableString(value.lastResumedAt);
  const lastStop = oneOf(value.lastStop, JOB_STOP_KINDS);
  if (typeof value.lastInterruptedAt !== 'string' || lastResumedAt === undefined || lastStop === null) return null;
  return {
    resumedCount: value.resumedCount,
    uncleanStops: value.uncleanStops,
    lastInterruptedAt: value.lastInterruptedAt,
    lastResumedAt,
    lastStop,
  };
}

function parseJobProgress(value: unknown): JobProgress | null {
  if (!isRecord(value)) return null;
  const { total, done, created, existing, failed, skipped } = value;
  if (!isNonNegativeInt(total) || !isNonNegativeInt(done) || !isNonNegativeInt(created)
    || !isNonNegativeInt(existing) || !isNonNegativeInt(failed) || !isNonNegativeInt(skipped)) {
    return null;
  }
  return { total, done, created, existing, failed, skipped };
}

function parseCheckJobScope(value: unknown): CheckJobScope | null {
  if (!isRecord(value)) return null;
  const trigger = oneOf(value.trigger, CHECK_JOB_TRIGGERS);
  return trigger ? { trigger } : null;
}

type AddCheckpointSettings = Extract<JobCheckpoint, { kind: 'add' }>['settings'];

function parseAddSettings(value: unknown): AddCheckpointSettings | null {
  if (!isRecord(value)) return null;
  const documentStatus = parseDocumentStatus(value.documentStatus);
  if (typeof value.intervalMinutes !== 'number' || !Number.isFinite(value.intervalMinutes) || documentStatus === null) return null;
  const settings: AddCheckpointSettings = { intervalMinutes: value.intervalMinutes, documentStatus };
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'intervalMinutes' || key === 'documentStatus') continue;
    if (typeof entry !== 'string' && typeof entry !== 'number') return null;
    settings[key] = entry;
  }
  return settings;
}

function parseJobCheckpoint(value: unknown): JobCheckpoint | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'item') {
    return typeof value.savedDocumentId === 'string' ? { kind: 'item', savedDocumentId: value.savedDocumentId } : null;
  }
  if (value.kind === 'add') {
    const settings = parseAddSettings(value.settings);
    if (!settings) return null;
    if (value.target === null) return { kind: 'add', settings, target: null };
    if (!isRecord(value.target) || typeof value.target.id !== 'string' || typeof value.target.title !== 'string' || typeof value.target.url !== 'string') {
      return null;
    }
    return { kind: 'add', settings, target: { id: value.target.id, title: value.target.title, url: value.target.url } };
  }
  return null;
}

function parseJobItem(value: unknown): JobItem | null {
  if (!isRecord(value)) return null;
  if (typeof value.sourceId !== 'string' || typeof value.title !== 'string' || typeof value.url !== 'string') return null;
  const jobId = parseNullableString(value.jobId);
  const state = oneOf(value.state, JOB_STATES);
  const error = parseNullable(value.error, parseJobError);
  const retry = parseNullable(value.retry, parseJobRetry);
  const wait = parseNullable(value.wait, parseJobWait);
  if (jobId === undefined || state === null || error === undefined || retry === undefined || wait === undefined) return null;
  const base = { sourceId: value.sourceId, title: value.title, url: value.url, jobId, state, error, retry, wait };
  if (value.outcome === 'skipped') {
    const skipReason = oneOf(value.skipReason, SKIP_REASONS);
    return skipReason ? { ...base, outcome: 'skipped', skipReason } : null;
  }
  if ((value.outcome === null || value.outcome === 'created' || value.outcome === 'existing') && !('skipReason' in value)) {
    return { ...base, outcome: value.outcome };
  }
  return null;
}

function parseJobItems(value: unknown): JobItem[] | null {
  if (!Array.isArray(value)) return null;
  const items: JobItem[] = [];
  for (const entry of value) {
    const item = parseJobItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function parseJobResult(value: unknown): JobResult | null {
  if (!isRecord(value)) return null;
  const { kind, outcome } = value;
  switch (kind) {
    case 'failed':
      return outcome === 'failed' ? { kind: 'failed', outcome: 'failed' } : null;
    case 'skipped': {
      if (outcome !== 'skipped') return null;
      const skipReason = oneOf(value.skipReason, SKIP_REASONS);
      return skipReason ? { kind: 'skipped', outcome: 'skipped', skipReason } : null;
    }
    case 'item': {
      if ((outcome !== 'created' && outcome !== 'existing') || typeof value.documentId !== 'string') return null;
      if (value.indexed === true) return { kind: 'item', outcome, documentId: value.documentId, indexed: true };
      if (value.indexed === false && typeof value.indexMessage === 'string') {
        return { kind: 'item', outcome, documentId: value.documentId, indexed: false, indexMessage: value.indexMessage };
      }
      return null;
    }
    case 'add': {
      if (typeof value.subscriptionId !== 'string') return null;
      if (outcome === 'created' && typeof value.followUpJobId === 'string') {
        return { kind: 'add', outcome: 'created', subscriptionId: value.subscriptionId, followUpJobId: value.followUpJobId };
      }
      if (outcome === 'existing') return { kind: 'add', outcome: 'existing', subscriptionId: value.subscriptionId };
      return null;
    }
    case 'check':
      return outcome === 'created' || outcome === 'existing' || outcome === 'partial' || outcome === 'empty'
        ? { kind: 'check', outcome } : null;
    default:
      return null;
  }
}

function parseJobSource(value: unknown): CollectionJob['source'] | null {
  if (!isRecord(value) || typeof value.type !== 'string' || value.type.length === 0 || typeof value.url !== 'string') return null;
  const id = parseNullableString(value.id);
  const title = parseNullableString(value.title);
  const publisher = parseNullableString(value.publisher);
  if (id === undefined || title === undefined || publisher === undefined) return null;
  return { type: value.type, id, url: value.url, title, publisher };
}

function parseNullableDocumentStatus(value: unknown): DocumentStatus | null | undefined {
  if (value === null) return null;
  return parseDocumentStatus(value) ?? undefined;
}

function parseStoredJob(value: unknown): CollectionJob | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' || value.id.length === 0
    || typeof value.kind !== 'string' || value.kind.length === 0
    || typeof value.vaultPath !== 'string' || value.vaultPath.length === 0
    || typeof value.vaultId !== 'string' || value.vaultId.length === 0
    || typeof value.createdAt !== 'string' || value.createdAt.length === 0
    || typeof value.updatedAt !== 'string' || value.updatedAt.length === 0
  ) {
    return null;
  }
  const state = oneOf(value.state, JOB_STATES);
  const phase = parseNullable(value.phase, (entry) => oneOf(entry, JOB_PHASES));
  const parentId = parseNullableString(value.parentId);
  const source = parseJobSource(value.source);
  const startedAt = parseNullableString(value.startedAt);
  const finishedAt = parseNullableString(value.finishedAt);
  const progress = parseNullable(value.progress, parseJobProgress);
  const scope = parseNullable(value.scope, parseCheckJobScope);
  const publishedNotBefore = parseNullableString(value.publishedNotBefore);
  const documentStatus = parseNullableDocumentStatus(value.documentStatus);
  const items = parseNullable(value.items, parseJobItems);
  const result = parseNullable(value.result, parseJobResult);
  const error = parseNullable(value.error, parseJobError);
  const retry = parseNullable(value.retry, parseJobRetry);
  const wait = parseNullable(value.wait, parseJobWait);
  const recovery = parseNullable(value.recovery, parseJobRecovery);
  const checkpoint = parseNullable(value.checkpoint, parseJobCheckpoint);
  const retryOf = parseNullableString(value.retryOf);
  const dismissedAt = parseNullableString(value.dismissedAt);
  const retriedBy = parseNullableString(value.retriedBy);
  if (
    state === null || phase === undefined || parentId === undefined || source === null
    || startedAt === undefined || finishedAt === undefined || progress === undefined
    || scope === undefined || publishedNotBefore === undefined || documentStatus === undefined
    || items === undefined || result === undefined || error === undefined
    || retry === undefined || wait === undefined || recovery === undefined
    || checkpoint === undefined || retryOf === undefined || dismissedAt === undefined
    || retriedBy === undefined
  ) {
    return null;
  }
  return {
    id: value.id,
    kind: value.kind,
    state,
    phase,
    vaultPath: value.vaultPath,
    vaultId: value.vaultId,
    parentId,
    source,
    createdAt: value.createdAt,
    startedAt,
    finishedAt,
    updatedAt: value.updatedAt,
    progress,
    scope,
    publishedNotBefore,
    documentStatus,
    items,
    result,
    error,
    retry,
    wait,
    recovery,
    checkpoint,
    retryOf,
    dismissedAt,
    retriedBy,
  };
}

function parseJobs(contents: string): CollectionJob[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== FILE_VERSION || !Array.isArray(parsed.jobs)) return null;
  const jobs: CollectionJob[] = [];
  for (const entry of parsed.jobs) {
    const job = parseStoredJob(entry);
    if (job === null) return null;
    jobs.push(job);
  }
  return jobs;
}

function byCreatedAtDescending(a: CollectionJob, b: CollectionJob): number {
  return b.createdAt.localeCompare(a.createdAt);
}
