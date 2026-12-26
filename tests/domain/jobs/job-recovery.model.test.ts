// Broken, restarting after crashes retries broken jobs forever, leaves child items running when their
// subscription is paused or removed, settles the same job twice, touches unsupported source types, or
// resumes interrupted work out of order.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_UNCLEAN_STOPS,
  resumedRecord,
  resumeInterrupted,
  type InterruptedJob,
  type RecoverySettlement,
} from '../../../src/domain/jobs/job-recovery.js';
import { INTERRUPTED_REPEATEDLY } from '../../../src/shared/jobs/job-role.js';
import type { CollectionJob, JobState, JobStopKind, SkipReason } from '../../../src/shared/jobs/job-types.js';
import { recordingLog } from '../../support/log.js';
import { propertyOptions } from '../../support/property.js';

const KNOWN_KINDS = ['channel', 'video', 'feed', 'article'] as const;
const UNKNOWN_KINDS = ['legacy-podcast', 'removed-plugin'] as const;
const STOP_KINDS: readonly JobStopKind[] = ['shutdown', 'crash', 'vault_switch'];
const SKIP_REASONS: readonly SkipReason[] = ['subscription_paused', 'subscription_removed'];
const NON_INTERRUPTED_STATES: readonly JobState[] = ['queued', 'running', 'completed', 'failed'];

function makeJob(params: {
  id: string;
  kind: string;
  state: JobState;
  parentId: string | null;
  createdAt: string;
  uncleanStops: number;
  resumedCount: number;
  lastStop: JobStopKind;
  hasRecovery: boolean;
}): CollectionJob {
  return {
    id: params.id,
    kind: params.kind,
    state: params.state,
    phase: 'discover',
    vaultPath: '/vault',
    vaultId: 'vault-1',
    parentId: params.parentId,
    source: {
      type: 'youtube',
      id: params.id,
      url: `https://example.com/${params.id}`,
      title: params.id,
      publisher: null,
    },
    createdAt: params.createdAt,
    startedAt: params.createdAt,
    finishedAt: params.state === 'completed' || params.state === 'failed' ? params.createdAt : null,
    updatedAt: params.createdAt,
    progress: { total: 2, done: 1, created: 1, existing: 0, failed: 0, skipped: 0 },
    scope: null,
    publishedNotBefore: null,
    documentStatus: 'published',
    items: [],
    result: null,
    error: null,
    retry: null,
    wait: null,
    recovery: params.hasRecovery
      ? {
        resumedCount: params.resumedCount,
        uncleanStops: params.uncleanStops,
        lastInterruptedAt: params.createdAt,
        lastResumedAt: null,
        lastStop: params.lastStop,
      }
      : null,
    checkpoint: null,
    retryOf: null,
    dismissedAt: null,
    retriedBy: null,
  };
}

interface RecoveryScenario {
  jobs: CollectionJob[];
  skipReasons: ReadonlyMap<string, SkipReason>;
  knownKinds: ReadonlySet<string>;
}

const scenarioArb: fc.Arbitrary<RecoveryScenario> = fc.record({
  parents: fc.array(
    fc.record({
      kind: fc.oneof(fc.constantFrom(...KNOWN_KINDS), fc.constantFrom(...UNKNOWN_KINDS)),
      interrupted: fc.boolean(),
      nonInterruptedState: fc.constantFrom(...NON_INTERRUPTED_STATES),
      hasRecovery: fc.boolean(),
      createdOffsetSec: fc.integer({ min: 0, max: 500 }),
      uncleanStops: fc.integer({ min: 0, max: 4 }),
      resumedCount: fc.integer({ min: 0, max: 5 }),
      lastStop: fc.constantFrom(...STOP_KINDS),
      skipReason: fc.option(fc.constantFrom(...SKIP_REASONS), { nil: null }),
    }),
    { minLength: 1, maxLength: 6 },
  ),
  children: fc.array(
    fc.record({
      parentIndex: fc.integer({ min: 0, max: 5 }),
      orphan: fc.boolean(),
      kind: fc.oneof(fc.constantFrom(...KNOWN_KINDS), fc.constantFrom(...UNKNOWN_KINDS)),
      interrupted: fc.boolean(),
      nonInterruptedState: fc.constantFrom(...NON_INTERRUPTED_STATES),
      createdOffsetSec: fc.integer({ min: 0, max: 500 }),
      uncleanStops: fc.integer({ min: 0, max: 4 }),
      resumedCount: fc.integer({ min: 0, max: 5 }),
      lastStop: fc.constantFrom(...STOP_KINDS),
      skipReason: fc.option(fc.constantFrom(...SKIP_REASONS), { nil: null }),
    }),
    { minLength: 0, maxLength: 8 },
  ),
  shuffleSeed: fc.integer({ min: 0, max: 1000 }),
}).map((spec) => {
  const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
  const iso = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();
  const skipReasons = new Map<string, SkipReason>();
  const jobs: CollectionJob[] = [];

  spec.parents.forEach((parent, idx) => {
    const id = `p-${idx}`;
    if (parent.skipReason !== null) skipReasons.set(id, parent.skipReason);
    jobs.push(makeJob({
      id,
      kind: parent.kind,
      state: parent.interrupted ? 'interrupted' : parent.nonInterruptedState,
      parentId: null,
      createdAt: iso(parent.createdOffsetSec),
      uncleanStops: parent.uncleanStops,
      resumedCount: parent.resumedCount,
      lastStop: parent.lastStop,
      hasRecovery: parent.interrupted ? parent.hasRecovery : false,
    }));
  });

  spec.children.forEach((child, idx) => {
    const id = `c-${idx}`;
    const parent = spec.parents[child.parentIndex % spec.parents.length];
    const parentId = child.orphan || !parent ? null : `p-${child.parentIndex % spec.parents.length}`;
    if (child.skipReason !== null) skipReasons.set(id, child.skipReason);
    jobs.push(makeJob({
      id,
      kind: child.kind,
      state: child.interrupted ? 'interrupted' : child.nonInterruptedState,
      parentId,
      createdAt: iso(child.createdOffsetSec),
      uncleanStops: child.uncleanStops,
      resumedCount: child.resumedCount,
      lastStop: child.lastStop,
      hasRecovery: child.interrupted,
    }));
  });

  const rotated = jobs.map((_, idx) => jobs[(idx + spec.shuffleSeed) % jobs.length]!);
  return {
    jobs: rotated,
    skipReasons,
    knownKinds: new Set<string>(KNOWN_KINDS),
  };
});

interface MultiRestartModel {
  clockSec: number;
  nextId: number;
  jobs: Map<string, CollectionJob>;
  skipReasons: Map<string, SkipReason>;
}

interface MultiRestartReal {
  jobs: Map<string, CollectionJob>;
}

function nextTimestamp(model: MultiRestartModel): string {
  model.clockSec += 1;
  return new Date(Date.parse('2026-10-01T00:00:00.000Z') + model.clockSec * 1000).toISOString();
}

class AddInterruptedCommand implements fc.AsyncCommand<MultiRestartModel, MultiRestartReal> {
  constructor(
    private readonly kind: string,
    private readonly attachToParentSeed: number | null,
    private readonly uncleanStops: number,
    private readonly lastStop: JobStopKind,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: MultiRestartModel, real: MultiRestartReal): Promise<void> {
    const id = `j-${model.nextId}`;
    model.nextId += 1;
    const parentCandidates = [...model.jobs.values()].filter((job) => job.parentId === null && job.state === 'interrupted');
    const parentId = this.attachToParentSeed !== null && parentCandidates.length > 0
      ? parentCandidates[this.attachToParentSeed % parentCandidates.length]!.id
      : null;
    const createdAt = nextTimestamp(model);
    const job = makeJob({
      id,
      kind: this.kind,
      state: 'interrupted',
      parentId,
      createdAt,
      uncleanStops: this.uncleanStops,
      resumedCount: 0,
      lastStop: this.lastStop,
      hasRecovery: true,
    });
    model.jobs.set(id, structuredClone(job));
    real.jobs.set(id, structuredClone(job));
  }

  toString(): string {
    return `addInterrupted(${this.kind}, uncleanStops=${this.uncleanStops})`;
  }
}

class SetSkipReasonCommand implements fc.AsyncCommand<MultiRestartModel, MultiRestartReal> {
  constructor(
    private readonly targetSeed: number,
    private readonly reason: SkipReason | null,
  ) {}

  check(model: Readonly<MultiRestartModel>): boolean {
    return model.jobs.size > 0;
  }

  async run(model: MultiRestartModel): Promise<void> {
    const ids = [...model.jobs.keys()];
    const id = ids[this.targetSeed % ids.length]!;
    if (this.reason === null) model.skipReasons.delete(id);
    else model.skipReasons.set(id, this.reason);
  }

  toString(): string {
    return `setSkipReason(#${this.targetSeed}, ${this.reason ?? 'null'})`;
  }
}

class ResumeAndCrashCommand implements fc.AsyncCommand<MultiRestartModel, MultiRestartReal> {
  constructor(
    private readonly crashAfterResume: boolean,
    private readonly startsOver: boolean,
    private readonly stopKind: JobStopKind,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: MultiRestartModel, real: MultiRestartReal): Promise<void> {
    const log = recordingLog();
    const knownKinds = new Set<string>(KNOWN_KINDS);
    const settled = new Map<string, RecoverySettlement[]>();
    const restored: InterruptedJob[] = [];
    const resumeAt = nextTimestamp(model);

    await resumeInterrupted({
      log,
      stored: () => [...real.jobs.values()],
      canRun: (job) => knownKinds.has(job.kind),
      skipOnResume: async (job) => model.skipReasons.get(job.id) ?? null,
      settle: (job, outcome) => {
        const list = settled.get(job.id) ?? [];
        list.push(outcome);
        settled.set(job.id, list);
        const target = real.jobs.get(job.id)!;
        if (outcome.kind === 'skipped') {
          real.jobs.set(job.id, {
            ...target,
            state: 'completed',
            result: { kind: 'skipped', outcome: 'skipped', skipReason: outcome.reason },
            finishedAt: resumeAt,
          });
        } else {
          real.jobs.set(job.id, {
            ...target,
            state: 'failed',
            result: { kind: 'failed', outcome: 'failed' },
            error: outcome.error,
            finishedAt: resumeAt,
          });
        }
      },
      restore: (job) => {
        restored.push(job);
        const resumed = resumedRecord(job, this.startsOver, resumeAt);
        expect(resumed.state).toBe('queued');
        expect(resumed.recovery.resumedCount).toBe(job.recovery.resumedCount + 1);
        expect(resumed.recovery.lastResumedAt).toBe(resumeAt);
        if (this.startsOver) {
          expect(resumed.phase).toBeNull();
          expect(resumed.items).toBeNull();
          expect(resumed.progress).toBeNull();
        } else {
          expect(resumed.phase).toBe(job.phase);
          expect(resumed.items).toEqual(job.items);
          expect(resumed.progress).toEqual(job.progress);
        }
        real.jobs.set(job.id, resumed);
      },
    });

    const eligible = [...model.jobs.values()].filter(
      (job): job is InterruptedJob => job.state === 'interrupted' && job.recovery !== null && knownKinds.has(job.kind),
    );
    const unknownInterrupted = [...model.jobs.values()].filter(
      (job) => job.state === 'interrupted' && job.recovery !== null && !knownKinds.has(job.kind),
    );

    const expectedUnknownKinds = new Set(unknownInterrupted.map((job) => job.kind));
    const warnMessages = log.records.filter((entry) => entry.level === 'warn').map((entry) => entry.message);
    expect(warnMessages.length).toBe(expectedUnknownKinds.size);
    for (const kind of expectedUnknownKinds) {
      expect(warnMessages.some((msg) => msg.includes(kind))).toBe(true);
    }

    for (const job of unknownInterrupted) {
      expect(settled.has(job.id)).toBe(false);
      expect(restored.some((candidate) => candidate.id === job.id)).toBe(false);
      expect(real.jobs.get(job.id)!.state).toBe('interrupted');
    }

    for (const [id, outcomes] of settled) {
      expect(outcomes.length, `job ${id} settled more than once`).toBe(1);
    }

    for (let i = 1; i < restored.length; i += 1) {
      expect(restored[i - 1]!.createdAt.localeCompare(restored[i]!.createdAt)).toBeLessThanOrEqual(0);
    }

    const skippedIds = new Set<string>();
    for (const job of eligible) {
      if (model.skipReasons.has(job.id)) {
        skippedIds.add(job.id);
        for (const child of eligible) {
          if (child.parentId === job.id) skippedIds.add(child.id);
        }
      }
    }

    for (const job of eligible) {
      const outcomes = settled.get(job.id) ?? [];
      const wasRestored = restored.some((candidate) => candidate.id === job.id);
      if (skippedIds.has(job.id)) {
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.kind).toBe('skipped');
        expect(wasRestored).toBe(false);
      } else if (job.recovery.uncleanStops >= MAX_UNCLEAN_STOPS) {
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({ kind: 'failed', error: { code: INTERRUPTED_REPEATEDLY } });
        expect(wasRestored).toBe(false);
      } else {
        expect(outcomes).toHaveLength(0);
        expect(wasRestored).toBe(true);
      }
    }

    if (this.crashAfterResume) {
      const interruptedAt = nextTimestamp(model);
      for (const job of restored) {
        const current = real.jobs.get(job.id)!;
        const nextStops = current.recovery!.uncleanStops + (this.stopKind === 'crash' ? 1 : 0);
        real.jobs.set(job.id, {
          ...current,
          state: 'interrupted',
          recovery: {
            ...current.recovery!,
            uncleanStops: nextStops,
            lastInterruptedAt: interruptedAt,
            lastStop: this.stopKind,
          },
        });
      }
    }

    model.jobs = new Map([...real.jobs].map(([id, job]) => [id, structuredClone(job)]));
  }

  toString(): string {
    return `resume(crash=${this.crashAfterResume}, startsOver=${this.startsOver}, stop=${this.stopKind})`;
  }
}

const recoveryCommandArb = fc.commands(
  [
    fc.tuple(
      fc.oneof(fc.constantFrom(...KNOWN_KINDS), fc.constantFrom(...UNKNOWN_KINDS)),
      fc.option(fc.integer({ min: 0, max: 16 }), { nil: null }),
      fc.integer({ min: 0, max: 4 }),
      fc.constantFrom(...STOP_KINDS),
    ).map(([kind, parentSeed, stops, stopKind]) => new AddInterruptedCommand(kind, parentSeed, stops, stopKind)),
    fc.tuple(fc.integer({ min: 0, max: 16 }), fc.option(fc.constantFrom(...SKIP_REASONS), { nil: null }))
      .map(([seed, reason]) => new SetSkipReasonCommand(seed, reason)),
    fc.tuple(fc.boolean(), fc.boolean(), fc.constantFrom(...STOP_KINDS))
      .map(([crash, startsOver, stopKind]) => new ResumeAndCrashCommand(crash, startsOver, stopKind)),
  ],
  { maxCommands: 25, size: 'max' },
);

describe('job-recovery model', () => {
  it('settles or restores every eligible interrupted job exactly once while respecting skip cascades, MAX_UNCLEAN_STOPS, unknown types, and createdAt order', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ jobs, skipReasons, knownKinds }) => {
        const log = recordingLog();
        const settled = new Map<string, RecoverySettlement[]>();
        const restored: InterruptedJob[] = [];

        await resumeInterrupted({
          log,
          stored: () => jobs,
          canRun: (job) => knownKinds.has(job.kind),
          skipOnResume: async (job) => skipReasons.get(job.id) ?? null,
          settle: (job, outcome) => {
            const list = settled.get(job.id) ?? [];
            list.push(outcome);
            settled.set(job.id, list);
          },
          restore: (job) => {
            restored.push(job);
          },
        });

        const eligible = jobs.filter(
          (job): job is InterruptedJob => job.state === 'interrupted' && job.recovery !== null && knownKinds.has(job.kind),
        );
        const ineligible = jobs.filter((job) => !eligible.includes(job as InterruptedJob));
        const expectedUnknownKinds = new Set(
          jobs.filter((job) => job.state === 'interrupted' && job.recovery !== null && !knownKinds.has(job.kind))
            .map((job) => job.kind),
        );

        const warns = log.records.filter((entry) => entry.level === 'warn');
        expect(warns.length).toBe(expectedUnknownKinds.size);
        for (const kind of expectedUnknownKinds) {
          expect(warns.some((entry) => entry.message.includes(kind))).toBe(true);
        }

        for (const job of ineligible) {
          expect(settled.has(job.id)).toBe(false);
          expect(restored.some((candidate) => candidate.id === job.id)).toBe(false);
        }

        const expectedSkipped = new Set<string>();
        for (const job of eligible) {
          if (skipReasons.has(job.id)) {
            expectedSkipped.add(job.id);
            for (const child of eligible) {
              if (child.parentId === job.id) expectedSkipped.add(child.id);
            }
          }
        }

        for (const job of eligible) {
          const outcomes = settled.get(job.id) ?? [];
          const restoreCount = restored.filter((candidate) => candidate.id === job.id).length;
          if (expectedSkipped.has(job.id)) {
            expect(outcomes.length, `skipped job ${job.id} should settle once`).toBe(1);
            expect(outcomes[0]!.kind).toBe('skipped');
            expect(restoreCount).toBe(0);
          } else if (job.recovery.uncleanStops >= MAX_UNCLEAN_STOPS) {
            expect(outcomes.length).toBe(1);
            expect(outcomes[0]).toMatchObject({ kind: 'failed', error: { code: INTERRUPTED_REPEATEDLY } });
            expect(restoreCount).toBe(0);
          } else {
            expect(outcomes.length).toBe(0);
            expect(restoreCount).toBe(1);
          }
        }

        for (let i = 1; i < restored.length; i += 1) {
          expect(restored[i - 1]!.createdAt.localeCompare(restored[i]!.createdAt)).toBeLessThanOrEqual(0);
        }
      }),
      propertyOptions(150),
    );
  });

  it('converges across repeated restart and crash cycles with monotonic resumedCount and bounded uncleanStops', async () => {
    await fc.assert(
      fc.asyncProperty(recoveryCommandArb, async (commands) => {
        await fc.asyncModelRun(
          () => ({
            model: { clockSec: 0, nextId: 1, jobs: new Map(), skipReasons: new Map() },
            real: { jobs: new Map() },
          }),
          commands,
        );
      }),
      propertyOptions(100),
    );
  });
});
