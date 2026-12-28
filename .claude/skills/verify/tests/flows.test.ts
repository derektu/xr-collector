// Guards the developer, not the user.
// What makes a recorded flow pass: the recorder passes a scenario only with at least one check, all
// of them ok, and a run only when no driver or cleanup error and no uncaught page exception was reported; a flow that cannot start
// still writes a failed results.json. Flows run side by side up to the job limit, a Desktop flow
// alone, and one failing flow never stops the others.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recorder } from '../scripts/lib/drive.mjs';
import { runPool, startable, writeProvisioningFailure } from '../scripts/lib/flows.mjs';

let evidence: string;
afterEach(async () => { if (evidence) await rm(evidence, { recursive: true, force: true }); });
const results = async () => JSON.parse(await readFile(path.join(evidence, 'results.json'), 'utf8'));

describe('recorder', () => {
  it('fails a scenario that recorded no check, and the run with it', async () => {
    evidence = await mkdtemp(path.join(os.tmpdir(), 'xr-recorder-empty-'));
    const record = recorder({ issue: '233', evidence, checkout: '/test', data: 'synthetic' }, {});
    expect(await record.scenario('EMPTY-1', 'no checks', async () => undefined)).toBe(false);
    expect(await record.finish()).toBe(false);
    expect(await results()).toMatchObject({ passed: false, results: [{ id: 'EMPTY-1', pass: false, checks: [] }] });
  });

  it('fails a run with no scenario, and a run whose driver or cleanup reports an error after passing scenarios', async () => {
    evidence = await mkdtemp(path.join(os.tmpdir(), 'xr-recorder-cleanup-'));
    expect(await recorder({ issue: '233', evidence, checkout: '/test', data: 'synthetic' }, {}).finish()).toBe(false);
    const record = recorder({ issue: '233', evidence, checkout: '/test', data: 'synthetic' }, {});
    await record.scenario('CLEANUP-1', 'cleanup failure', async ({ expect: check }) => check(true, 'scenario passed', { id: 'x.y', expected: true, actual: true }));
    expect(await record.finish({ error: 'app did not exit' })).toBe(false);
    expect(await results()).toMatchObject({ passed: false, error: 'app did not exit',
      results: [{ id: 'CLEANUP-1', pass: true, checks: [{ id: 'x.y', ok: true, text: 'scenario passed', expected: true, actual: true }] }] });
  });

  it('fails a run whose cleanup failed or whose page threw, though every scenario passed', async () => {
    evidence = await mkdtemp(path.join(os.tmpdir(), 'xr-recorder-after-'));
    for (const extra of [{ cleanupError: 'The app did not quit within 60 seconds' }, { pageErrors: ['TypeError: x is undefined'] }]) {
      const record = recorder({ issue: '235', evidence, checkout: '/test', data: 'synthetic' }, {});
      await record.scenario('AFTER-1', 'scenario passed', async ({ expect: check }) => check(true, 'scenario passed', { id: 'x.y', expected: true, actual: true }));
      expect(await record.finish(extra)).toBe(false);
      expect(await results()).toMatchObject({ passed: false, ...extra, results: [{ id: 'AFTER-1', pass: true }] });
    }
  });

  it('keeps a failed result when provisioning stops before the recorder exists', async () => {
    evidence = await mkdtemp(path.join(os.tmpdir(), 'xr-flow-provisioning-'));
    await writeProvisioningFailure({ issue: '119', label: 'ci-web', evidence, checkout: path.resolve(import.meta.dirname, '../../../..'),
      flow: 'web-a', error: new Error('browser did not start') });
    const result = await results();
    expect(result).toMatchObject({ issue: '119', label: 'ci-web', flow: 'web-a', passed: false, phase: 'provisioning', results: [] });
    expect(result.error).toContain('browser did not start');
  });
});

describe('parallel flow runs', () => {
  type Flow = { name: string; desktop: boolean };
  const web = (name: string): Flow => ({ name, desktop: false });
  const native = (name: string): Flow => ({ name, desktop: true });
  const names = (flows: Flow[]) => flows.map((flow) => flow.name);

  it('schedules all Web flows up to the job limit ahead of Desktop flows, then runs each Desktop flow alone', () => {
    expect(names(startable([web('a'), web('b'), web('c'), web('d')], [], 3))).toEqual(['a', 'b', 'c']);
    expect(names(startable([native('n'), web('b'), web('c')], [web('a')], 3))).toEqual(['b', 'c']);
    expect(names(startable([native('n'), web('b')], [], 3))).toEqual(['b']);
    expect(names(startable([native('n1'), native('n2')], [web('a')], 3))).toEqual([]);
    expect(names(startable([native('n1'), native('n2')], [], 3))).toEqual(['n1']);
    expect(names(startable([native('n2'), web('b')], [native('n1')], 3))).toEqual([]);
  });

  it('runs all Web flows in parallel before Desktop flows while preserving input order and Desktop exclusivity', async () => {
    const flows = [native('n1'), web('a'), web('b'), native('n2'), web('c')];
    const active = new Set<string>();
    const startOrder: string[] = [];
    let webPeak = 0;
    let desktopOverlap = false;
    const holds = new Map<string, () => void>();
    const started = new Map<string, () => void>();
    const whenStarted = (name: string) => new Promise<void>((resolve) => {
      if (holds.has(name)) resolve();
      else started.set(name, resolve);
    });
    const drainMicrotasks = async () => {
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    };
    const pool = runPool(flows, 3, async (flow: Flow) => {
      if (flow.desktop && active.size > 0) desktopOverlap = true;
      if (!flow.desktop && [...active].some((name) => name.startsWith('n'))) desktopOverlap = true;
      active.add(flow.name);
      startOrder.push(flow.name);
      if (!flow.desktop) webPeak = Math.max(webPeak, active.size);
      await new Promise<void>((resolve) => {
        holds.set(flow.name, resolve);
        started.get(flow.name)?.();
      });
      active.delete(flow.name);
      return { name: flow.name, passed: true };
    });

    try {
      for (const name of ['a', 'b', 'c']) await whenStarted(name);
      expect(startOrder).toEqual(['a', 'b', 'c']);
      expect(webPeak).toBe(3);
      expect(holds.has('n1')).toBe(false);
      expect(holds.has('n2')).toBe(false);

      holds.get('a')!();
      await drainMicrotasks();
      expect(holds.has('n1')).toBe(false);
      expect(desktopOverlap).toBe(false);

      holds.get('b')!();
      await drainMicrotasks();
      expect(holds.has('n1')).toBe(false);
      expect(desktopOverlap).toBe(false);

      holds.get('c')!();
      await whenStarted('n1');
      await drainMicrotasks();
      expect(holds.has('n2')).toBe(false);
      expect(desktopOverlap).toBe(false);

      holds.get('n1')!();
      await whenStarted('n2');
      holds.get('n2')!();

      const outcomes = await pool;
      expect(desktopOverlap).toBe(false);
      expect(startOrder).toEqual(['a', 'b', 'c', 'n1', 'n2']);
      expect(outcomes).toEqual([
        { name: 'n1', passed: true },
        { name: 'a', passed: true },
        { name: 'b', passed: true },
        { name: 'n2', passed: true },
        { name: 'c', passed: true },
      ]);
    } finally {
      for (const release of holds.values()) release();
    }
  });

  it('never runs more than the job limit and finishes every flow when one fails or throws', async () => {
    const flows = ['a', 'b', 'c', 'd', 'e'].map(web);
    let running = 0;
    let peak = 0;
    const holds = new Map<string, () => void>();
    const started = new Map<string, () => void>();
    const whenStarted = (name: string) => new Promise<void>((resolve) => {
      if (holds.has(name)) resolve();
      else started.set(name, resolve);
    });
    const pool = runPool(flows, 3, async (flow: Flow) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => {
        holds.set(flow.name, resolve);
        started.get(flow.name)?.();
      });
      running -= 1;
      if (flow.name === 'c') throw new Error('driver crashed');
      return { name: flow.name, passed: flow.name !== 'a' };
    });
    const finish = async (name: string) => {
      await whenStarted(name);
      holds.get(name)!();
    };
    for (const name of ['a', 'c', 'd', 'e', 'b']) await finish(name);
    const outcomes = await pool;
    expect(peak).toBe(3);
    expect(outcomes).toEqual([
      { name: 'a', passed: false }, { name: 'b', passed: true }, { name: 'c', passed: false, error: 'driver crashed' },
      { name: 'd', passed: true }, { name: 'e', passed: true },
    ]);
  });
});
