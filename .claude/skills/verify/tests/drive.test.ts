// Guards the developer, not the user.
// Broken on Windows headless Chromium, a transient Page.captureScreenshot protocol error on an
// extension popup aborts the entire flow scenario instead of settling a frame and retrying.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recorder } from '../scripts/lib/drive.mjs';

const dirs: string[] = [];

function makeInstance() {
  const evidence = mkdtempSync(path.join(tmpdir(), 'xr-verify-drive-'));
  dirs.push(evidence);
  return {
    issue: '552',
    checkout: evidence,
    commit: 'abc1234',
    dirty: false,
    sourceHash: 'hash',
    data: 'synthetic',
    url: 'http://127.0.0.1:7250',
    evidence,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('recorder shot retry', () => {
  it('retries transient Chromium Unable to capture screenshot protocol errors and passes once capture succeeds', async () => {
    const instance = makeInstance();
    let calls = 0;
    const evaluate = vi.fn(async () => undefined);
    const screenshot = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');
    });
    const fakePage = { screenshot, evaluate };
    const record = recorder(instance, fakePage);

    const ok = await record.scenario('EXT-W2', 'popup screenshot retry', async ({ expect: check, shot }) => {
      await shot('popup-unset');
      check(true, 'captured after transient compositor error');
    });
    await record.finish();

    expect(ok).toBe(true);
    expect(screenshot).toHaveBeenCalledTimes(3);
    expect(evaluate).toHaveBeenCalledTimes(2);
    const saved = JSON.parse(readFileSync(path.join(instance.evidence, 'results.json'), 'utf8'));
    expect(saved.passed).toBe(true);
    expect(saved.shots).toEqual(['EXT-W2-popup-unset.png']);
  });

  it('fails the scenario once transient screenshot retries are exhausted', async () => {
    const instance = makeInstance();
    const evaluate = vi.fn(async () => undefined);
    const screenshot = vi.fn(async ({ path: file }: { path: string }) => {
      if (file.endsWith('-error.png')) return;
      throw new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');
    });
    const fakePage = { screenshot, evaluate };
    const record = recorder(instance, fakePage);

    const ok = await record.scenario('EXT-W2', 'exhausted screenshot retry', async ({ expect: check, shot }) => {
      await shot('popup-unset');
      check(true, 'never reached');
    });
    await record.finish();

    expect(ok).toBe(false);
    expect(screenshot.mock.calls.filter(([opts]) => !opts.path.endsWith('-error.png'))).toHaveLength(3);
    expect(evaluate).toHaveBeenCalledTimes(2);
    const saved = JSON.parse(readFileSync(path.join(instance.evidence, 'results.json'), 'utf8'));
    expect(saved.results[0].checks[0].text).toMatch(/Unable to capture screenshot/u);
  });

  it('fails at once without settling or retrying on non-transient screenshot errors', async () => {
    const instance = makeInstance();
    const evaluate = vi.fn(async () => undefined);
    const screenshot = vi.fn(async ({ path: file }: { path: string }) => {
      if (file.endsWith('-error.png')) return;
      throw new Error('page.screenshot: Target page, context or browser has been closed');
    });
    const fakePage = { screenshot, evaluate };
    const record = recorder(instance, fakePage);

    const ok = await record.scenario('EXT-W2', 'closed page error', async ({ expect: check, shot }) => {
      await shot('popup-unset');
      check(true, 'never reached');
    });
    await record.finish();

    expect(ok).toBe(false);
    expect(screenshot.mock.calls.filter(([opts]) => !opts.path.endsWith('-error.png'))).toHaveLength(1);
    expect(evaluate).not.toHaveBeenCalled();
  });
});
