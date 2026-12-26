// Broken, one large subscription blocks others, duplicate work runs twice, retries or cancellations fail, or interrupted work does not resume.
import { describe, expect, it } from 'vitest';
import { memoryJobRecords } from '../../support/job-records.js';
import type { JobExecutor } from '../../../src/domain/jobs/job-executor.js';
import { JobRunner, type JobLimits, type JobSettlement, type RetryPolicy } from '../../../src/domain/jobs/job-runner.js';
import { JobStore } from '../../../src/domain/jobs/job-store.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { HeldCaptures } from '../../support/held-captures.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { timersAfter } from '../../support/timers.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';

const VAULT_PATH = '/vaults/runner';
const VAULT_ID = 'vault-runner';
const T0 = Date.parse('2026-10-15T06:00:00.000Z');

interface TimerEntry {
  ms: number;
  run: () => void;
  cancelled: boolean;
}

function makeRunner(options: {
  executors: ReadonlyMap<string, JobExecutor>;
  store?: JobStore;
  limits?: Partial<JobLimits>;
  retry?: Partial<RetryPolicy>;
  clock?: () => Date;
  log?: ReturnType<typeof recordingLog>;
}) {
  const log = options.log ?? recordingLog();
  const now = options.clock ?? (() => new Date(T0));
  const records = memoryJobRecords(PRODUCT_SOURCES, { log, now });
  const store = options.store ?? records.jobs;
  const timers: TimerEntry[] = [];
  let seq = 0;
  const runner = new JobRunner({
    vaultPath: VAULT_PATH,
    vaultId: VAULT_ID,
    store,
    sources: PRODUCT_SOURCES,
    executors: options.executors,
    log,
    now,
    createId: () => `job-${++seq}`,
    timers: timersAfter((ms, run) => {
      const entry: TimerEntry = { ms, run, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    }),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.retry ? { retry: options.retry } : {}),
  });
  const fireTimers = () => {
    for (const entry of timers.splice(0)) {
      if (!entry.cancelled) entry.run();
    }
  };
  return { runner, store, records, log, timers, fireTimers };
}

describe('JobRunner', () => {
  it('runs discovery and capture lanes concurrently and round-robins capture batches', async () => {
    const holds = new HeldCaptures();
    const captureOrder: string[] = [];
    const discoveryStarted: string[] = [];

    const batchExecutor: JobExecutor = {
      lane: 'discovery',
      initialPhase: 'discover',
      classifyFailure: () => 'skip',
      async execute(job, context) {
        discoveryStarted.push(job.source.id ?? job.id);
        if (job.source.id === 'hold-discovery') {
          await holds.hold('discovery');
          return { kind: 'completed', result: { kind: 'check', outcome: 'empty' } };
        }
        const batchId = job.source.id ?? 'b';
        const childNumbers = batchId === 'a' ? ['1', '2', '3'] : ['1', '2'];
        const items = context.enqueueChildren(
          childNumbers.map((n) => ({
            kind: 'fake.item',
            source: { type: 'fake', id: `${batchId}-${n}`, url: `https://example.test/${batchId}-${n}`, title: `${batchId}-${n}` },
          })),
          'capture',
        );
        return { kind: 'waiting_children', items };
      },
    };

    const itemExecutor: JobExecutor = {
      lane: 'capture',
      initialPhase: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        const id = job.source.id!;
        captureOrder.push(id);
        await holds.hold(id);
        return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: `doc:${id}`, indexed: true } };
      },
    };

    const { runner } = makeRunner({
      executors: new Map([['fake.batch', batchExecutor], ['fake.item', itemExecutor]]),
      limits: { discovery: 1, capture: 1 },
    });

    const batchA = await runner.submit({
      kind: 'fake.batch', type: 'fake',
      source: { id: 'a', url: 'https://example.test/a', title: 'A' }, parentId: null,
    });
    const batchB = await runner.submit({
      kind: 'fake.batch', type: 'fake',
      source: { id: 'b', url: 'https://example.test/b', title: 'B' }, parentId: null,
    });
    const blockedDiscovery = await runner.submit({
      kind: 'fake.batch', type: 'fake',
      source: { id: 'hold-discovery', url: 'https://example.test/hold', title: 'Hold' }, parentId: null,
    });

    await holds.started('a-1');
    await holds.started('discovery');
    expect(discoveryStarted).toEqual(['a', 'b', 'hold-discovery']);

    holds.release('a-1');
    await holds.started('a-2');
    holds.release('a-2');
    await holds.started('b-1');
    holds.release('b-1');
    await holds.started('a-3');
    holds.release('a-3');
    await holds.started('b-2');
    holds.release('b-2');
    holds.release('discovery');

    const [doneA, doneB, doneDiscovery] = await Promise.all([
      runner.whenSettled(batchA.job.id),
      runner.whenSettled(batchB.job.id),
      runner.whenSettled(blockedDiscovery.job.id),
    ]);

    expect(captureOrder).toEqual(['a-1', 'a-2', 'b-1', 'a-3', 'b-2']);
    expect(doneA).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 3, done: 3, created: 3 } });
    expect(doneB).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 2, done: 2, created: 2 } });
    expect(doneDiscovery).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
    await runner.close();
  });

  it('deduplicates active jobs by key and allows resubmission after settlement', async () => {
    const holds = new HeldCaptures();
    let runs = 0;
    const itemExecutor: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        runs += 1;
        await holds.hold(`run-${runs}`);
        return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: `doc:${job.source.id}`, indexed: true } };
      },
    };
    const { runner } = makeRunner({ executors: new Map([['fake.item', itemExecutor]]) });

    const first = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'k1', url: 'https://example.test/k1', title: null }, parentId: null,
    });
    const duplicate = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'k1', url: 'https://example.test/k1', title: null }, parentId: null,
    });

    expect(first.deduplicated).toBe(false);
    expect(duplicate).toMatchObject({ deduplicated: true, job: { id: first.job.id } });

    await holds.started('run-1');
    holds.release('run-1');
    await runner.whenSettled(first.job.id);

    const second = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'k1', url: 'https://example.test/k1', title: null }, parentId: null,
    });
    expect(second.deduplicated).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);
    await holds.started('run-2');
    holds.release('run-2');
    await runner.whenSettled(second.job.id);
    expect(runs).toBe(2);
    await runner.close();
  });

  it('keeps the same deduplication key across close and resume for a custom non-source job kind', async () => {
    const log = recordingLog();
    const store = memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) }).jobs;
    const holds = new HeldCaptures();
    let runs = 0;
    const makeCustomExecutor = (): JobExecutor => ({
      lane: 'capture',
      dedupeKey: (job) => `custom:${job.source.url.toLowerCase()}`,
      classifyFailure: () => 'skip',
      async execute(job) {
        runs += 1;
        await holds.hold(`${job.source.id ?? 'x'}-${runs}`);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    });

    const first = makeRunner({
      store,
      log,
      executors: new Map([['custom.work', makeCustomExecutor()]]),
      limits: { capture: 1 },
    });
    const busy = await first.runner.submit({
      kind: 'custom.work', type: 'custom',
      source: { id: 'busy', url: 'https://example.test/Busy', title: null }, parentId: null,
    });
    await holds.started('busy-1');
    const target = await first.runner.submit({
      kind: 'custom.work', type: 'custom',
      source: { id: 'target', url: 'https://example.test/Target', title: null }, parentId: null,
    });

    const closing = first.runner.close();
    holds.release('busy-1');
    await closing;
    expect(store.get(busy.job.id)?.state).toBe('completed');
    expect(store.get(target.job.id)?.state).toBe('interrupted');

    const second = makeRunner({
      store,
      log,
      executors: new Map([['custom.work', makeCustomExecutor()]]),
      limits: { capture: 2 },
    });
    await second.runner.resume();
    await holds.started('target-2');

    const duplicate = await second.runner.submit({
      kind: 'custom.work', type: 'custom',
      source: { id: 'target-different-id', url: 'https://example.test/TARGET', title: null }, parentId: null,
    });
    expect(duplicate).toMatchObject({ deduplicated: true, job: { id: target.job.id } });

    holds.release('target-2');
    await second.runner.whenSettled(target.job.id);
    expect(runs).toBe(2);
    await second.runner.close();
  });

  it('retries retry_now failures with backoff until maxAttempts and fails skip errors immediately', async () => {
    let attempts = 0;
    const executor: JobExecutor = {
      lane: 'capture',
      classifyFailure: (_job, error) => (error.code === 'transient' ? 'retry_now' : 'skip'),
      async execute(job) {
        if (job.source.id === 'permanent') {
          throw new CollectorError('permanent_error', '永久失敗');
        }
        attempts += 1;
        throw new CollectorError('transient', '暫時失敗');
      },
    };
    const { runner, timers, fireTimers } = makeRunner({
      executors: new Map([['fake.item', executor]]),
      retry: { maxAttempts: 3, delaysMs: [10_000, 40_000] },
    });

    const permanent = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'permanent', url: 'https://example.test/permanent', title: null }, parentId: null,
    });
    expect(await runner.whenSettled(permanent.job.id)).toMatchObject({
      state: 'failed',
      error: { code: 'permanent_error', message: '永久失敗' },
    });

    const retrying = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'retry', url: 'https://example.test/retry', title: null }, parentId: null,
    });
    await eventually(() => expect(runner.get(retrying.job.id).retry?.attempts).toBe(1));
    expect(timers.map((t) => t.ms)).toEqual([10_000]);

    fireTimers();
    await eventually(() => expect(runner.get(retrying.job.id).retry?.attempts).toBe(2));
    expect(timers.map((t) => t.ms)).toEqual([40_000]);

    fireTimers();
    const final = await runner.whenSettled(retrying.job.id);
    expect(attempts).toBe(3);
    expect(final).toMatchObject({
      state: 'failed',
      retry: { attempts: 3, maxAttempts: 3 },
      error: { code: 'transient', message: '暫時失敗（已嘗試 3 次）' },
    });
    await runner.close();
  });

  it('cancels queued jobs immediately and reports stopReason to running jobs', async () => {
    const holds = new HeldCaptures();
    const executor: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job, context) {
        await holds.hold(job.source.id!);
        const reason = context.stopReason();
        if (reason) return { kind: 'skipped', reason };
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    };
    const { runner } = makeRunner({
      executors: new Map([['fake.item', executor]]),
      limits: { capture: 1 },
    });

    const running = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'running', url: 'https://example.test/running', title: null }, parentId: null,
    });
    const queued = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'queued', url: 'https://example.test/queued', title: null }, parentId: null,
    });

    await holds.started('running');
    runner.stop(queued.job.id, 'subscription_paused');
    runner.stop(running.job.id, 'subscription_removed');
    holds.release('running');

    expect(await runner.whenSettled(queued.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    expect(await runner.whenSettled(running.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_removed' },
    });
    await runner.close();
  });

  it('settles a waiting_children parent with partial outcome when one child fails', async () => {
    const parentExecutor: JobExecutor = {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      async execute(_job, context) {
        const items = context.enqueueChildren([
          { kind: 'fake.item', source: { type: 'fake', id: 'ok', url: 'https://example.test/ok', title: 'OK' } },
          { kind: 'fake.item', source: { type: 'fake', id: 'bad', url: 'https://example.test/bad', title: 'Bad' } },
        ], 'capture');
        return { kind: 'waiting_children', items };
      },
    };
    const childExecutor: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        if (job.source.id === 'bad') throw new CollectorError('bad_item', '項目壞了');
        return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: 'doc:ok', indexed: true } };
      },
    };
    const { runner } = makeRunner({
      executors: new Map([['fake.parent', parentExecutor], ['fake.item', childExecutor]]),
      limits: { discovery: 1, capture: 2 },
    });

    const parent = await runner.submit({
      kind: 'fake.parent', type: 'fake',
      source: { id: 'p1', url: 'https://example.test/p1', title: 'Parent' }, parentId: null,
    });

    const settled = await runner.whenSettled(parent.job.id);
    expect(settled).toMatchObject({
      state: 'completed',
      result: { outcome: 'partial' },
      progress: { total: 2, done: 2, created: 1, failed: 1 },
    });
    await runner.close();
  });

  it('resumes known interrupted jobs, honors skipOnResume with children, and warns on unknown kinds', async () => {
    const log = recordingLog();
    const store = memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) }).jobs;
    const holds = new HeldCaptures();

    const firstParent: JobExecutor = {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      async execute(_job, context) {
        const items = context.enqueueChildren([
          { kind: 'fake.item', source: { type: 'fake', id: 'c1', url: 'https://example.test/c1', title: 'C1' } },
          { kind: 'fake.item', source: { type: 'fake', id: 'c2', url: 'https://example.test/c2', title: 'C2' } },
        ], 'capture');
        return { kind: 'waiting_children', items };
      },
    };
    const firstItem: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        await holds.hold(job.source.id!);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    };
    const orphanExecutor: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        await holds.hold(job.source.id!);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    };

    const first = makeRunner({
      store,
      log,
      executors: new Map([
        ['fake.parent', firstParent],
        ['fake.item', firstItem],
        ['orphan.item', orphanExecutor],
      ]),
      limits: { discovery: 1, capture: 1 },
    });

    const skippedParent = await first.runner.submit({
      kind: 'fake.parent', type: 'fake',
      source: { id: 'skip-me', url: 'https://example.test/skip', title: 'Skip' }, parentId: null,
    });
    await holds.started('c1');
    const keepItem = await first.runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'keep-me', url: 'https://example.test/keep', title: 'Keep' }, parentId: null,
    });
    const orphanJob = await first.runner.submit({
      kind: 'orphan.item', type: 'orphan',
      source: { id: 'orphan-1', url: 'https://example.test/orphan', title: 'Orphan' }, parentId: null,
    });
    const queuedChildId = first.runner.get(skippedParent.job.id).items![1]!.jobId!;

    const closing = first.runner.close();
    holds.release('c1');
    await closing;

    expect(store.get(skippedParent.job.id)?.state).toBe('interrupted');
    expect(store.get(queuedChildId)?.state).toBe('interrupted');

    const executedAfterResume: string[] = [];
    const resumedParent: JobExecutor = {
      lane: 'discovery',
      classifyFailure: () => 'skip',
      skipOnResume: async (job) => (job.source.id === 'skip-me' ? 'subscription_paused' : null),
      async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'empty' } }; },
    };
    const resumedItem: JobExecutor = {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute(job) {
        executedAfterResume.push(job.source.id!);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    };

    const second = makeRunner({
      store,
      log,
      executors: new Map([['fake.parent', resumedParent], ['fake.item', resumedItem]]),
    });
    await second.runner.resume();

    expect(await second.runner.whenSettled(keepItem.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(second.runner.get(skippedParent.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    expect(second.runner.get(queuedChildId)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    expect(executedAfterResume).toEqual(['keep-me']);
    expect(second.runner.get(orphanJob.job.id)).toMatchObject({ kind: 'orphan.item', state: 'interrupted' });
    expect(log.records).toContainEqual(expect.objectContaining({ level: 'warn', message: expect.stringContaining('orphan.item') }));
    await second.runner.close();
  });

  it('holds the dedupe key and keeps whenSettled pending until onBeforeSettle listeners resolve, then releases and settles', async () => {
    const { runner } = makeRunner({ executors: new Map() });
    runner.registerExecutor('fake.item', {
      lane: 'capture',
      classifyFailure: () => 'skip',
      async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'created' } }; },
    });

    let releaseListener!: () => void;
    let enteredListener!: () => void;
    const listenerEntered = new Promise<void>((resolve) => { enteredListener = resolve; });
    const seen: JobSettlement[] = [];
    const unsubscribe = runner.onBeforeSettle(async (settlement) => {
      seen.push(settlement);
      enteredListener();
      await new Promise<void>((resolve) => { releaseListener = resolve; });
    });

    const first = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'same-key', url: 'https://example.test/same-key', title: 'Same' }, parentId: null,
    });
    let settled = false;
    const settledPromise = runner.whenSettled(first.job.id).then((job) => { settled = true; return job; });

    await listenerEntered;
    expect(settled).toBe(false);
    expect(runner.get(first.job.id).state).toBe('running');
    const duplicate = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'same-key', url: 'https://example.test/same-key', title: 'Same' }, parentId: null,
    });
    expect(duplicate).toMatchObject({ deduplicated: true, job: { id: first.job.id } });

    releaseListener();
    const done = await settledPromise;
    expect(settled).toBe(true);
    expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: 'completed', stopped: false, finishedAt: done.finishedAt });

    unsubscribe();
    const next = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'same-key', url: 'https://example.test/same-key', title: 'Same' }, parentId: null,
    });
    expect(next.deduplicated).toBe(false);
    await runner.whenSettled(next.job.id);
    expect(seen).toHaveLength(1);
    await runner.close();
  });

  it('passes unwrapped sourceError with retry_next_check on exhausted retries and emits listener events before job.failed', async () => {
    const { runner, records, fireTimers } = makeRunner({
      executors: new Map([['fake.item', {
        lane: 'capture',
        classifyFailure: () => 'retry_now',
        async execute() { throw new CollectorError('network_error', '暫時無法連線。'); },
      }]]),
      retry: { maxAttempts: 2, delaysMs: [1_000] },
    });

    const settlements: JobSettlement[] = [];
    runner.onBeforeSettle((settlement, context) => {
      settlements.push(settlement);
      if (settlement.kind === 'failed') {
        context.emitEvent({
          eventType: 'subscription.item_failed',
          errorCode: settlement.sourceError.code,
          message: settlement.sourceError.message,
        });
      }
    });

    const submitted = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'flaky', url: 'https://example.test/flaky', title: 'Flaky' }, parentId: null,
    });
    await eventually(() => expect(runner.get(submitted.job.id).retry?.attempts).toBe(1));
    fireTimers();
    const failed = await runner.whenSettled(submitted.job.id);

    expect(failed).toMatchObject({ state: 'failed', error: { code: 'network_error', message: '暫時無法連線。（已嘗試 2 次）' } });
    expect(settlements).toEqual([expect.objectContaining({
      kind: 'failed',
      failureClass: 'retry_next_check',
      sourceError: { code: 'network_error', message: '暫時無法連線。' },
      error: { code: 'network_error', message: '暫時無法連線。（已嘗試 2 次）' },
      stopped: false,
    })]);
    const types = (await records.views.query({ jobId: submitted.job.id, limit: 20 }, { vaultPath: VAULT_PATH })).events.map((event) => event.eventType);
    const itemFailedIndex = types.indexOf('subscription.item_failed');
    const jobFailedIndex = types.indexOf('job.failed');
    expect(itemFailedIndex).toBeGreaterThanOrEqual(0);
    expect(jobFailedIndex).toBeGreaterThanOrEqual(0);
    expect(jobFailedIndex).toBeLessThan(itemFailedIndex);
    await runner.close();
  });

  it('reports stopped true before releasing stoppedRunning and settles even when an onBeforeSettle listener throws', async () => {
    const holds = new HeldCaptures();
    const log = recordingLog();
    const { runner } = makeRunner({
      log,
      executors: new Map([['fake.item', {
        lane: 'capture',
        classifyFailure: () => 'skip',
        async execute(job) {
          await holds.hold(job.source.id!);
          return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
        },
      }]]),
    });

    const observed: boolean[] = [];
    runner.onBeforeSettle(() => { throw new Error('sync listener failure'); });
    runner.onBeforeSettle(async () => { throw new Error('async listener failure'); });
    runner.onBeforeSettle((settlement) => { observed.push(settlement.stopped); });

    const submitted = await runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'stop-me', url: 'https://example.test/stop-me', title: 'Stop' }, parentId: null,
    });
    await holds.started('stop-me');
    runner.stop(submitted.job.id, 'subscription_paused');
    holds.release('stop-me');

    const settled = await runner.whenSettled(submitted.job.id);
    expect(settled.state).toBe('completed');
    expect(observed).toEqual([true]);
    expect(log.records.filter((record) => record.level === 'error' && record.message === 'Job settle listener failed')).toHaveLength(2);
    await runner.close();
  });

  it('waits for async onBeforeSettle listeners during resume() before returning and persists the settled state', async () => {
    const log = recordingLog();
    const store = memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) }).jobs;
    const holds = new HeldCaptures();

    const first = makeRunner({
      store,
      log,
      executors: new Map([['fake.item', {
        lane: 'capture',
        classifyFailure: () => 'skip',
        async execute(job) {
          await holds.hold(job.source.id!);
          return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
        },
      }]]),
    });
    const queued = await first.runner.submit({
      kind: 'fake.item', type: 'fake',
      source: { id: 'skip-on-resume', url: 'https://example.test/skip-on-resume', title: 'Skip' }, parentId: null,
    });
    await holds.started('skip-on-resume');
    const closing = first.runner.close();
    holds.release('skip-on-resume');
    await closing;
    store.interrupt(store.get(queued.job.id)!, '模擬崩潰。', { stop: 'crash' });
    expect(store.get(queued.job.id)?.state).toBe('interrupted');

    let entered!: () => void;
    let release!: () => void;
    const listenerEntered = new Promise<void>((resolve) => { entered = resolve; });
    const second = makeRunner({
      store,
      log,
      executors: new Map([['fake.item', {
        lane: 'capture',
        classifyFailure: () => 'skip',
        skipOnResume: async () => 'subscription_paused',
        async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'created' } }; },
      }]]),
    });
    second.runner.onBeforeSettle(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    });

    let resumeFinished = false;
    const resuming = second.runner.resume().then(() => { resumeFinished = true; });
    await listenerEntered;
    await flushMicrotasks();
    expect(resumeFinished).toBe(false);
    expect(store.get(queued.job.id)?.state).toBe('interrupted');

    release();
    await resuming;
    expect(resumeFinished).toBe(true);
    expect(store.get(queued.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    await second.runner.close();
  });

  it('does not settle a parent job a second time when a child settles while the parent is already in onBeforeSettle', async () => {
    const holds = new HeldCaptures();
    let childJobId = '';
    const { runner, records } = makeRunner({
      executors: new Map<string, JobExecutor>([
        ['fake.parent', {
          lane: 'discovery',
          classifyFailure: () => 'skip',
          async execute(_job, context) {
            const [item] = context.enqueueChildren([
              { kind: 'fake.item', source: { type: 'fake', id: 'c1', url: 'https://example.test/c1', title: 'C1' } },
            ], 'capture');
            childJobId = item!.jobId!;
            throw new CollectorError('parent_failed', '父工作失敗。');
          },
        }],
        ['fake.item', {
          lane: 'capture',
          classifyFailure: () => 'skip',
          async execute(job) {
            await holds.hold(job.source.id!);
            return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
          },
        }],
      ]),
    });

    const parentSettlements: Array<JobSettlement['kind']> = [];
    runner.onBeforeSettle((settlement) => {
      if (settlement.job.kind !== 'fake.parent') return;
      parentSettlements.push(settlement.kind);
      return (async () => {
        runner.stop(childJobId, 'subscription_paused');
        holds.release('c1');
        await runner.whenSettled(childJobId);
      })();
    });

    const submitted = await runner.submit({
      kind: 'fake.parent', type: 'fake',
      source: { id: 'p-fail', url: 'https://example.test/p-fail', title: 'Parent' }, parentId: null,
    });
    const settled = await runner.whenSettled(submitted.job.id);
    await runner.whenSettled(childJobId);

    expect(parentSettlements).toEqual(['failed']);
    expect(settled).toMatchObject({ state: 'failed', error: { code: 'parent_failed' } });
    const types = (await records.views.query({ jobId: submitted.job.id, limit: 20 }, { vaultPath: VAULT_PATH })).events
      .filter((event) => event.jobId === submitted.job.id)
      .map((event) => event.eventType);
    expect(types.filter((type) => type === 'job.failed' || type === 'job.completed')).toEqual(['job.failed']);
    await runner.close();
  });

  it('completes a parent check as skipped with its children\'s skipReason when every child is skipped', async () => {
    const { runner } = makeRunner({
      executors: new Map<string, JobExecutor>([
        ['fake.parent', {
          lane: 'discovery',
          classifyFailure: () => 'skip',
          async execute(_job, context) {
            const items = context.enqueueChildren([
              { kind: 'fake.item', source: { type: 'fake', id: 's1', url: 'https://example.test/s1', title: 'S1' } },
              { kind: 'fake.item', source: { type: 'fake', id: 's2', url: 'https://example.test/s2', title: 'S2' } },
            ], 'capture');
            return { kind: 'waiting_children', items };
          },
        }],
        ['fake.item', {
          lane: 'capture',
          classifyFailure: () => 'skip',
          async execute() {
            return { kind: 'skipped', reason: 'deleted' };
          },
        }],
      ]),
    });

    const submitted = await runner.submit({
      kind: 'fake.parent', type: 'fake',
      source: { id: 'p-skip', url: 'https://example.test/p-skip', title: 'Parent' }, parentId: null,
    });
    const settled = await runner.whenSettled(submitted.job.id);
    expect(settled.state).toBe('completed');
    expect(settled.result).toStrictEqual({ kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' });
    await runner.close();
  });

  it('does not deduplicate a new check into a stopped check that yielded its key and is waiting in onBeforeSettle', async () => {
    const holds = new HeldCaptures();
    const { runner } = makeRunner({
      executors: new Map<string, JobExecutor>([
        ['fake.check', {
          lane: 'discovery',
          dedupeKey: (job) => `check:${job.source.id ?? job.source.url}`,
          classifyFailure: () => 'skip',
          async execute(job, context) {
            await holds.hold(job.id);
            const reason = context.stopReason();
            if (reason) return { kind: 'skipped', reason };
            return { kind: 'completed', result: { kind: 'check', outcome: 'empty' } };
          },
        }],
      ]),
      limits: { discovery: 2 },
    });

    let enteredListener!: () => void;
    let releaseListener!: () => void;
    const listenerEntered = new Promise<void>((resolve) => { enteredListener = resolve; });
    const first = await runner.submit({
      kind: 'fake.check', type: 'fake',
      source: { id: 'sub-1', url: 'https://example.test/sub-1', title: 'Sub 1' }, parentId: null,
    });
    runner.onBeforeSettle(async (settlement) => {
      if (settlement.job.id !== first.job.id) return;
      enteredListener();
      await new Promise<void>((resolve) => { releaseListener = resolve; });
    });

    await holds.started(first.job.id);
    runner.stop(first.job.id, 'subscription_paused');
    runner.yieldKey('check:sub-1');
    holds.release(first.job.id);
    await listenerEntered;

    let firstSettled = false;
    const firstSettledPromise = runner.whenSettled(first.job.id).then((job) => { firstSettled = true; return job; });
    await flushMicrotasks();
    expect(firstSettled).toBe(false);

    const second = await runner.submit({
      kind: 'fake.check', type: 'fake',
      source: { id: 'sub-1', url: 'https://example.test/sub-1', title: 'Sub 1' }, parentId: null,
    });
    expect(second.deduplicated).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);

    await holds.started(second.job.id);
    releaseListener();
    await firstSettledPromise;
    expect(firstSettled).toBe(true);

    const duplicateWhileSecondRuns = await runner.submit({
      kind: 'fake.check', type: 'fake',
      source: { id: 'sub-1', url: 'https://example.test/sub-1', title: 'Sub 1' }, parentId: null,
    });
    expect(duplicateWhileSecondRuns).toMatchObject({ deduplicated: true, job: { id: second.job.id } });

    holds.release(second.job.id);
    await runner.whenSettled(second.job.id);
    await runner.close();
  });
});
