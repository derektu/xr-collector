// Broken, the scheduled local Windows nightly runner fails to find the repo when invoked without
// --work-dir, resets a dirty checkout, overlaps two runs, kills sibling workspace processes, skips
// reporting on failure, or advances its verified-commit state when reporting fails.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireNightlyLock,
  checkNodeMajorVersion,
  defaultWorkDir,
  findWorkspaceProcessPids,
  parseNightlyArgs,
  releaseNightlyLock,
  removeOldEntries,
  resolveNpmCommand,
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
  it('resolves the repository root when --work-dir is omitted', () => {
    const root = defaultWorkDir();
    expect(existsSync(path.join(root, 'package.json'))).toBe(true);
    expect(existsSync(path.join(root, '.nvmrc'))).toBe(true);

    const parsed = parseNightlyArgs([]);
    expect(parsed.workDir).toBe(root);
    expect(parsed).toMatchObject({
      repo: 'derektu/xr-collector',
      branch: 'main',
      hostLabel: 'win32-x64 (local)',
      npmRegistry: '',
      npmCache: '',
      webJobs: 3,
      retentionDays: 14,
      force: false,
      skipReport: false,
    });
  });

  it('parses all flags and rejects unknown options or invalid integers', () => {
    const dir = makeTempDir();
    const parsed = parseNightlyArgs([
      '--work-dir', dir,
      '--repo', 'owner/repo',
      '--branch', 'release',
      '--host-label', 'win-host',
      '--npm-registry', 'http://mirror.local/',
      '--npm-cache', path.join(dir, 'cache'),
      '--web-jobs', '2',
      '--retention-days', '7',
      '--force',
      '--skip-report',
    ]);
    expect(parsed).toEqual({
      workDir: path.resolve(dir),
      repo: 'owner/repo',
      branch: 'release',
      hostLabel: 'win-host',
      npmRegistry: 'http://mirror.local/',
      npmCache: path.join(dir, 'cache'),
      webJobs: 2,
      retentionDays: 7,
      force: true,
      skipReport: true,
    });
    expect(() => parseNightlyArgs(['--unknown'])).toThrow(/Unknown option/u);
    expect(() => parseNightlyArgs(['--web-jobs', '0'])).toThrow(/Invalid integer/u);
    expect(() => parseNightlyArgs(['--retention-days', '-1'])).toThrow(/Invalid integer/u);
    expect(() => parseNightlyArgs(['--branch'])).toThrow(/Missing value/u);
  });
});

describe('acquireNightlyLock and releaseNightlyLock', () => {
  it('blocks a second live run, recovers a stale lock, and releases only its own PID', () => {
    const dir = makeTempDir();
    const lockFile = path.join(dir, '.local', 'nightly.lock');
    const logs: string[] = [];

    expect(acquireNightlyLock(lockFile, { pid: 1001, isPidAlive: () => true, log: (m) => { logs.push(m); } })).toBe(true);
    expect(acquireNightlyLock(lockFile, { pid: 1002, isPidAlive: (pid) => pid === 1001, log: (m) => { logs.push(m); } })).toBe(false);
    expect(logs.some((line) => line.includes('PID 1001'))).toBe(true);

    releaseNightlyLock(lockFile, 1002);
    expect(existsSync(lockFile)).toBe(true);

    expect(acquireNightlyLock(lockFile, { pid: 1003, isPidAlive: () => false })).toBe(true);
    expect(readFileSync(lockFile, 'utf8').trim()).toBe('1003');

    releaseNightlyLock(lockFile, 1003);
    expect(existsSync(lockFile)).toBe(false);
  });
});

describe('checkNodeMajorVersion', () => {
  it('accepts matching major versions and rejects missing .nvmrc or major mismatch', () => {
    const dir = makeTempDir();
    expect(checkNodeMajorVersion(dir, 'v22.22.3').ok).toBe(false);

    writeFileSync(path.join(dir, '.nvmrc'), '22.22.3\n');
    expect(checkNodeMajorVersion(dir, 'v22.22.3')).toMatchObject({ ok: true });
    expect(checkNodeMajorVersion(dir, 'v22.23.2')).toMatchObject({ ok: true });
    expect(checkNodeMajorVersion(dir, 'v20.19.0')).toMatchObject({ ok: false });
  });
});

describe('resolveNpmCommand', () => {
  it('uses npm_execpath when present, bundled npm-cli.js on direct Windows launch, and safe fallbacks otherwise', () => {
    expect(resolveNpmCommand(['run', 'verify'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { npm_execpath: path.resolve('custom-npm-cli.js') },
      fileExists: () => true,
    })).toEqual({ command: 'C:\\Program Files\\nodejs\\node.exe', args: [path.resolve('custom-npm-cli.js'), 'run', 'verify'] });

    const winBundled = path.join(path.dirname('C:\\Program Files\\nodejs\\node.exe'), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    expect(resolveNpmCommand(['ci'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: {},
      fileExists: (candidate) => candidate === winBundled,
    })).toEqual({ command: 'C:\\Program Files\\nodejs\\node.exe', args: [winBundled, 'ci'] });

    expect(resolveNpmCommand(['ci'], {
      platform: 'win32',
      execPath: 'C:\\custom\\node.exe',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      fileExists: () => false,
    })).toEqual({ command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', 'ci'] });

    expect(resolveNpmCommand(['ci'], {
      platform: 'darwin',
      execPath: '/usr/local/bin/node',
      env: {},
      fileExists: () => false,
    })).toEqual({ command: 'npm', args: ['ci'] });
  });
});

describe('findWorkspaceProcessPids', () => {
  it('matches only processes inside workDir while protecting self, ancestors, and sibling prefixes', () => {
    const processes = [
      { pid: 10, ppid: 1, name: 'services.exe', executable: 'C:\\Windows\\System32\\services.exe', command: '' },
      { pid: 20, ppid: 10, name: 'taskeng.exe', executable: 'C:\\Windows\\System32\\taskeng.exe', command: 'C:\\Work\\xr-collector-nightly\\scripts\\ci\\run-local-nightly.mjs' },
      { pid: 30, ppid: 20, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node C:\\Work\\xr-collector-nightly\\scripts\\ci\\run-local-nightly.mjs' },
      { pid: 40, ppid: 30, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node "C:\\Work\\xr-collector-nightly\\.claude\\skills\\verify\\scripts\\server.mts"' },
      { pid: 41, ppid: 1, name: 'XR Collector.exe', executable: 'C:\\Work\\xr-collector-nightly\\release\\win-unpacked\\XR Collector.exe', command: '' },
      { pid: 50, ppid: 1, name: 'node.exe', executable: 'C:\\Program Files\\nodejs\\node.exe', command: 'node C:\\Work\\xr-collector-nightly-other\\index.js' },
      { pid: 51, ppid: 1, name: 'electron.exe', executable: 'C:\\Work\\xr-collector-nightly-other\\app.exe', command: '' },
    ];
    expect(findWorkspaceProcessPids(processes, 'C:\\Work\\xr-collector-nightly', 30)).toEqual([
      { pid: 40, name: 'node.exe' },
      { pid: 41, name: 'XR Collector.exe' },
    ]);
  });
});

describe('removeOldEntries', () => {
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
    const result = await runLocalNightly(baseOptions(dir), {
      now: fixedNow,
      runCapture: (_cmd, args) => (args[0] === 'status' ? { code: 0, stdout: '' } : { code: 0, stdout: 'deadbeef1234567\n' }),
      runLogged: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return 0;
      },
      stdoutWrite: () => undefined,
    });
    expect(result).toMatchObject({ exitCode: 0, skipped: true, sha: 'deadbeef1234567' });
    expect(calls).toEqual(['git fetch origin main']);
    expect(existsSync(path.join(localDir, 'nightly.lock'))).toBe(false);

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
    expect(forced.stages[0]).toMatchObject({ name: 'Sync repository (win32-x64)', conclusion: 'success' });
  });

  it('runs all 8 stages, copies flow evidence, invokes nightly-report.mjs with relative paths, and updates state', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, '.nvmrc'), `${process.version.replace(/^v/u, '')}\n`);
    const recordedCalls: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const stopWorkspaceProcesses = vi.fn();

    const result = await runLocalNightly(baseOptions(dir, {
      npmRegistry: 'http://mirror.local/',
      npmCache: path.join(dir, 'npm-cache'),
      webJobs: 2,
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

    expect(result.exitCode).toBe(0);
    expect(result.stages.map((s) => [s.name, s.conclusion])).toEqual([
      ['Sync repository (win32-x64)', 'success'],
      ['Install dependencies and runtimes (win32-x64)', 'success'],
      ['Verify (win32-x64)', 'success'],
      ['Verify skill tests (win32-x64)', 'success'],
      ['Startup (dev, win32-x64)', 'success'],
      ['Web flows (win32-x64)', 'success'],
      ['Desktop flows (win32-x64)', 'success'],
      ['Package and startup (win32-x64)', 'success'],
    ]);
    expect(stopWorkspaceProcesses).toHaveBeenCalledTimes(1);

    const verifyCall = recordedCalls.find((c) => c.cmd === 'npm' && c.args[1] === 'verify');
    expect(verifyCall?.env).toMatchObject({
      PBT_RANDOM: '1',
      PBT_RUNS: '500',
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
      PROJECT_OWNER: 'derektu',
      PROJECT_NUMBER: '3',
    });
    expect(existsSync(path.join(dir, '.local', 'nightly-logs', '20261228-080000', 'evidence', 'web', '20261228-080000-web-sample', 'results.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, '.local', 'nightly-state.json'), 'utf8'))).toMatchObject({
      lastRunSha: '1122334455667788',
      passed: true,
    });
  });

  it('runs fallback build when Verify fails, skips state advance when reporting fails, and reports fetch failure', async () => {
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
    expect(fetchFail.stages[0]).toMatchObject({ name: 'Sync repository (win32-x64)', conclusion: 'failure' });
    expect(fetchFail.stages.slice(1).every((s) => s.conclusion === 'skipped')).toBe(true);
    expect(existsSync(path.join(fetchFailDir, '.local', 'nightly-state.json'))).toBe(false);
  });
});
