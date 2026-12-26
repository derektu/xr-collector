// Broken, queued collection work is lost or runs twice, cooling-down work starts early, one large
// subscription starves other subscriptions, or cancelling work removes an unrelated queued item.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { JobQueue, type QueuePlace } from '../../../src/domain/jobs/job-queue.js';
import { propertyOptions } from '../../support/property.js';

const LANES = ['lane-a', 'lane-b', 'lane-c'] as const;

interface JobQueueModel {
  nextId: number;
  knownIds: string[];
  enqueued: Map<string, QueuePlace>;
  discovery: string[];
  lanes: Map<string, string[]>;
  laneOrder: string[];
  joinOrders: Map<string, number>;
  backJoins: number;
  frontJoins: number;
}

function createModel(): JobQueueModel {
  return {
    nextId: 1,
    knownIds: [],
    enqueued: new Map(),
    discovery: [],
    lanes: new Map(),
    laneOrder: [],
    joinOrders: new Map(),
    backJoins: 0,
    frontJoins: 0,
  };
}

function assertInvariants(model: JobQueueModel, real: JobQueue): void {
  let total = model.discovery.length;
  const seen = new Set<string>(model.discovery);
  expect(seen.size).toBe(model.discovery.length);
  for (const lane of model.laneOrder) {
    const queue = model.lanes.get(lane);
    expect(queue).toBeDefined();
    expect(queue!.length).toBeGreaterThan(0);
    total += queue!.length;
    for (const id of queue!) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  }
  expect(model.laneOrder.length).toBe(model.lanes.size);
  expect(seen.size).toBe(model.enqueued.size);
  expect(real.size).toBe(total);

  for (const id of model.knownIds) {
    expect(real.joinOrder(id)).toBe(model.joinOrders.get(id));
  }
}

class AddCommand implements fc.Command<JobQueueModel, JobQueue> {
  private chosenId: string | null = null;
  constructor(
    private readonly place: QueuePlace,
    private readonly front: boolean,
    private readonly reuseSeed: number | null,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    const reusable = model.knownIds.filter((id) => !model.enqueued.has(id));
    let id: string;
    if (this.reuseSeed !== null && reusable.length > 0) {
      id = reusable[this.reuseSeed % reusable.length]!;
    } else {
      id = `j-${model.nextId}`;
      model.nextId += 1;
      model.knownIds.push(id);
    }
    this.chosenId = id;

    model.enqueued.set(id, this.place);
    model.joinOrders.set(id, this.front ? --model.frontJoins : ++model.backJoins);
    if (this.place.line === 'discovery') {
      if (this.front) model.discovery.unshift(id);
      else model.discovery.push(id);
    } else {
      const queue = model.lanes.get(this.place.lane);
      if (queue) {
        if (this.front) queue.unshift(id);
        else queue.push(id);
      } else {
        model.lanes.set(this.place.lane, [id]);
        if (this.front) model.laneOrder.unshift(this.place.lane);
        else model.laneOrder.push(this.place.lane);
      }
    }

    real.add(id, this.place, this.front);
    assertInvariants(model, real);
  }

  toString(): string {
    const label = this.place.line === 'discovery' ? 'discovery' : `capture:${this.place.lane}`;
    return `add(${this.chosenId ?? '?'}, ${label}, front=${this.front})`;
  }
}

class NextDiscoveryCommand implements fc.Command<JobQueueModel, JobQueue> {
  constructor(private readonly readyMask: number) {}

  check(): boolean {
    return true;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    const isReady = (id: string): boolean => {
      const numeric = Number.parseInt(id.slice(2), 10);
      return ((this.readyMask >> (numeric % 16)) & 1) === 1;
    };
    const expectedIndex = model.discovery.findIndex(isReady);
    const expected = expectedIndex >= 0 ? model.discovery.splice(expectedIndex, 1)[0] : undefined;
    if (expected !== undefined) model.enqueued.delete(expected);

    const actual = real.nextDiscovery(isReady);
    expect(actual).toBe(expected);
    if (actual !== undefined) expect(isReady(actual)).toBe(true);
    assertInvariants(model, real);
  }

  toString(): string {
    return `nextDiscovery(mask=${this.readyMask})`;
  }
}

class NextCaptureCommand implements fc.Command<JobQueueModel, JobQueue> {
  constructor(private readonly readyMask: number) {}

  check(): boolean {
    return true;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    const isReady = (id: string): boolean => {
      const numeric = Number.parseInt(id.slice(2), 10);
      return ((this.readyMask >> (numeric % 16)) & 1) === 1;
    };
    let expected: string | undefined;
    for (let position = 0; position < model.laneOrder.length; position += 1) {
      const lane = model.laneOrder[position]!;
      const queue = model.lanes.get(lane)!;
      const head = queue[0];
      if (head === undefined || !isReady(head)) continue;
      model.laneOrder.splice(position, 1);
      expected = queue.shift();
      if (queue.length > 0) model.laneOrder.push(lane);
      else model.lanes.delete(lane);
      break;
    }
    if (expected !== undefined) model.enqueued.delete(expected);

    const actual = real.nextCapture(isReady);
    expect(actual).toBe(expected);
    if (actual !== undefined) expect(isReady(actual)).toBe(true);
    assertInvariants(model, real);
  }

  toString(): string {
    return `nextCapture(mask=${this.readyMask})`;
  }
}

type RemoveMode = 'enqueued_actual' | 'missing_from_active_place' | 'any_known';

class RemoveCommand implements fc.Command<JobQueueModel, JobQueue> {
  private description = 'remove(?)';
  constructor(
    private readonly mode: RemoveMode,
    private readonly indexSeed: number,
    private readonly fallbackPlace: QueuePlace,
  ) {}

  check(model: Readonly<JobQueueModel>): boolean {
    if (this.mode === 'enqueued_actual') return model.enqueued.size > 0;
    if (this.mode === 'missing_from_active_place') return model.enqueued.size > 0;
    return model.knownIds.length > 0;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    let id: string;
    let place: QueuePlace;

    if (this.mode === 'enqueued_actual') {
      const active = [...model.enqueued.entries()];
      const [pickedId, pickedPlace] = active[this.indexSeed % active.length]!;
      id = pickedId;
      place = pickedPlace;
    } else if (this.mode === 'missing_from_active_place') {
      const activePlaces: QueuePlace[] = [
        ...(model.discovery.length > 0 ? [{ line: 'discovery' as const }] : []),
        ...model.laneOrder.map((lane): QueuePlace => ({ line: 'capture', lane })),
      ];
      place = activePlaces[this.indexSeed % activePlaces.length]!;
      id = 'absent-job-id';
    } else {
      id = model.knownIds[this.indexSeed % model.knownIds.length]!;
      place = this.fallbackPlace;
    }

    const placeLabel = place.line === 'discovery' ? 'discovery' : `capture:${place.lane}`;
    this.description = `remove(${id}, ${placeLabel})`;

    if (place.line === 'discovery') {
      const index = model.discovery.indexOf(id);
      if (index >= 0) {
        model.discovery.splice(index, 1);
        model.enqueued.delete(id);
      }
    } else {
      const queue = model.lanes.get(place.lane);
      if (queue) {
        const index = queue.indexOf(id);
        if (index >= 0) {
          queue.splice(index, 1);
          model.enqueued.delete(id);
        }
        if (queue.length === 0) {
          model.lanes.delete(place.lane);
          model.laneOrder = model.laneOrder.filter((candidate) => candidate !== place.lane);
        }
      }
    }

    real.remove(id, place);
    assertInvariants(model, real);
  }

  toString(): string {
    return this.description;
  }
}

class ForgetCommand implements fc.Command<JobQueueModel, JobQueue> {
  private targetId: string | null = null;
  constructor(private readonly indexSeed: number) {}

  check(model: Readonly<JobQueueModel>): boolean {
    return model.knownIds.length > 0;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    const id = model.knownIds[this.indexSeed % model.knownIds.length]!;
    this.targetId = id;
    model.joinOrders.delete(id);
    real.forget(id);
    assertInvariants(model, real);
  }

  toString(): string {
    return `forget(${this.targetId ?? `#${this.indexSeed}`})`;
  }
}

class ClearCommand implements fc.Command<JobQueueModel, JobQueue> {
  check(): boolean {
    return true;
  }

  run(model: JobQueueModel, real: JobQueue): void {
    model.discovery.length = 0;
    model.lanes.clear();
    model.laneOrder = [];
    model.enqueued.clear();
    real.clear();
    assertInvariants(model, real);
  }

  toString(): string {
    return 'clear()';
  }
}

const placeArb: fc.Arbitrary<QueuePlace> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<QueuePlace>({ line: 'discovery' }) },
  { weight: 3, arbitrary: fc.constantFrom(...LANES).map((lane): QueuePlace => ({ line: 'capture', lane })) },
);
const readyMaskArb = fc.oneof(fc.constant(0xffff), fc.constant(0), fc.integer({ min: 0, max: 0xffff }));
const indexArb = fc.integer({ min: 0, max: 32 });
const removeModeArb = fc.constantFrom<RemoveMode>('enqueued_actual', 'missing_from_active_place', 'any_known');

const weightedQueueCommandArb: fc.Arbitrary<fc.Command<JobQueueModel, JobQueue>> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.tuple(placeArb, fc.boolean(), fc.option(indexArb, { nil: null }))
      .map(([place, front, reuse]) => new AddCommand(place, front, reuse)),
  },
  { weight: 2, arbitrary: readyMaskArb.map((mask) => new NextDiscoveryCommand(mask)) },
  { weight: 4, arbitrary: readyMaskArb.map((mask) => new NextCaptureCommand(mask)) },
  {
    weight: 4,
    arbitrary: fc.tuple(removeModeArb, indexArb, placeArb)
      .map(([mode, index, fallback]) => new RemoveCommand(mode, index, fallback)),
  },
  { weight: 1, arbitrary: indexArb.map((index) => new ForgetCommand(index)) },
  { weight: 1, arbitrary: fc.constant(new ClearCommand()) },
);

const commandArb = fc.commands([weightedQueueCommandArb], { maxCommands: 60, size: 'max' });

describe('JobQueue stateful model', () => {
  it('matches the reference queue model and drains without duplicates or stale lanes', async () => {
    await fc.assert(
      fc.property(commandArb, (commands) => {
        const model = createModel();
        const real = new JobQueue();
        fc.modelRun(() => ({ model, real }), commands);

        const drainedDiscovery: string[] = [];
        for (let id = real.nextDiscovery(() => true); id !== undefined; id = real.nextDiscovery(() => true)) {
          drainedDiscovery.push(id);
        }
        expect(drainedDiscovery).toEqual(model.discovery);

        const expectedCaptures: string[] = [];
        const lanesCopy = new Map([...model.lanes].map(([lane, items]) => [lane, [...items]]));
        const orderCopy = [...model.laneOrder];
        while (orderCopy.length > 0) {
          const lane = orderCopy.shift()!;
          const queue = lanesCopy.get(lane)!;
          expectedCaptures.push(queue.shift()!);
          if (queue.length > 0) orderCopy.push(lane);
          else lanesCopy.delete(lane);
        }

        const drainedCaptures: string[] = [];
        for (let id = real.nextCapture(() => true); id !== undefined; id = real.nextCapture(() => true)) {
          drainedCaptures.push(id);
        }
        expect(drainedCaptures).toEqual(expectedCaptures);
        expect(new Set([...drainedDiscovery, ...drainedCaptures]).size)
          .toBe(drainedDiscovery.length + drainedCaptures.length);
        expect(real.size).toBe(0);
      }),
      propertyOptions(150),
    );
  });

  it('serves every active capture lane once per round-robin cycle so large lanes never starve smaller lanes', async () => {
    const laneSizesArb = fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 2, maxLength: 5 });
    await fc.assert(
      fc.property(laneSizesArb, (sizes) => {
        const queue = new JobQueue();
        const remaining = new Map<string, number>();
        sizes.forEach((count, laneIndex) => {
          const lane = `lane-${laneIndex}`;
          remaining.set(lane, count);
          for (let item = 0; item < count; item += 1) {
            queue.add(`${lane}:${item}`, { line: 'capture', lane });
          }
        });

        while (remaining.size > 0) {
          const activeCount = remaining.size;
          const seenInRound = new Set<string>();
          for (let step = 0; step < activeCount; step += 1) {
            const dequeued = queue.nextCapture(() => true);
            expect(dequeued).toBeDefined();
            const lane = dequeued!.split(':')[0]!;
            expect(seenInRound.has(lane)).toBe(false);
            seenInRound.add(lane);
            const left = remaining.get(lane)! - 1;
            if (left === 0) remaining.delete(lane);
            else remaining.set(lane, left);
          }
        }
        expect(queue.size).toBe(0);
      }),
      propertyOptions(100),
    );
  });
});
