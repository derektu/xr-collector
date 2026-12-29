// Guards the developer, not the user.
// What makes a recorded flow pass: the recorder passes a scenario only with at least one check, all
// of them ok, and a run only when no driver or cleanup error and no uncaught page exception was reported; a flow that cannot start
// still writes a failed results.json. Flows run side by side up to the job limit, a Desktop flow
// alone, and one failing flow never stops the others.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recorder } from '../scripts/lib/drive.mjs';
import { runPool, writeProvisioningFailure } from '../scripts/lib/flows.mjs';
import { cleanUp, temp } from './support.js';

afterEach(cleanUp);
const readResults = async (evidence: string) => JSON.parse(await readFile(path.join(evidence, 'results.json'), 'utf8'));

describe('recorder', () => {
  it('fails a scenario that recorded no check, and the run with it', async () => {
    const evidence = temp('recorder-empty');
    const record = recorder({ issue: '233', evidence, checkout: '/test', data: 'synthetic' }, {});
    expect(await record.scenario('EMPTY-1', 'no checks', async () => undefined)).toBe(false);
    expect(await record.finish()).toBe(false);
    expect(await readResults(evidence)).toMatchObject({ passed: false, results: [{ id: 'EMPTY-1', pass: false, checks: [] }] });
  });

  it('fails a run with no scenario', async () => {
    const evidence = temp('recorder-none');
    expect(await recorder({ issue: '233', evidence, checkout: '/test', data: 'synthetic' }, {}).finish()).toBe(false);
  });

  it.each([
    ['no error', {}, true],
    ['driver error', { error: 'app did not exit' }, false],
    ['cleanup error', { cleanupError: 'The app did not quit within 60 seconds' }, false],
    ['uncaught page error', { pageErrors: ['TypeError: x is undefined'] }, false],
  ])('records %s after a passing scenario', async (_label, extra, passed) => {
    const evidence = temp('recorder-finish');
    const record = recorder({ issue: '235', evidence, checkout: '/test', data: 'synthetic' }, {});
    await record.scenario('RUN-1', 'scenario passed', async ({ expect: check }) => check(true, 'scenario passed'));
    expect(await record.finish(extra)).toBe(passed);
    expect(await readResults(evidence)).toMatchObject({ passed, ...extra, results: [{ id: 'RUN-1', pass: true }] });
  });

  it('keeps a failed result when provisioning stops before the recorder exists', async () => {
    const evidence = temp('flow-provisioning');
    await writeProvisioningFailure({ issue: '119', label: 'ci-web', evidence, checkout: path.resolve(import.meta.dirname, '../../../..'),
      flow: 'web-a', error: new Error('browser did not start') });
    const result = await readResults(evidence);
    expect(result).toMatchObject({ issue: '119', label: 'ci-web', flow: 'web-a', passed: false, phase: 'provisioning', results: [] });
    expect(result.error).toContain('browser did not start');
  });
});

describe('parallel flow runs', () => {
  type Flow = { name: string; desktop: boolean };
  const web = (name: string): Flow => ({ name, desktop: false });
  const native = (name: string): Flow => ({ name, desktop: true });

  it('runs Web flows up to the job limit ahead of exclusive Desktop flows while keeping order and errors', async () => {
    const flows = [native('n1'), web('a'), web('b'), native('n2'), web('c')];
    const events: string[] = [];
    let running = 0;
    let webPeak = 0;

    const outcomes = await runPool(flows, 2, async (flow: Flow) => {
      events.push(`start:${flow.name}`);
      running += 1;
      if (!flow.desktop) webPeak = Math.max(webPeak, running);
      await Promise.resolve();
      running -= 1;
      events.push(`end:${flow.name}`);
      if (flow.name === 'b') throw new Error('driver crashed');
      return { name: flow.name, passed: flow.name !== 'a' };
    });

    expect(webPeak).toBe(2);
    expect(events.filter((event) => event.startsWith('start:')).slice(0, 3)).toEqual(['start:a', 'start:b', 'start:c']);
    expect(events.slice(-4)).toEqual(['start:n1', 'end:n1', 'start:n2', 'end:n2']);
    expect(outcomes).toEqual([
      { name: 'n1', passed: true },
      { name: 'a', passed: false },
      { name: 'b', passed: false, error: 'driver crashed' },
      { name: 'n2', passed: true },
      { name: 'c', passed: true },
    ]);
  });
});
