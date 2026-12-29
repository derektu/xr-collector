// Guards the developer, not the user: broken, the scheduled local Windows nightly runner points
// at the wrong repository root when invoked without --work-dir, resets a dirty checkout, advances
// verified-commit state when reporting fails, or re-runs an already verified commit.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseNightlyArgs, runLocalNightly } from '../../../scripts/ci/run-local-nightly.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xr-nightly-runner-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseNightlyArgs', () => {
  it('defaults workDir to the repository root and branch to main when invoked without arguments', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    expect(parseNightlyArgs([])).toMatchObject({ workDir: repoRoot, branch: 'main' });
  });
});

describe('runLocalNightly', () => {
  it('refuses to run in a dirty checkout without touching git', async () => {
    const dir = makeTempDir();
    const runLogged = vi.fn(async () => 0);
    await expect(runLocalNightly(parseNightlyArgs(['--work-dir', dir]), {
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: ' M file.ts\n' } : { code: 0, stdout: 'abc1234\n' }),
      runLogged,
    })).rejects.toThrow(/dirty checkout/u);
    expect(runLogged).not.toHaveBeenCalled();
  });

  it('advances nightly-state.json only after reporting succeeds and skips subsequent runs for the same SHA', async () => {
    const dir = makeTempDir();
    const sha = 'aabbccdd11223344aabbccdd11223344aabbccdd';
    writeFileSync(path.join(dir, '.nvmrc'), `${process.version.replace(/^v/u, '')}\n`);
    const runCapture = (_cmd: string, args: string[]) => (
      args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: `${sha}\n` }
    );
    const options = parseNightlyArgs(['--work-dir', dir]);

    let reportEnv: Record<string, string | undefined> | undefined;
    const first = await runLocalNightly(options, {
      runCapture,
      runLogged: async (_cmd, args, { env }) => {
        if (args.includes('verify')) return 1;
        if (args[0] === 'scripts/ci/nightly-report.mjs') {
          reportEnv = env;
          return 1;
        }
        return 0;
      },
    });
    expect(first.exitCode).toBe(1);
    expect(first.stages.find((stage) => stage.name === 'Startup (dev, win32-x64)')?.conclusion).toBe('skipped');
    expect(first.stages.find((stage) => stage.name === 'Desktop flows (win32-x64)')?.conclusion).toBe('skipped');
    expect(reportEnv?.LOG_PATH).toMatch(/^\.local\/nightly-logs\/.+\.log$/u);
    expect(reportEnv?.EVIDENCE_DIR).toMatch(/^\.local\/nightly-logs\/.+\/evidence$/u);
    expect(existsSync(path.join(dir, '.local', 'nightly-state.json'))).toBe(false);

    const second = await runLocalNightly(options, {
      runCapture,
      runLogged: async (_cmd, args) => (args.includes('verify') ? 1 : 0),
    });
    expect(second.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(path.join(dir, '.local', 'nightly-state.json'), 'utf8'))).toMatchObject({
      lastRunSha: sha,
    });

    const thirdCalls: string[][] = [];
    const third = await runLocalNightly(options, {
      runCapture,
      runLogged: async (_cmd, args) => {
        thirdCalls.push(args);
        return 0;
      },
    });
    expect(third).toMatchObject({ exitCode: 0, skipped: true, sha });
    expect(thirdCalls.some((args) => args[0] === 'reset' || args[0] === 'scripts/ci/nightly-report.mjs')).toBe(false);
  });
});
