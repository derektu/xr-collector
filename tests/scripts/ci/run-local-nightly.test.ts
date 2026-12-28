// Guards the developer, not the user: broken, the scheduled local Windows nightly runner fails to
// find the repo when invoked without --work-dir, resets a dirty checkout, overlaps two runs, kills
// sibling workspace processes, skips reporting on failure, or advances verified-commit state when
// reporting fails.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_FLOW_JOBS,
  LOCAL_PREP_STAGE_NAMES,
  NIGHTLY_VERIFY_ENV,
  createLocalNightlyStages,
} from '../../../scripts/ci/nightly-stages.mjs';
import {
  defaultWorkDir,
  findWorkspaceProcessPids,
  parseNightlyArgs,
  removeOldEntries,
  runLocalNightly,
} from '../../../scripts/ci/run-local-nightly.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'xr-nightly-runner-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('defaultWorkDir and parseNightlyArgs', () => {
  it('resolves the repository root by default, parses flags, and rejects invalid arguments', () => {
    const root = defaultWorkDir();
    expect(existsSync(path.join(root, 'package.json'))).toBe(true);
    expect(parseNightlyArgs([])).toMatchObject({
      workDir: root,
      branch: 'main',
      webJobs: DEFAULT_WEB_FLOW_JOBS,
      retentionDays: 14,
      force: false,
      skipReport: false,
    });

    const dir = makeTempDir();
    expect(parseNightlyArgs([
      '--work-dir', dir,
      '--branch', 'release',
      '--npm-registry', 'http://mirror.local/',
      '--npm-cache', path.join(dir, 'cache'),
      '--web-jobs', '2',
      '--retention-days', '7',
      '--force',
      '--skip-report',
    ])).toMatchObject({
      workDir: path.resolve(dir),
      branch: 'release',
      npmRegistry: 'http://mirror.local/',
      npmCache: path.join(dir, 'cache'),
      webJobs: 2,
      retentionDays: 7,
      force: true,
      skipReport: true,
    });

    expect(() => parseNightlyArgs(['--unknown'])).toThrow();
    expect(() => parseNightlyArgs(['--web-jobs', '0'])).toThrow(/Invalid integer/u);
    expect(() => parseNightlyArgs(['--retention-days=-1'])).toThrow(/Invalid integer/u);
    expect(() => parseNightlyArgs(['--branch'])).toThrow();
  });
});

describe('findWorkspaceProcessPids and removeOldEntries', () => {
  it('matches only processes inside workDir while protecting self, ancestors, and sibling prefixes', () => {
    const processes = [
      { pid: 10, ppid: 1, name: 'services.exe', executable: 'C:\\Windows\\System32\\services.exe', command: '' },
      { pid: 20, ppid: 10, name: 'taskeng.exe', executable: 'C:\\Windows\\System32\\taskeng.exe', command: 'C:\\Work\\xr-collector-nightly\\scripts\\ci\\run-local-nightly.mjs' },
      { pid: 30, ppid: 20, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node C:\\Work\\xr-collector-nightly\\scripts\\ci\\run-local-nightly.mjs' },
      { pid: 40, ppid: 30, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node "C:\\Work\\xr-collector-nightly\\.claude\\skills\\verify\\scripts\\server.mts"' },
      { pid: 41, ppid: 1, name: 'XR Collector.exe', executable: 'C:\\Work\\xr-collector-nightly\\release\\win-unpacked\\XR Collector.exe', command: '' },
      { pid: 50, ppid: 1, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node C:\\Work\\xr-collector-nightly-other\\index.js' },
    ];
    expect(findWorkspaceProcessPids(processes, 'C:\\Work\\xr-collector-nightly', 30)).toEqual([
      { pid: 40, name: 'node.exe' },
      { pid: 41, name: 'XR Collector.exe' },
    ]);
  });

  it('removes entries older than retentionDays and keeps recent ones', () => {
    const dir = makeTempDir();
    const oldFile = path.join(dir, 'old.log');
    const freshFile = path.join(dir, 'fresh.log');
    writeFileSync(oldFile, 'old');
    writeFileSync(freshFile, 'fresh');
    const nowMs = Date.UTC(2026, 11, 28, 8, 0, 0);
    utimesSync(oldFile, new Date(nowMs - 15 * 86_400_000), new Date(nowMs - 15 * 86_400_000));
    utimesSync(freshFile, new Date(nowMs - 2 * 86_400_000), new Date(nowMs - 2 * 86_400_000));

    removeOldEntries(dir, 14, { nowMs });

    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);
  });
});

describe('runLocalNightly', () => {
  const fixedNow = () => new Date(2026, 11, 28, 8, 0, 0);

  function baseOptions(workDir: string, overrides: Record<string, unknown> = {}) {
    return parseNightlyArgs(['--work-dir', workDir], overrides);
  }

  it('exits with code 1 when another live nightly run holds the lock and recovers a stale lock', async () => {
    const dir = makeTempDir();
    const localDir = path.join(dir, '.local');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(path.join(localDir, 'nightly.lock'), '1001\n');
    const lines: string[] = [];

    const busy = await runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      pid: 1002,
      isPidAlive: (pid) => pid === 1001,
      stdoutWrite: (line) => lines.push(line),
    });
    expect(busy).toEqual({ exitCode: 1, skipped: false, stages: [] });
    expect(lines.some((line) => line.includes('PID 1001') && line.includes('nightly.lock'))).toBe(true);
    expect(readFileSync(path.join(localDir, 'nightly.lock'), 'utf8').trim()).toBe('1001');

    writeFileSync(path.join(localDir, 'nightly-state.json'), JSON.stringify({ lastRunSha: 'deadbeef1234567' }));
    const recovered = await runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      pid: 1003,
      isPidAlive: () => false,
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'deadbeef1234567\n' }),
      runLogged: async () => 0,
      stdoutWrite: () => undefined,
    });
    expect(recovered).toMatchObject({ exitCode: 0, skipped: true });
    expect(existsSync(path.join(localDir, 'nightly.lock'))).toBe(false);
  });

  it('refuses to run in a dirty checkout without touching git', async () => {
    const dir = makeTempDir();
    const runLogged = vi.fn(async () => 0);
    await expect(runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: ' M file.ts\n' } : { code: 0, stdout: 'abc1234\n' }),
      runLogged,
      stdoutWrite: () => undefined,
    })).rejects.toThrow(/dirty checkout/u);
    expect(runLogged).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, '.local', 'nightly.lock'))).toBe(false);
  });

  it('skips when origin/<branch> matches lastRunSha unless --force is set', async () => {
    const dir = makeTempDir();
    const localDir = path.join(dir, '.local');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(path.join(localDir, 'nightly-state.json'), JSON.stringify({ lastRunSha: 'deadbeef1234567' }));

    const calls: string[] = [];
    const skipped = await runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'deadbeef1234567\n' }),
      runLogged: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return 0;
      },
      stdoutWrite: () => undefined,
    });
    expect(skipped).toMatchObject({ exitCode: 0, skipped: true, sha: 'deadbeef1234567' });
    expect(calls).toEqual(['git fetch origin main']);

    const forcedCalls: string[] = [];
    const forced = await runLocalNightly(baseOptions(dir, { force: true, skipReport: true }), {
      now: fixedNow,
      execPath: 'node',
      resolveNpmCommand: (args) => ({ command: 'npm', args }),
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'deadbeef1234567\n' }),
      runLogged: async (cmd, args) => {
        forcedCalls.push(`${cmd} ${args.join(' ')}`);
        return 0;
      },
      stopWorkspaceProcesses: () => undefined,
      stdoutWrite: () => undefined,
    });
    expect(forced.skipped).toBe(false);
    expect(forcedCalls).toContain('git reset --hard origin/main');
  });

  it('executes every configured stage, copies flow evidence, invokes nightly-report.mjs, and advances state', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.nvmrc'), `${process.version.replace(/^v/u, '')}\n`);
    const recordedCalls: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const stopWorkspaceProcesses = vi.fn();

    const result = await runLocalNightly(baseOptions(dir, {
      npmRegistry: 'http://mirror.local/',
      npmCache: path.join(dir, 'npm-cache'),
    }), {
      now: fixedNow,
      execPath: 'node',
      resolveNpmCommand: (args) => ({ command: 'npm', args }),
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: '1122334455667788\n' }),
      runLogged: async (cmd, args, { env }) => {
        recordedCalls.push({ cmd, args, env });
        if (args[0] === '.claude/skills/verify/scripts/verify.mjs' && args.includes('--web')) {
          const label = args[args.indexOf('--label') + 1]!;
          const ev = path.join(dir, '.local', 'ticket-artifacts', 'nightly', `${label}-sample`);
          mkdirSync(ev, { recursive: true });
          writeFileSync(path.join(ev, 'results.json'), '{"passed":true}');
        }
        return 0;
      },
      stopWorkspaceProcesses,
      stdoutWrite: () => undefined,
    });

    const expectedStageCount = 2 + createLocalNightlyStages({ stamp: '20261228-080000', runEvidenceDir: 'ev' }).length;
    expect(result.exitCode).toBe(0);
    expect(result.stages).toHaveLength(expectedStageCount);
    expect(result.stages.every((stage) => stage.conclusion === 'success')).toBe(true);
    expect(stopWorkspaceProcesses).toHaveBeenCalledTimes(1);

    const verifyCall = recordedCalls.find((c) => c.cmd === 'npm' && c.args[1] === 'verify');
    expect(verifyCall?.env).toMatchObject({
      ...NIGHTLY_VERIFY_ENV,
      npm_config_registry: 'http://mirror.local/',
      npm_config_cache: path.join(dir, 'npm-cache'),
    });

    const reportCall = recordedCalls.find((c) => c.args[0] === 'scripts/ci/nightly-report.mjs');
    expect(reportCall?.env).toMatchObject({
      GITHUB_REPOSITORY: 'derektu/xr-collector',
      REF_NAME: 'main',
      SHA: '1122334455667788',
      HOST_LABEL: 'win32-x64 (local)',
      LOG_PATH: '.local/nightly-logs/20261228-080000.log',
      EVIDENCE_DIR: '.local/nightly-logs/20261228-080000/evidence',
    });
    expect(existsSync(path.join(dir, '.local', 'nightly-logs', '20261228-080000', 'evidence', 'web', '20261228-080000-web-sample', 'results.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, '.local', 'nightly-state.json'), 'utf8'))).toMatchObject({
      lastRunSha: '1122334455667788',
      passed: true,
    });
  });

  it('runs fallback build when Verify fails, skips state advance on report failure, and skips downstream stages on fetch failure', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.nvmrc'), `${process.version.replace(/^v/u, '')}\n`);
    const commands: string[] = [];

    const verifyFail = await runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      execPath: 'node',
      resolveNpmCommand: (args) => ({ command: 'npm', args }),
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'aabbccdd\n' }),
      runLogged: async (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'npm' && args[1] === 'verify') return 1;
        if (args[0] === 'scripts/ci/nightly-report.mjs') return 1;
        return 0;
      },
      stopWorkspaceProcesses: () => undefined,
      stdoutWrite: () => undefined,
    });
    expect(verifyFail.exitCode).toBe(1);
    expect(commands).toContain('npm run build');
    expect(verifyFail.stages.find((s) => s.name === 'Verify (win32-x64)')?.conclusion).toBe('failure');
    expect(verifyFail.stages.find((s) => s.name === 'Startup (dev, win32-x64)')?.conclusion).toBe('success');
    expect(existsSync(path.join(dir, '.local', 'nightly-state.json'))).toBe(false);

    const fetchFailDir = makeTempDir();
    const fetchFail = await runLocalNightly(baseOptions(fetchFailDir, { skipReport: true }), {
      now: fixedNow,
      execPath: 'node',
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'fallback123\n' }),
      runLogged: async (_cmd, args) => (args[0] === 'fetch' ? 128 : 0),
      stdoutWrite: () => undefined,
    });
    expect(fetchFail.exitCode).toBe(1);
    expect(fetchFail.stages[0]).toMatchObject({ name: LOCAL_PREP_STAGE_NAMES.sync, conclusion: 'failure' });
    expect(fetchFail.stages.slice(1).every((s) => s.conclusion === 'skipped')).toBe(true);
  });
});
