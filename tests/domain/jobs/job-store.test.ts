// Broken, persisted job files lose results, fail to quarantine corrupt data, drop interrupted jobs at the retention limit, or leak jobs across Vaults.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import type { CollectionJob } from '../../../src/shared/jobs/job-types.js';
import { CHECK_JOB_TRIGGERS, JOB_PHASES, JOB_STATES, JOB_STOP_KINDS, SKIP_REASONS } from '../../../src/shared/jobs/job-values.js';
import { TestResources } from '../../support/job-harness.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { flushMicrotasks } from '../../support/wait.js';

const writeControl = vi.hoisted(() => ({
  onWrite: null as ((run: () => Promise<void>) => Promise<void>) | null,
}));

vi.mock('../../../src/shared/lib/json-file.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/shared/lib/json-file.js')>();
  return {
    ...original,
    writeTextFile: async (...args: Parameters<typeof original.writeTextFile>) => {
      const run = () => original.writeTextFile(...args);
      return writeControl.onWrite ? writeControl.onWrite(run) : run();
    },
  };
});

const NO_EVENTS = { event: () => undefined };
const CORRUPT_CLOCK = () => new Date('2026-10-15T01:02:03.456Z');
const resources = new TestResources();

afterEach(async () => {
  writeControl.onWrite = null;
  await resources.dispose();
});

function storedJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'job-1',
    kind: 'youtube.video',
    state: 'completed',
    phase: null,
    vaultPath: '/vault',
    vaultId: 'vault-id',
    parentId: null,
    source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: 'Title', publisher: null },
    createdAt: '2026-10-15T06:00:00.000Z',
    startedAt: '2026-10-15T06:00:01.000Z',
    finishedAt: '2026-10-15T06:00:02.000Z',
    updatedAt: '2026-10-15T06:00:02.000Z',
    progress: null,
    scope: null,
    publishedNotBefore: null,
    documentStatus: 'published',
    items: null,
    result: { kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true },
    error: null,
    retry: null,
    wait: null,
    recovery: null,
    checkpoint: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
    ...overrides,
  };
}

function record(overrides: Partial<CollectionJob>): CollectionJob {
  return {
    id: 'job-1',
    kind: 'youtube.video',
    state: 'completed',
    phase: null,
    vaultPath: '/vault',
    vaultId: 'vault-id',
    parentId: null,
    source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: null, publisher: null },
    createdAt: '2026-10-15T06:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-10-15T06:00:00.000Z',
    progress: null,
    scope: null,
    publishedNotBefore: null,
    documentStatus: null,
    items: null,
    result: null,
    error: null,
    retry: null,
    wait: null,
    recovery: null,
    checkpoint: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
    ...overrides,
  };
}

function payloadWith(job: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, jobs: [job] });
}

describe('JobStore persistence', () => {
  it('loads all five discriminated JobResult kinds faithfully', async () => {
    const directory = await resources.tempDir('xr-job-store-valid-');
    const payload = {
      version: 1,
      jobs: [
        storedJob({ id: 'valid-item', result: { kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true } }),
        storedJob({ id: 'valid-add', kind: 'youtube.channel-add', result: { kind: 'add', outcome: 'created', subscriptionId: 'UC1', followUpJobId: 'check-1' } }),
        storedJob({ id: 'valid-check', kind: 'youtube.channel', result: { kind: 'check', outcome: 'empty' } }),
        storedJob({ id: 'valid-skipped', result: { kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' } }),
        storedJob({ id: 'valid-failed', state: 'failed', result: { kind: 'failed', outcome: 'failed' } }),
      ],
    };
    await writeFile(path.join(directory, 'jobs.json'), JSON.stringify(payload), 'utf8');

    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));
    const ids = store.list('/vault', 'vault-id').map((job) => job.id).sort();
    expect(ids).toEqual(['valid-add', 'valid-check', 'valid-failed', 'valid-item', 'valid-skipped']);
    expect(store.get('valid-item')?.result).toEqual({ kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true });
    expect(store.get('valid-add')?.result).toEqual({ kind: 'add', outcome: 'created', subscriptionId: 'UC1', followUpJobId: 'check-1' });
    expect(store.get('valid-check')?.result).toEqual({ kind: 'check', outcome: 'empty' });
    expect(store.get('valid-skipped')?.result).toEqual({ kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' });
    expect(store.get('valid-failed')?.result).toEqual({ kind: 'failed', outcome: 'failed' });
  });

  const missingNullableFields = storedJob();
  delete missingNullableFields.scope;
  delete missingNullableFields.retry;
  delete missingNullableFields.wait;
  delete missingNullableFields.recovery;
  delete missingNullableFields.checkpoint;
  delete missingNullableFields.retryOf;
  const missingPublisher = storedJob({
    source: { type: 'youtube', id: 'v1', url: 'https://www.youtube.com/watch?v=v1', title: null },
  });
  const missingCreatedAt = storedJob();
  delete missingCreatedAt.createdAt;
  const missingKind = storedJob();
  delete missingKind.kind;

  it.each<[string, string]>([
    ['empty file', ''],
    ['non-array jobs field', '{"version":1,"jobs":"broken"}'],
    ['unsupported version', '{"version":99,"jobs":[]}'],
    ['missing nullable fields', payloadWith(missingNullableFields)],
    ['missing source.publisher', payloadWith(missingPublisher)],
    ['checkpoint without kind', payloadWith(storedJob({ state: 'interrupted', phase: 'save', result: null, checkpoint: { savedDocumentId: 'youtube:v1' } }))],
    ['illegal item skipReason on created outcome', payloadWith(storedJob({
      kind: 'youtube.channel',
      phase: 'capture',
      result: null,
      items: [{ sourceId: 'v1', title: 'V', url: 'https://www.youtube.com/watch?v=v1', jobId: 'j1', state: 'completed', outcome: 'created', skipReason: 'deleted', error: null, retry: null, wait: null }],
    }))],
    ['missing createdAt', payloadWith(missingCreatedAt)],
    ['missing kind', payloadWith(missingKind)],
    ['invalid state', payloadWith(storedJob({ state: 'bogus' }))],
    ['invalid phase', payloadWith(storedJob({ state: 'running', phase: 'unknown', result: null }))],
    ['missing result kind discriminant', payloadWith(storedJob({ result: { outcome: 'created', documentId: 'youtube:v2', indexed: true } }))],
    ['mismatched check kind and outcome', payloadWith(storedJob({ result: { kind: 'check', outcome: 'failed' } }))],
    ['mismatched skipped kind and outcome', payloadWith(storedJob({ result: { kind: 'skipped', outcome: 'created', skipReason: 'deleted' } }))],
    ['mismatched failed kind and outcome', payloadWith(storedJob({ result: { kind: 'failed', outcome: 'created' } }))],
  ])('quarantines jobs.json as corrupt when it has %s', async (_label, contents) => {
    const directory = await resources.tempDir('xr-job-store-invalid-');
    await writeFile(path.join(directory, 'jobs.json'), contents, 'utf8');
    const log = recordingLog();

    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, log, CORRUPT_CLOCK));
    expect(store.list('/vault', 'vault-id')).toEqual([]);
    expect(await readdir(directory)).toEqual(['jobs.json.corrupt-2026-10-15T01-02-03-456Z']);
    expect(await readFile(path.join(directory, 'jobs.json.corrupt-2026-10-15T01-02-03-456Z'), 'utf8')).toBe(contents);
    expect(log.records).toContainEqual(expect.objectContaining({
      level: 'error',
      source: 'jobs',
      message: expect.stringContaining('jobs.json.corrupt-'),
    }));
  });

  it('writes fresh jobs cleanly after quarantining a corrupt file', async () => {
    const directory = await resources.tempDir('xr-job-store-recover-');
    await writeFile(path.join(directory, 'jobs.json'), '{not-json', 'utf8');
    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog(), CORRUPT_CLOCK));
    store.put(record({ id: 'fresh-1', state: 'completed' }));
    await store.flush();

    const reopened = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));
    expect(reopened.list('/vault', 'vault-id').map((job) => job.id)).toEqual(['fresh-1']);
  });

  it('round-trips every declared JobState, JobPhase, SkipReason, CheckJobTrigger and JobStopKind and marks unfinished jobs interrupted on open', async () => {
    const directory = await resources.tempDir('xr-job-store-values-');
    const jobs = [
      ...JOB_STATES.map((state, index) => storedJob({
        id: `state-${index}`,
        state,
        result: state === 'completed' ? { kind: 'item', outcome: 'created', documentId: 'youtube:v1', indexed: true }
          : state === 'failed' ? { kind: 'failed', outcome: 'failed' } : null,
      })),
      ...JOB_PHASES.map((phase, index) => storedJob({ id: `phase-${index}`, state: 'running', phase, result: null })),
      ...SKIP_REASONS.map((skipReason, index) => storedJob({
        id: `skip-${index}`,
        result: { kind: 'skipped', outcome: 'skipped', skipReason },
      })),
      ...CHECK_JOB_TRIGGERS.map((trigger, index) => storedJob({
        id: `trigger-${index}`,
        kind: 'youtube.channel',
        scope: { trigger },
        result: { kind: 'check', outcome: 'empty' },
      })),
      ...JOB_STOP_KINDS.map((lastStop, index) => storedJob({
        id: `stop-${index}`,
        state: 'interrupted',
        result: null,
        recovery: {
          resumedCount: 0,
          uncleanStops: 1,
          lastInterruptedAt: '2026-10-15T06:00:01.000Z',
          lastResumedAt: null,
          lastStop,
        },
      })),
    ];
    await writeFile(path.join(directory, 'jobs.json'), JSON.stringify({ version: 1, jobs }), 'utf8');

    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));
    expect(store.list('/vault', 'vault-id')).toHaveLength(jobs.length);
    expect(store.get('state-0')?.state).toBe('interrupted');
    expect(store.get('state-1')?.state).toBe('interrupted');
    for (const [index, phase] of JOB_PHASES.entries()) {
      expect(store.get(`phase-${index}`)?.phase).toBe(phase);
    }
    for (const [index, skipReason] of SKIP_REASONS.entries()) {
      expect(store.get(`skip-${index}`)?.result).toMatchObject({ kind: 'skipped', skipReason });
    }
    for (const [index, trigger] of CHECK_JOB_TRIGGERS.entries()) {
      expect(store.get(`trigger-${index}`)?.scope).toEqual({ trigger });
    }
    for (const [index, lastStop] of JOB_STOP_KINDS.entries()) {
      expect(store.get(`stop-${index}`)?.recovery?.lastStop).toBe(lastStop);
    }
  });

  it('keeps interrupted jobs when finished jobs exceed the 1,000-record retention limit', () => {
    const store = JobStore.memory(PRODUCT_SOURCES, NO_EVENTS, recordingLog());
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString();
    store.put(record({ id: 'oldest-interrupted', state: 'interrupted', phase: 'capture', createdAt: at(0), updatedAt: at(0) }));
    store.put(record({ id: 'oldest-completed', state: 'completed', phase: 'capture', createdAt: at(1), updatedAt: at(1) }));
    for (let index = 0; index < 1000; index += 1) {
      store.put(record({ id: `completed-${index}`, state: 'completed', phase: 'capture', createdAt: at(2 + index), updatedAt: at(2 + index) }));
    }

    expect(store.get('oldest-interrupted')).toMatchObject({ state: 'interrupted' });
    expect(store.get('oldest-completed')).toBeUndefined();
    expect(store.list('/vault', 'vault-id')).toHaveLength(1001);
  });

  it('isolates listed jobs by both vaultPath and vaultId', () => {
    const store = JobStore.memory(PRODUCT_SOURCES, NO_EVENTS, recordingLog());
    store.put(record({ id: 'vault-a', vaultPath: '/vaults/a', vaultId: 'id-a' }));
    store.put(record({ id: 'other-path', vaultPath: '/vaults/b', vaultId: 'id-a' }));
    store.put(record({ id: 'other-id', vaultPath: '/vaults/a', vaultId: 'id-b' }));

    expect(store.list('/vaults/a', 'id-a').map((job) => job.id)).toEqual(['vault-a']);
    expect(store.list('/vaults/b', 'id-a').map((job) => job.id)).toEqual(['other-path']);
    expect(store.list('/vaults/a', 'id-b').map((job) => job.id)).toEqual(['other-id']);
  });

  it('commits a batch atomically and neither mutates store state nor notifies on write failure', async () => {
    const directory = await resources.tempDir('xr-job-store-commit-');
    const changes: Array<{ kind: string; id?: string; state?: string }> = [];
    const store = resources.trackStore(await JobStore.open(
      directory,
      PRODUCT_SOURCES,
      NO_EVENTS,
      recordingLog(),
      undefined,
      (change) => changes.push(change),
    ));
    const original = record({ id: 'job-1', state: 'failed' });
    await store.commit([original]);
    changes.length = 0;

    await rm(directory, { recursive: true, force: true });
    await writeFile(directory, '');
    const retried = record({ id: 'job-2', state: 'queued', retryOf: 'job-1' });
    const updatedOriginal = record({ id: 'job-1', state: 'failed', retriedBy: 'job-2' });
    await expect(store.commit([retried, updatedOriginal])).rejects.toMatchObject({ code: 'jobs_write_failed' });
    expect(store.get('job-2')).toBeUndefined();
    expect(store.get('job-1')?.retriedBy).toBeNull();
    expect(changes).toEqual([]);

    await rm(directory, { force: true });
    await mkdir(directory);
    await store.commit([retried, updatedOriginal]);
    expect(store.get('job-2')).toMatchObject({ id: 'job-2', state: 'queued', retryOf: 'job-1' });
    expect(store.get('job-1')?.retriedBy).toBe('job-2');
    expect(changes).toEqual([
      { kind: 'job', id: 'job-2', parentId: null, state: 'queued' },
      { kind: 'job', id: 'job-1', parentId: null, state: 'failed' },
    ]);
    const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
    expect(onDisk.map((job) => job.id).sort()).toEqual(['job-1', 'job-2']);
  });

  it('serializes commit() with concurrent put() and waits for in-flight commits in flush()', async () => {
    const directory = await resources.tempDir('xr-job-store-serial-');
    const store = resources.trackStore(await JobStore.open(directory, PRODUCT_SOURCES, NO_EVENTS, recordingLog()));

    let inFlight = 0;
    let maxInFlight = 0;
    let commitWriteEntered!: () => void;
    let releaseCommitWrite!: () => void;
    const entered = new Promise<void>((resolve) => { commitWriteEntered = resolve; });
    const hold = new Promise<void>((resolve) => { releaseCommitWrite = resolve; });
    let holdFirst = true;

    writeControl.onWrite = async (run) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (holdFirst) {
          holdFirst = false;
          commitWriteEntered();
          await hold;
        }
        await run();
      } finally {
        inFlight -= 1;
      }
    };

    const committing = store.commit([record({ id: 'committed-1', state: 'queued' })]);
    await entered;

    let flushDone = false;
    const flushingBeforePut = store.flush().then(() => { flushDone = true; });
    await flushMicrotasks();
    expect(flushDone).toBe(false);

    store.put(record({ id: 'put-2', state: 'running' }));
    await flushMicrotasks();
    expect(maxInFlight).toBe(1);

    releaseCommitWrite();
    await committing;
    await flushingBeforePut;
    await store.flush();

    expect(maxInFlight).toBe(1);
    const onDisk = JSON.parse(await readFile(path.join(directory, 'jobs.json'), 'utf8')).jobs as CollectionJob[];
    expect(onDisk.map((job) => job.id).sort()).toEqual(['committed-1', 'put-2']);
  });
});
