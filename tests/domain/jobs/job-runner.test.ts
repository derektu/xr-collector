// Broken, discovery and capture block each other, duplicate work runs twice, retries or cancellations fail, or settlement listeners race with job completion.
import { afterEach, describe, expect, it } from 'vitest';
import type { JobExecutor } from '../../../src/domain/jobs/job-executor.js';
import { JobRunner, type JobLimits, type JobSettlement, type RetryPolicy } from '../../../src/domain/jobs/job-runner.js';
import type { JobStore } from '../../../src/domain/jobs/job-store.js';
import { CollectionPause } from '../../../src/shared/jobs/collection-pause.js';
import { CollectorError } from '../../../src/shared/lib/collector-error.js';
import { HeldCaptures } from '../../support/held-captures.js';
import { TestResources, createManualClock, linkJobChanges, waitForJobSettled } from '../../support/job-harness.js';
import { ONLINE_CONNECTIVITY } from '../../support/job-manager.js';
import { memoryJobRecords } from '../../support/job-records.js';
import { recordingLog } from '../../support/log.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';
import { eventually, flushMicrotasks } from '../../support/wait.js';

const VAULT_PATH = '/vaults/runner';
const VAULT_ID = 'vault-runner';
const T0 = Date.parse('2026-10-15T06:00:00.000Z');
const resources = new TestResources();

afterEach(async () => {
  await resources.dispose();
});

function heldCaptures(): HeldCaptures {
  const holds = new HeldCaptures();
  resources.onDispose(() => {
    for (const id of holds.running()) holds.release(id);
  });
  return holds;
}

function listenerGate() {
  let entered!: () => void;
  let release: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  return {
    started,
    wait() {
      entered();
      return new Promise<void>((resolve) => {
        release = resolve;
        resources.onDispose(() => resolve());
      });
    },
    release() {
      release?.();
    },
  };
}

function fakeExecutor(overrides: Partial<JobExecutor> & Pick<JobExecutor, 'execute'>): JobExecutor {
  return {
    lane: 'capture',
    classifyFailure: () => 'skip',
    ...overrides,
  };
}

function parentOf(
  children: readonly string[],
  options: Partial<Omit<JobExecutor, 'execute'>> & {
    afterEnqueue?: (jobIds: string[]) => Promise<void> | void;
  } = {},
): JobExecutor {
  const { afterEnqueue, ...executorOptions } = options;
  return fakeExecutor({
    lane: 'discovery',
    ...executorOptions,
    async execute(_job, context) {
      const items = context.enqueueChildren(
        children.map((id) => ({
          kind: 'fake.item',
          source: { type: 'fake', id, url: `https://example.test/${id}`, title: id },
        })),
        'capture',
      );
      if (afterEnqueue) await afterEnqueue(items.map((item) => item.jobId!));
      return { kind: 'waiting_children', items };
    },
  });
}

function submitFake(
  runner: JobRunner,
  id: string,
  options: { kind?: string; type?: string; url?: string; title?: string | null } = {},
) {
  return runner.submit({
    kind: options.kind ?? 'fake.item',
    type: options.type ?? 'fake',
    source: { id, url: options.url ?? `https://example.test/${id}`, title: options.title ?? id },
    parentId: null,
  });
}

function makeRunner(options: {
  executors?: ReadonlyMap<string, JobExecutor>;
  store?: JobStore;
  limits?: Partial<JobLimits>;
  retry?: Partial<RetryPolicy>;
  log?: ReturnType<typeof recordingLog>;
} = {}) {
  const log = options.log ?? recordingLog();
  const clock = createManualClock(T0);
  const records = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log, now: clock.now }));
  const store = options.store ?? records.jobs;
  let seq = 0;
  const runner = resources.track(new JobRunner({
    vaultPath: VAULT_PATH,
    vaultId: VAULT_ID,
    store,
    sources: PRODUCT_SOURCES,
    log,
    now: clock.now,
    createId: () => `job-${++seq}`,
    timers: clock.timers,
    pause: new CollectionPause(),
    connectivity: ONLINE_CONNECTIVITY,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.retry ? { retry: options.retry } : {}),
  }));
  for (const [kind, executor] of options.executors ?? []) {
    runner.registerExecutor(kind, executor);
  }
  linkJobChanges(runner, store);
  return { runner, store, records, log, timers: clock.entries, fireTimers: clock.fireAll };
}

describe('JobRunner', () => {
  it('runs discovery and capture lanes concurrently, bounds concurrent captures to 2, and rotates capture batches', async () => {
    const holds = heldCaptures();
    const captureOrder: string[] = [];
    const discoveryStarted: string[] = [];

    const batchExecutor = fakeExecutor({
      lane: 'discovery',
      initialPhase: 'discover',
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
    });
    const itemExecutor = fakeExecutor({
      initialPhase: 'capture',
      async execute(job) {
        const id = job.source.id!;
        captureOrder.push(id);
        await holds.hold(id);
        return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: `doc:${id}`, indexed: true } };
      },
    });

    const { runner } = makeRunner({
      executors: new Map([['fake.batch', batchExecutor], ['fake.item', itemExecutor]]),
      limits: { discovery: 1, capture: 2 },
    });

    const batchA = await submitFake(runner, 'a', { kind: 'fake.batch' });
    const batchB = await submitFake(runner, 'b', { kind: 'fake.batch' });
    const blockedDiscovery = await submitFake(runner, 'hold-discovery', { kind: 'fake.batch' });

    await holds.started('discovery');
    await eventually(() => expect(holds.running().filter((name) => name !== 'discovery')).toHaveLength(2));
    expect(discoveryStarted).toEqual(['a', 'b', 'hold-discovery']);

    while (captureOrder.length < 5 || holds.running().some((name) => name !== 'discovery')) {
      const runningCaptures = holds.running().filter((name) => name !== 'discovery');
      expect(runningCaptures.length).toBeLessThanOrEqual(2);
      if (runningCaptures.length === 0) {
        await holds.any();
        continue;
      }
      holds.release(runningCaptures[0]!);
      await flushMicrotasks();
    }
    holds.release('discovery');

    const [doneA, doneB, doneDiscovery] = await Promise.all([
      waitForJobSettled(runner, batchA.job.id),
      waitForJobSettled(runner, batchB.job.id),
      waitForJobSettled(runner, blockedDiscovery.job.id),
    ]);

    expect(captureOrder.slice(0, 4)).toEqual(expect.arrayContaining(['a-1', 'b-1']));
    expect(doneA).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 3, done: 3, created: 3 } });
    expect(doneB).toMatchObject({ state: 'completed', result: { outcome: 'created' }, progress: { total: 2, done: 2, created: 2 } });
    expect(doneDiscovery).toMatchObject({ state: 'completed', result: { outcome: 'empty' } });
    expect(doneDiscovery.result).not.toHaveProperty('skipReason');
  });

  it('deduplicates active jobs by key and allows resubmission after settlement', async () => {
    const holds = heldCaptures();
    let runs = 0;
    const { runner } = makeRunner({
      executors: new Map([['fake.item', fakeExecutor({
        async execute(job) {
          runs += 1;
          await holds.hold(`run-${runs}`);
          return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: `doc:${job.source.id}`, indexed: true } };
        },
      })]]),
    });

    const first = await submitFake(runner, 'k1');
    const duplicate = await submitFake(runner, 'k1');
    expect(first.deduplicated).toBe(false);
    expect(duplicate).toMatchObject({ deduplicated: true, job: { id: first.job.id } });

    await holds.started('run-1');
    holds.release('run-1');
    await waitForJobSettled(runner, first.job.id);

    const second = await submitFake(runner, 'k1');
    expect(second.deduplicated).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);
    await holds.started('run-2');
    holds.release('run-2');
    await waitForJobSettled(runner, second.job.id);
    expect(runs).toBe(2);
  });

  it('keeps the same standard jobKey deduplication across close and resume for a non-source job kind', async () => {
    const log = recordingLog();
    const store = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) })).jobs;
    const holds = heldCaptures();
    let runs = 0;
    const customExecutor = () => fakeExecutor({
      async execute(job) {
        runs += 1;
        await holds.hold(`${job.source.id ?? 'x'}-${runs}`);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    });

    const first = makeRunner({ store, log, executors: new Map([['custom.work', customExecutor()]]), limits: { capture: 1 } });
    const busy = await submitFake(first.runner, 'busy', { kind: 'custom.work', type: 'custom', url: 'https://example.test/Busy' });
    await holds.started('busy-1');
    const target = await submitFake(first.runner, 'target', { kind: 'custom.work', type: 'custom', url: 'https://example.test/Target' });

    const closing = first.runner.close();
    holds.release('busy-1');
    await closing;
    expect(store.get(busy.job.id)?.state).toBe('completed');
    expect(store.get(target.job.id)?.state).toBe('interrupted');

    const second = makeRunner({ store, log, executors: new Map([['custom.work', customExecutor()]]), limits: { capture: 2 } });
    await second.runner.resume();
    await holds.started('target-2');

    const duplicate = await submitFake(second.runner, 'target', {
      kind: 'custom.work',
      type: 'custom',
      url: 'https://example.test/Target-other',
    });
    expect(duplicate).toMatchObject({ deduplicated: true, job: { id: target.job.id } });

    holds.release('target-2');
    await waitForJobSettled(second.runner, target.job.id);
    expect(runs).toBe(2);
  });

  it('retries retry_now failures with backoff until maxAttempts and fails skip errors immediately', async () => {
    let attempts = 0;
    const { runner, timers, fireTimers } = makeRunner({
      executors: new Map([['fake.item', fakeExecutor({
        classifyFailure: (_job, error) => (error.code === 'transient' ? 'retry_now' : 'skip'),
        async execute(job) {
          if (job.source.id === 'permanent') throw new CollectorError('permanent_error', '永久失敗');
          attempts += 1;
          throw new CollectorError('transient', '暫時失敗');
        },
      })]]),
      retry: { maxAttempts: 3, delaysMs: [10_000, 40_000] },
    });

    const permanent = await submitFake(runner, 'permanent');
    expect(await waitForJobSettled(runner, permanent.job.id)).toMatchObject({
      state: 'failed',
      error: { code: 'permanent_error', message: '永久失敗' },
    });

    const retrying = await submitFake(runner, 'retry');
    await eventually(() => expect(runner.get(retrying.job.id).retry?.attempts).toBe(1));
    expect(timers.map((t) => t.ms)).toEqual([10_000]);

    fireTimers();
    await eventually(() => expect(runner.get(retrying.job.id).retry?.attempts).toBe(2));
    expect(timers.map((t) => t.ms)).toEqual([40_000]);

    fireTimers();
    const final = await waitForJobSettled(runner, retrying.job.id);
    expect(attempts).toBe(3);
    expect(final).toMatchObject({
      state: 'failed',
      retry: { attempts: 3, maxAttempts: 3 },
      error: { code: 'transient', message: '暫時失敗（已嘗試 3 次）' },
    });
  });

  it('cancels queued jobs immediately and reports stopReason to running jobs', async () => {
    const holds = heldCaptures();
    const { runner } = makeRunner({
      executors: new Map([['fake.item', fakeExecutor({
        async execute(job, context) {
          await holds.hold(job.source.id!);
          const reason = context.stopReason();
          return reason ? { kind: 'skipped', reason } : { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
        },
      })]]),
      limits: { capture: 1 },
    });

    const running = await submitFake(runner, 'running');
    const queued = await submitFake(runner, 'queued');
    await holds.started('running');
    runner.stop(queued.job.id, 'subscription_paused');
    runner.stop(running.job.id, 'subscription_removed');
    holds.release('running');

    expect(await waitForJobSettled(runner, queued.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
    expect(await waitForJobSettled(runner, running.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_removed' },
    });
  });

  it('settles a waiting_children parent with partial outcome and child error details when one child fails', async () => {
    const { runner } = makeRunner({
      executors: new Map([
        ['fake.parent', parentOf(['ok', 'bad'])],
        ['fake.item', fakeExecutor({
          async execute(job) {
            if (job.source.id === 'bad') throw new CollectorError('bad_item', '項目壞了');
            return { kind: 'completed', result: { kind: 'item', outcome: 'created', documentId: 'doc:ok', indexed: true } };
          },
        })],
      ]),
      limits: { discovery: 1, capture: 2 },
    });

    const parent = await submitFake(runner, 'p1', { kind: 'fake.parent' });
    const settled = await waitForJobSettled(runner, parent.job.id);
    expect(settled).toMatchObject({
      state: 'completed',
      result: { outcome: 'partial' },
      progress: { total: 2, done: 2, created: 1, failed: 1 },
    });
    expect(settled.result).not.toHaveProperty('skipReason');
    expect(settled.items?.find((item) => item.state === 'failed')?.error).toMatchObject({ code: 'bad_item' });
  });

  it('completes a parent check as skipped with its children\'s skipReason when every child is skipped', async () => {
    const { runner } = makeRunner({
      executors: new Map([
        ['fake.parent', parentOf(['s1', 's2'])],
        ['fake.item', fakeExecutor({ async execute() { return { kind: 'skipped', reason: 'deleted' }; } })],
      ]),
    });

    const submitted = await submitFake(runner, 'p-skip', { kind: 'fake.parent' });
    const settled = await waitForJobSettled(runner, submitted.job.id);
    expect(settled.state).toBe('completed');
    expect(settled.result).toStrictEqual({ kind: 'skipped', outcome: 'skipped', skipReason: 'deleted' });
  });

  it('wires resume() to skipOnResume for parents and children, restores known jobs, and warns on unknown kinds', async () => {
    const log = recordingLog();
    const store = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) })).jobs;
    const holds = heldCaptures();
    const heldItem = fakeExecutor({
      async execute(job) {
        await holds.hold(job.source.id!);
        return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
      },
    });

    const first = makeRunner({
      store,
      log,
      executors: new Map([['fake.parent', parentOf(['c1', 'c2'])], ['fake.item', heldItem], ['orphan.item', heldItem]]),
      limits: { discovery: 1, capture: 1 },
    });
    const skippedParent = await submitFake(first.runner, 'skip-me', { kind: 'fake.parent' });
    await holds.started('c1');
    const keepItem = await submitFake(first.runner, 'keep-me');
    const orphanJob = await submitFake(first.runner, 'orphan-1', { kind: 'orphan.item', type: 'orphan' });
    const queuedChildId = first.runner.get(skippedParent.job.id).items![1]!.jobId!;

    const closing = first.runner.close();
    holds.release('c1');
    await closing;

    const executedAfterResume: string[] = [];
    const second = makeRunner({
      store,
      log,
      executors: new Map([
        ['fake.parent', fakeExecutor({
          lane: 'discovery',
          skipOnResume: async (job) => (job.source.id === 'skip-me' ? 'subscription_paused' : null),
          async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'empty' } }; },
        })],
        ['fake.item', fakeExecutor({
          async execute(job) {
            executedAfterResume.push(job.source.id!);
            return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
          },
        })],
      ]),
    });
    await second.runner.resume();

    expect(await waitForJobSettled(second.runner, keepItem.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(second.runner.get(skippedParent.job.id)).toMatchObject({ state: 'completed', result: { outcome: 'skipped', skipReason: 'subscription_paused' } });
    expect(second.runner.get(queuedChildId)).toMatchObject({ state: 'completed', result: { outcome: 'skipped', skipReason: 'subscription_paused' } });
    expect(executedAfterResume).toEqual(['keep-me']);
    expect(second.runner.get(orphanJob.job.id)).toMatchObject({ kind: 'orphan.item', state: 'interrupted' });
    expect(log.records).toContainEqual(expect.objectContaining({ level: 'warn', message: expect.stringContaining('orphan.item') }));
  });

  it('holds the dedupe key and keeps the job running until onBeforeSettle listeners resolve, then releases and settles', async () => {
    const { runner } = makeRunner();
    runner.registerExecutor('fake.item', fakeExecutor({
      async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'created' } }; },
    }));

    const gate = listenerGate();
    const seen: JobSettlement[] = [];
    const unsubscribe = runner.onBeforeSettle(async (settlement) => {
      seen.push(settlement);
      await gate.wait();
    });

    const first = await submitFake(runner, 'same-key');
    let settled = false;
    const settledPromise = waitForJobSettled(runner, first.job.id).then((job) => { settled = true; return job; });

    await gate.started;
    expect(settled).toBe(false);
    expect(runner.get(first.job.id).state).toBe('running');
    expect(await submitFake(runner, 'same-key')).toMatchObject({ deduplicated: true, job: { id: first.job.id } });

    gate.release();
    const done = await settledPromise;
    expect(settled).toBe(true);
    expect(done).toMatchObject({ state: 'completed', result: { outcome: 'created' } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: 'completed', stopped: false, finishedAt: done.finishedAt });

    unsubscribe();
    const next = await submitFake(runner, 'same-key');
    expect(next.deduplicated).toBe(false);
    await waitForJobSettled(runner, next.job.id);
    expect(seen).toHaveLength(1);
  });

  it('passes unwrapped sourceError with retry_next_check on exhausted retries and emits listener events before job.failed', async () => {
    const { runner, records, fireTimers } = makeRunner({
      executors: new Map([['fake.item', fakeExecutor({
        classifyFailure: () => 'retry_now',
        async execute() { throw new CollectorError('network_error', '暫時無法連線。'); },
      })]]),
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

    const submitted = await submitFake(runner, 'flaky');
    await eventually(() => expect(runner.get(submitted.job.id).retry?.attempts).toBe(1));
    fireTimers();
    const failed = await waitForJobSettled(runner, submitted.job.id);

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
  });

  it('reports stopped true before releasing stoppedRunning and settles even when an onBeforeSettle listener throws', async () => {
    const holds = heldCaptures();
    const log = recordingLog();
    const { runner } = makeRunner({
      log,
      executors: new Map([['fake.item', fakeExecutor({
        async execute(job) {
          await holds.hold(job.source.id!);
          return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
        },
      })]]),
    });

    const observed: boolean[] = [];
    runner.onBeforeSettle(() => { throw new Error('sync listener failure'); });
    runner.onBeforeSettle(async () => { throw new Error('async listener failure'); });
    runner.onBeforeSettle((settlement) => { observed.push(settlement.stopped); });

    const submitted = await submitFake(runner, 'stop-me');
    await holds.started('stop-me');
    runner.stop(submitted.job.id, 'subscription_paused');
    holds.release('stop-me');

    expect((await waitForJobSettled(runner, submitted.job.id)).state).toBe('completed');
    expect(observed).toEqual([true]);
    expect(log.records.filter((record) => record.level === 'error' && record.message === 'Job settle listener failed')).toHaveLength(2);
  });

  it('waits for async onBeforeSettle listeners during resume() before returning and persists the settled state', async () => {
    const log = recordingLog();
    const store = resources.trackStore(memoryJobRecords(PRODUCT_SOURCES, { log, now: () => new Date(T0) })).jobs;
    const holds = heldCaptures();

    const first = makeRunner({
      store,
      log,
      executors: new Map([['fake.item', fakeExecutor({
        async execute(job) {
          await holds.hold(job.source.id!);
          return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
        },
      })]]),
    });
    const queued = await submitFake(first.runner, 'skip-on-resume');
    await holds.started('skip-on-resume');
    const closing = first.runner.close();
    holds.release('skip-on-resume');
    await closing;
    store.interrupt(store.get(queued.job.id)!, '模擬崩潰。', { stop: 'crash' });

    const gate = listenerGate();
    const second = makeRunner({
      store,
      log,
      executors: new Map([['fake.item', fakeExecutor({
        skipOnResume: async () => 'subscription_paused',
        async execute() { return { kind: 'completed', result: { kind: 'check', outcome: 'created' } }; },
      })]]),
    });
    second.runner.onBeforeSettle(() => gate.wait());

    let resumeFinished = false;
    const resuming = second.runner.resume().then(() => { resumeFinished = true; });
    await gate.started;
    await flushMicrotasks();
    expect(resumeFinished).toBe(false);
    expect(store.get(queued.job.id)?.state).toBe('interrupted');

    gate.release();
    await resuming;
    expect(resumeFinished).toBe(true);
    expect(store.get(queued.job.id)).toMatchObject({
      state: 'completed',
      result: { outcome: 'skipped', skipReason: 'subscription_paused' },
    });
  });

  it('does not settle a parent job a second time when a child settles while the parent is already in onBeforeSettle', async () => {
    const holds = heldCaptures();
    let childJobId = '';
    const { runner, records } = makeRunner({
      executors: new Map([
        ['fake.parent', parentOf(['c1'], {
          afterEnqueue: ([id]) => {
            childJobId = id!;
            throw new CollectorError('parent_failed', '父工作失敗。');
          },
        })],
        ['fake.item', fakeExecutor({
          async execute(job) {
            await holds.hold(job.source.id!);
            return { kind: 'completed', result: { kind: 'check', outcome: 'created' } };
          },
        })],
      ]),
    });

    const parentSettlements: Array<JobSettlement['kind']> = [];
    runner.onBeforeSettle((settlement) => {
      if (settlement.job.kind !== 'fake.parent') return;
      parentSettlements.push(settlement.kind);
      return (async () => {
        runner.stop(childJobId, 'subscription_paused');
        holds.release('c1');
        await waitForJobSettled(runner, childJobId);
      })();
    });

    const submitted = await submitFake(runner, 'p-fail', { kind: 'fake.parent' });
    const settled = await waitForJobSettled(runner, submitted.job.id);
    await waitForJobSettled(runner, childJobId);

    expect(parentSettlements).toEqual(['failed']);
    expect(settled).toMatchObject({ state: 'failed', error: { code: 'parent_failed' } });
    const types = (await records.views.query({ jobId: submitted.job.id, limit: 20 }, { vaultPath: VAULT_PATH })).events
      .filter((event) => event.jobId === submitted.job.id)
      .map((event) => event.eventType);
    expect(types.filter((type) => type === 'job.failed' || type === 'job.completed')).toEqual(['job.failed']);
  });

  it('does not deduplicate a new check into a stopped check that yielded its key and is waiting in onBeforeSettle', async () => {
    const holds = heldCaptures();
    const { runner } = makeRunner({
      executors: new Map([['fake.check', fakeExecutor({
        lane: 'discovery',
        async execute(job, context) {
          await holds.hold(job.id);
          const reason = context.stopReason();
          return reason ? { kind: 'skipped', reason } : { kind: 'completed', result: { kind: 'check', outcome: 'empty' } };
        },
      })]]),
      limits: { discovery: 2 },
    });

    const gate = listenerGate();
    const first = await submitFake(runner, 'sub-1', { kind: 'fake.check' });
    runner.onBeforeSettle(async (settlement) => {
      if (settlement.job.id !== first.job.id) return;
      await gate.wait();
    });

    await holds.started(first.job.id);
    runner.stop(first.job.id, 'subscription_paused');
    runner.yieldKey('fake.check:sub-1');
    holds.release(first.job.id);
    await gate.started;

    let firstSettled = false;
    const firstSettledPromise = waitForJobSettled(runner, first.job.id).then((job) => { firstSettled = true; return job; });
    await flushMicrotasks();
    expect(firstSettled).toBe(false);

    const second = await submitFake(runner, 'sub-1', { kind: 'fake.check' });
    expect(second.deduplicated).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);

    await holds.started(second.job.id);
    gate.release();
    await firstSettledPromise;
    expect(firstSettled).toBe(true);

    expect(await submitFake(runner, 'sub-1', { kind: 'fake.check' })).toMatchObject({ deduplicated: true, job: { id: second.job.id } });

    holds.release(second.job.id);
    await waitForJobSettled(runner, second.job.id);
  });
});
