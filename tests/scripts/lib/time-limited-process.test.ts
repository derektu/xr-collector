// Guards the developer, not the user: broken, a stuck npm run verify step runs until someone notices,
// and its processes keep slowing the machine down afterwards.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runWithinLimit, StoppedRun } from '../../../scripts/lib/time-limited-process.mjs';
import { IDLE_CHILD_SOURCE } from '../../support/idle-process.js';
import { itOnPosix } from '../../support/platform.js';
import { eventually } from '../../support/wait.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const gone = (pid: number) => {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as { code?: string }).code === 'ESRCH'; }
};

async function stepThatStartsIdleThen(then: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-time-limited-'));
  roots.push(root);
  const pids = path.join(root, 'pids.json');
  const script = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(IDLE_CHILD_SOURCE)}], { stdio: 'ignore' });
    grandchild.unref();
    require('node:fs').writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, grandchild.pid]));
    ${then}
  `;
  return { args: ['-e', script], pids: async () => JSON.parse(await readFile(pids, 'utf8')) as number[] };
}

itOnPosix('ends a step stuck in a synchronous loop and its descendants at its limit', async () => {
  const step = await stepThatStartsIdleThen('for (;;) {}');
  const limit = new AbortController();
  const running = runWithinLimit('spin', process.execPath, step.args, { limit: 3_000, deadline: () => limit.signal })
    .then(() => null, (error: unknown) => error);

  let pids: number[];
  let stopped: unknown;
  try {
    pids = await eventually(() => step.pids());
    limit.abort();
    stopped = await running;
  } finally {
    limit.abort();
  }

  expect(stopped).toBeInstanceOf(StoppedRun);
  expect(stopped).toMatchObject({
    exitCode: 1,
    pid: pids[0],
    message: expect.stringMatching(/^spin ran past its limit of 3000 ms/u),
  });
  for (const pid of pids) expect(gone(pid)).toBe(true);
});

itOnPosix('ends leftover processes in a finished step group and keeps the step exit code', async () => {
  const step = await stepThatStartsIdleThen('process.exitCode = 4;');
  const code = await runWithinLimit('leaver', process.execPath, step.args, { limit: 30_000 });
  const [, grandchild] = await step.pids();
  expect(code).toBe(4);
  expect(gone(grandchild!)).toBe(true);
});

it.each([0, 3])('resolves with the exit code %i of a step that finishes on its own', async (code) => {
  await expect(runWithinLimit('exit', process.execPath, ['-e', `process.exit(${code})`], { limit: 30_000 })).resolves.toBe(code);
});
