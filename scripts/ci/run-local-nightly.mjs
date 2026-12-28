#!/usr/bin/env node
// Runs the scheduled local Windows nightly verification suite in a dedicated clean checkout and
// reports results through scripts/ci/nightly-report.mjs.
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsPowerShellEnvironment } from '../lib/windows-powershell.mjs';

const RM_RETRY = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };
const RM_FILE_RETRY = { force: true, maxRetries: 20, retryDelay: 100 };

const VERIFICATION_STAGE_NAMES = [
  'Verify (win32-x64)',
  'Verify skill tests (win32-x64)',
  'Startup (dev, win32-x64)',
  'Web flows (win32-x64)',
  'Desktop flows (win32-x64)',
  'Package and startup (win32-x64)',
];

/** Derives the repository root from this script's own path. */
export function defaultWorkDir(scriptUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(scriptUrl)), '..', '..');
}

/** Parses CLI arguments for the local nightly runner. */
export function parseNightlyArgs(argv, defaults = {}) {
  const options = {
    workDir: defaults.workDir ?? defaultWorkDir(),
    repo: defaults.repo ?? 'derektu/xr-collector',
    branch: defaults.branch ?? 'main',
    hostLabel: defaults.hostLabel ?? 'win32-x64 (local)',
    npmRegistry: defaults.npmRegistry ?? '',
    npmCache: defaults.npmCache ?? '',
    webJobs: defaults.webJobs ?? 3,
    retentionDays: defaults.retentionDays ?? 14,
    force: defaults.force ?? false,
    skipReport: defaults.skipReport ?? false,
  };

  const nextValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  const parseIntFlag = (raw, flag, min) => {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min) {
      throw new Error(`Invalid integer for ${flag}: ${raw}`);
    }
    return parsed;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--work-dir':
        options.workDir = nextValue(index, arg);
        index += 1;
        break;
      case '--repo':
        options.repo = nextValue(index, arg);
        index += 1;
        break;
      case '--branch':
        options.branch = nextValue(index, arg);
        index += 1;
        break;
      case '--host-label':
        options.hostLabel = nextValue(index, arg);
        index += 1;
        break;
      case '--npm-registry':
        options.npmRegistry = nextValue(index, arg);
        index += 1;
        break;
      case '--npm-cache':
        options.npmCache = nextValue(index, arg);
        index += 1;
        break;
      case '--web-jobs':
        options.webJobs = parseIntFlag(nextValue(index, arg), arg, 1);
        index += 1;
        break;
      case '--retention-days':
        options.retentionDays = parseIntFlag(nextValue(index, arg), arg, 0);
        index += 1;
        break;
      case '--force':
        options.force = true;
        break;
      case '--skip-report':
        options.skipReport = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  options.workDir = path.resolve(options.workDir);
  return options;
}

/** Formats local timestamp `yyyyMMdd-HHmmss` for log and artifact folder names. */
export function formatRunStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatLogClock(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isPidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Acquires an exclusive per-checkout lock file, recovering stale locks whose PID has exited.
 * @param {string} lockFile
 * @param {{ pid?: number, isPidAlive?: (pid: number) => boolean, log?: (message: string) => void }} [options]
 * @returns {boolean}
 */
export function acquireNightlyLock(lockFile, { pid = process.pid, isPidAlive = isPidAliveDefault, log = () => undefined } = {}) {
  mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockFile, `${pid}\n`, { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existingText = '';
      try {
        existingText = readFileSync(lockFile, 'utf8').trim();
      } catch {
        existingText = '';
      }
      const existingPid = Number(existingText);
      if (Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
        log(`ERROR: another nightly run (PID ${existingPid}) already holds ${lockFile}; exiting.`);
        return false;
      }
      rmSync(lockFile, RM_FILE_RETRY);
    }
  }
  log(`ERROR: unable to acquire lock ${lockFile}.`);
  return false;
}

/** Releases the lock file only when it still names `pid`. */
export function releaseNightlyLock(lockFile, pid = process.pid) {
  if (!existsSync(lockFile)) return;
  try {
    const holder = readFileSync(lockFile, 'utf8').trim();
    if (holder === String(pid)) rmSync(lockFile, RM_FILE_RETRY);
  } catch {
    return;
  }
}

/** Checks that the running Node major version matches `.nvmrc` in `workDir`. */
export function checkNodeMajorVersion(workDir, actualVersion = process.version) {
  const nvmrcPath = path.join(workDir, '.nvmrc');
  if (!existsSync(nvmrcPath)) {
    return { ok: false, message: `ERROR: .nvmrc not found at ${nvmrcPath}` };
  }
  const expected = readFileSync(nvmrcPath, 'utf8').trim();
  const actual = actualVersion.replace(/^v/u, '');
  const expectedMajor = expected.split('.')[0];
  const actualMajor = actual.split('.')[0];
  if (!expectedMajor || actualMajor !== expectedMajor) {
    return {
      ok: false,
      message: `ERROR: Node major version mismatch. Expected ${expectedMajor}.x (.nvmrc pins ${expected}), got ${actualVersion}.`,
    };
  }
  if (actual !== expected) {
    return { ok: true, message: `Note: Node ${actualVersion} matches major ${expectedMajor} (.nvmrc pins ${expected}).` };
  }
  return { ok: true, message: `Node version OK: ${actualVersion}` };
}

/**
 * Resolves how to invoke npm reliably without shell quoting hazards on Windows (Node v22 refuses
 * spawning `.cmd` directly without a shell: https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2).
 */
export function resolveNpmCommand(args, {
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  fileExists = existsSync,
} = {}) {
  const envNpm = env.npm_execpath;
  if (envNpm && path.isAbsolute(envNpm) && fileExists(envNpm)) {
    return { command: execPath, args: [envNpm, ...args] };
  }
  const bundledCandidates = platform === 'win32'
    ? [path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [path.resolve(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const candidate of bundledCandidates) {
    if (fileExists(candidate)) return { command: execPath, args: [candidate, ...args] };
  }
  if (platform === 'win32') {
    return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', ...args] };
  }
  return { command: 'npm', args };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Finds lingering Windows process PIDs belonging to `workDir`, excluding `selfPid` and all of its
 * ancestor processes, using a trailing path-separator boundary so sibling prefixes are not matched.
 */
export function findWorkspaceProcessPids(processes, workDir, selfPid = process.pid) {
  const parents = new Map();
  for (const proc of processes) {
    if (Number.isInteger(proc?.pid)) parents.set(proc.pid, proc.ppid);
  }
  const protectedPids = new Set();
  let current = selfPid;
  while (Number.isInteger(current) && current > 0 && !protectedPids.has(current)) {
    protectedPids.add(current);
    current = parents.get(current) ?? 0;
  }

  const normalizedPrefix = `${workDir.replace(/[\\/]+$/u, '').toLowerCase()}\\`;
  const cmdBoundary = new RegExp(`(?:^|[\\s"'])${escapeRegExp(normalizedPrefix)}`, 'u');
  const targets = [];
  for (const proc of processes) {
    if (!Number.isInteger(proc?.pid) || protectedPids.has(proc.pid)) continue;
    const exe = typeof proc.executable === 'string' ? proc.executable.toLowerCase() : '';
    const cmd = typeof proc.command === 'string' ? proc.command.toLowerCase() : '';
    if ((exe && exe.startsWith(normalizedPrefix)) || (cmd && cmdBoundary.test(cmd))) {
      targets.push({ pid: proc.pid, name: proc.name ?? '' });
    }
  }
  return targets;
}

function listWindowsProcesses() {
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; executable = $_.ExecutablePath; command = $_.CommandLine } } | ConvertTo-Json -Compress';
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: windowsPowerShellEnvironment(),
  }).trim();
  if (!stdout) return [];
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function stopWorkspaceProcessesDefault(workDir, log) {
  if (process.platform !== 'win32') return;
  try {
    const targets = findWorkspaceProcessPids(listWindowsProcesses(), workDir, process.pid);
    for (const target of targets) {
      log(`Cleanup: terminating lingering workspace process PID=${target.pid} (${target.name})`);
      try {
        execFileSync('taskkill.exe', ['/PID', String(target.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch (error) {
        log(`Cleanup note: taskkill for PID=${target.pid} threw: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    log(`Cleanup warning: unable to enumerate workspace processes: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Removes entries in `directory` older than `retentionDays`. */
export function removeOldEntries(directory, retentionDays, { nowMs = Date.now(), log = () => undefined } = {}) {
  if (!existsSync(directory)) return;
  const cutoff = nowMs - retentionDays * 86_400_000;
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    try {
      if (statSync(full).mtimeMs < cutoff) {
        rmSync(full, RM_RETRY);
        log(`Retention cleanup removed: ${full}`);
      }
    } catch (error) {
      log(`Retention cleanup warning for ${full}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function copyFlowEvidence(localDir, labelPrefix, destinationDir, log) {
  const artifactsRoot = path.join(localDir, 'ticket-artifacts', 'nightly');
  if (!existsSync(artifactsRoot)) return;
  const matched = readdirSync(artifactsRoot).filter((name) => {
    if (!name.startsWith(labelPrefix)) return false;
    try { return statSync(path.join(artifactsRoot, name)).isDirectory(); } catch { return false; }
  });
  if (matched.length === 0) return;
  mkdirSync(destinationDir, { recursive: true });
  for (const name of matched) {
    const source = path.join(artifactsRoot, name);
    try {
      cpSync(source, path.join(destinationDir, name), { recursive: true, force: true });
    } catch (error) {
      log(`Warning: failed to copy flow evidence ${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function defaultRunLogged(command, args, { cwd, env, onLine }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let pendingStdout = '';
    let pendingStderr = '';
    const flushChunk = (buffer, chunk, flushAll = false) => {
      const combined = buffer + chunk;
      const lines = combined.split(/\r?\n/u);
      const tail = flushAll ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        if (flushAll && line === '' && lines.length === 1) continue;
        onLine(line);
      }
      return tail;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { pendingStdout = flushChunk(pendingStdout, chunk); });
    child.stderr.on('data', (chunk) => { pendingStderr = flushChunk(pendingStderr, chunk); });
    child.once('error', (error) => {
      onLine(`Command launch error (${command}): ${error.message}`);
      resolve(1);
    });
    child.once('close', (code) => {
      if (pendingStdout) flushChunk(pendingStdout, '', true);
      if (pendingStderr) flushChunk(pendingStderr, '', true);
      resolve(code ?? 1);
    });
  });
}

function defaultRunCapture(command, args, { cwd, env }) {
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout };
  } catch (error) {
    return {
      code: typeof error?.status === 'number' ? error.status : 1,
      stdout: String(error?.stdout ?? error?.stderr ?? ''),
    };
  }
}

/**
 * Executes the local Windows nightly verification suite end-to-end and returns the process exit
 * code (`0` on pass or already-verified skip, `1` on failure or lock conflict).
 * @param {ReturnType<typeof parseNightlyArgs>} options
 * @param {{
 *   now?: () => Date,
 *   pid?: number,
 *   platform?: NodeJS.Platform,
 *   execPath?: string,
 *   env?: Record<string, string | undefined>,
 *   isPidAlive?: (pid: number) => boolean,
 *   runLogged?: (command: string, args: string[], context: { cwd: string, env: Record<string, string | undefined>, onLine: (line: string) => void }) => Promise<number>,
 *   runCapture?: (command: string, args: string[], context: { cwd: string, env: Record<string, string | undefined> }) => { code: number, stdout: string },
 *   stopWorkspaceProcesses?: (workDir: string, log: (message: string) => void) => void,
 *   checkNodeMajorVersion?: typeof checkNodeMajorVersion,
 *   stdoutWrite?: (line: string) => void,
 *   resolveNpmCommand?: (args: string[], env: Record<string, string | undefined>) => { command: string, args: string[] },
 * }} [deps]
 */
export async function runLocalNightly(options, deps = {}) {
  const workDir = path.resolve(options.workDir);
  const now = deps.now ?? (() => new Date());
  const pid = deps.pid ?? process.pid;
  const platform = deps.platform ?? process.platform;
  const execPath = deps.execPath ?? process.execPath;
  const baseEnv = { ...(deps.env ?? process.env) };
  const isPidAlive = deps.isPidAlive ?? isPidAliveDefault;
  const runLogged = deps.runLogged ?? defaultRunLogged;
  const runCapture = deps.runCapture ?? defaultRunCapture;
  const stopWorkspaceProcesses = deps.stopWorkspaceProcesses ?? stopWorkspaceProcessesDefault;
  const checkNode = deps.checkNodeMajorVersion ?? checkNodeMajorVersion;
  const stdoutWrite = deps.stdoutWrite ?? ((line) => console.log(line));
  const npmResolver = deps.resolveNpmCommand ?? ((args, env) => resolveNpmCommand(args, { platform, execPath, env }));

  const stamp = formatRunStamp(now());
  const localDir = path.join(workDir, '.local');
  const logsRoot = path.join(localDir, 'nightly-logs');
  const stateFile = path.join(localDir, 'nightly-state.json');
  const lockFile = path.join(localDir, 'nightly.lock');
  const runDir = path.join(logsRoot, stamp);
  const runEvidenceDir = path.join(runDir, 'evidence');
  const jobsFile = path.join(runDir, 'jobs.json');
  const logFile = path.join(logsRoot, `${stamp}.log`);
  const relativeLogPath = `.local/nightly-logs/${stamp}.log`;
  const relativeEvidenceDir = `.local/nightly-logs/${stamp}/evidence`;

  mkdirSync(logsRoot, { recursive: true });

  const writeRawLine = (line) => {
    stdoutWrite(line);
    appendFileSync(logFile, `${line}\n`, 'utf8');
  };
  const log = (message) => writeRawLine(`[${formatLogClock(now())}] ${message}`);

  if (!acquireNightlyLock(lockFile, { pid, isPidAlive, log })) {
    return { exitCode: 1, skipped: false, stages: [] };
  }

  try {
    log(`Starting local Windows nightly in ${workDir} (repo=${options.repo}, branch=${options.branch}, host=${options.hostLabel})`);

    const status = runCapture('git', ['status', '--porcelain'], { cwd: workDir, env: baseEnv });
    if (status.code !== 0) {
      throw new Error(`git status --porcelain failed with exit code ${status.code}`);
    }
    if (status.stdout.trim()) {
      throw new Error('Refusing to reset a dirty checkout; run this script only in a dedicated clean nightly checkout.');
    }

    const nowMs = now().getTime();
    removeOldEntries(logsRoot, options.retentionDays, { nowMs, log });
    removeOldEntries(path.join(localDir, 'ticket-artifacts', 'nightly'), options.retentionDays, { nowMs, log });

    mkdirSync(runEvidenceDir, { recursive: true });
    const stages = [];

    const invokeLogged = async (command, args, env = baseEnv) => {
      log(`RUN: ${command} ${args.join(' ')}`.trim());
      return runLogged(command, args, { cwd: workDir, env, onLine: writeRawLine });
    };

    const invokeNpm = async (args, env = baseEnv) => {
      const resolved = npmResolver(args, env);
      return invokeLogged(resolved.command, resolved.args, env);
    };

    const invokeStage = async (name, action) => {
      log(`=== Stage: ${name} ===`);
      const started = now().getTime();
      let passed = false;
      let note = '';
      try {
        const result = await action();
        if (typeof result === 'number') {
          passed = result === 0;
          if (!passed) note = `exit code ${result}`;
        } else {
          passed = Boolean(result);
        }
      } catch (error) {
        passed = false;
        note = error instanceof Error ? error.message : String(error);
        log(`Stage exception in ${name}: ${note}`);
      }
      const durationSeconds = Math.round(((now().getTime() - started) / 1000) * 10) / 10;
      const conclusion = passed ? 'success' : 'failure';
      log(`=== Stage result: ${name} -> ${conclusion} (${durationSeconds}s) ===`);
      stages.push({
        name,
        conclusion,
        durationSeconds,
        ...(!passed && note ? { log: note } : {}),
      });
      return passed;
    };

    const addSkipped = (name) => stages.push({ name, conclusion: 'skipped', durationSeconds: 0 });
    const addAllVerificationSkipped = () => {
      for (const name of VERIFICATION_STAGE_NAMES) addSkipped(name);
    };

    const headCapture = runCapture('git', ['rev-parse', 'HEAD'], { cwd: workDir, env: baseEnv });
    let sha = headCapture.code === 0 && headCapture.stdout.trim() ? headCapture.stdout.trim() : '0000000';
    let syncPassed = false;

    const fetchCode = await invokeLogged('git', ['fetch', 'origin', options.branch]);
    if (fetchCode !== 0) {
      stages.push({
        name: 'Sync repository (win32-x64)',
        conclusion: 'failure',
        durationSeconds: 0,
        log: `git fetch exited with ${fetchCode}`,
      });
    } else {
      const resolved = runCapture('git', ['rev-parse', `origin/${options.branch}`], { cwd: workDir, env: baseEnv });
      if (resolved.code !== 0 || !resolved.stdout.trim()) {
        stages.push({
          name: 'Sync repository (win32-x64)',
          conclusion: 'failure',
          durationSeconds: 0,
          log: `unable to resolve origin/${options.branch}`,
        });
      } else {
        sha = resolved.stdout.trim();
        if (!options.force && existsSync(stateFile)) {
          try {
            const previous = JSON.parse(readFileSync(stateFile, 'utf8'));
            if (previous?.lastRunSha === sha) {
              log(`Commit ${sha} on origin/${options.branch} was already verified; skipping (pass --force to rerun).`);
              return { exitCode: 0, skipped: true, sha, stages: [] };
            }
          } catch {
            log(`Warning: unreadable nightly state file ${stateFile}; continuing with run.`);
          }
        }

        syncPassed = await invokeStage('Sync repository (win32-x64)', async () => {
          const resetCode = await invokeLogged('git', ['reset', '--hard', `origin/${options.branch}`]);
          if (resetCode !== 0) return resetCode;
          return invokeLogged('git', ['clean', '-fd', '-e', '.local']);
        });
      }
    }

    if (!syncPassed) {
      addSkipped('Install dependencies and runtimes (win32-x64)');
      addAllVerificationSkipped();
    } else {
      const runEnv = { ...baseEnv };
      if (options.npmRegistry) {
        runEnv.npm_config_registry = options.npmRegistry;
        log('Configured npm_config_registry from --npm-registry.');
      }
      if (options.npmCache) {
        runEnv.npm_config_cache = options.npmCache;
        log('Configured npm_config_cache from --npm-cache.');
      }

      try {
        const setupPassed = await invokeStage('Install dependencies and runtimes (win32-x64)', async () => {
          const nodeCheck = checkNode(workDir, process.version);
          log(nodeCheck.message);
          if (!nodeCheck.ok) return false;
          const ciCode = await invokeNpm(['ci', '--prefer-offline'], runEnv);
          if (ciCode !== 0) return ciCode;
          const rtCode = await invokeNpm(['run', 'prepare:runtime', '--', 'win'], runEnv);
          if (rtCode !== 0) return rtCode;
          const electronCode = await invokeLogged(execPath, ['node_modules/electron/install.js'], runEnv);
          if (electronCode !== 0) return electronCode;
          return invokeLogged(execPath, ['node_modules/playwright/cli.js', 'install', 'chromium'], runEnv);
        });

        if (!setupPassed) {
          addAllVerificationSkipped();
        } else {
          const verifyPassed = await invokeStage('Verify (win32-x64)', () => invokeNpm(
            ['run', 'verify'],
            { ...runEnv, PBT_RANDOM: '1', PBT_RUNS: '500' },
          ));

          await invokeStage('Verify skill tests (win32-x64)', () => invokeNpm(['run', 'test:verify-skill'], runEnv));

          let buildReady = verifyPassed;
          if (!buildReady) {
            log('Verify failed before or during build; running npm run build before dev startup and Desktop flows.');
            buildReady = (await invokeNpm(['run', 'build'], runEnv)) === 0;
          }

          if (buildReady) {
            await invokeStage('Startup (dev, win32-x64)', () => invokeLogged(
              execPath,
              ['.claude/skills/verify/scripts/startup.mjs', '--evidence', path.join(runEvidenceDir, 'startup-dev')],
              runEnv,
            ));
          } else {
            addSkipped('Startup (dev, win32-x64)');
          }

          const webLabel = `${stamp}-web`;
          await invokeStage('Web flows (win32-x64)', async () => {
            const code = await invokeLogged(
              execPath,
              [
                '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
                '--web', '--jobs', String(options.webJobs), '--issue', 'nightly', '--label', webLabel,
              ],
              runEnv,
            );
            copyFlowEvidence(localDir, webLabel, path.join(runEvidenceDir, 'web'), log);
            return code;
          });

          if (buildReady) {
            const desktopLabel = `${stamp}-desktop`;
            await invokeStage('Desktop flows (win32-x64)', async () => {
              const code = await invokeLogged(
                execPath,
                [
                  '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
                  '--desktop', '--issue', 'nightly', '--label', desktopLabel,
                ],
                runEnv,
              );
              copyFlowEvidence(localDir, desktopLabel, path.join(runEvidenceDir, 'desktop'), log);
              return code;
            });
          } else {
            addSkipped('Desktop flows (win32-x64)');
          }

          await invokeStage('Package and startup (win32-x64)', async () => {
            const releaseDir = path.join(workDir, 'release');
            if (existsSync(releaseDir)) rmSync(releaseDir, RM_RETRY);
            const packageCode = await invokeNpm(['run', 'package:win'], runEnv);
            if (packageCode !== 0) return packageCode;
            return invokeLogged(
              execPath,
              [
                '.claude/skills/verify/scripts/startup.mjs',
                '--app', path.join('release', 'win-unpacked', 'XR Collector.exe'),
                '--evidence', path.join(runEvidenceDir, 'startup-packaged'),
              ],
              runEnv,
            );
          });
        }
      } finally {
        stopWorkspaceProcesses(workDir, log);
      }
    }

    const allPassed = stages.length > 0 && stages.every((stage) => stage.conclusion === 'success');
    const summary = {
      repo: options.repo,
      branch: options.branch,
      sha,
      hostLabel: options.hostLabel,
      finishedAt: now().toISOString(),
      jobs: stages,
    };
    mkdirSync(path.dirname(jobsFile), { recursive: true });
    writeFileSync(jobsFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

    let reportSucceeded = true;
    if (options.skipReport) {
      log('SkipReport is set; skipped nightly-report.mjs and did not advance nightly-state.json.');
    } else {
      const projectOwner = options.repo.split('/')[0] ?? '';
      const reportEnv = {
        ...baseEnv,
        JOBS_FILE: jobsFile,
        RESULTS_DIR: runEvidenceDir,
        GITHUB_REPOSITORY: options.repo,
        REF_NAME: options.branch,
        SHA: sha,
        HOST_LABEL: options.hostLabel,
        LOG_PATH: relativeLogPath,
        EVIDENCE_DIR: relativeEvidenceDir,
        PROJECT_OWNER: projectOwner,
        PROJECT_NUMBER: '3',
      };
      const reportCode = await invokeLogged(execPath, ['scripts/ci/nightly-report.mjs'], reportEnv);
      reportSucceeded = reportCode === 0;
      if (reportSucceeded) {
        writeFileSync(stateFile, `${JSON.stringify({ lastRunSha: sha, lastRunAt: now().toISOString(), passed: allPassed }, null, 2)}\n`, 'utf8');
      } else {
        log('ERROR: nightly-report.mjs failed; nightly-state.json was not advanced.');
      }
    }

    if (allPassed && reportSucceeded) {
      log(`Local Windows nightly PASSED for ${sha}.`);
      return { exitCode: 0, skipped: false, sha, stages, jobsFile };
    }
    log(`Local Windows nightly FAILED for ${sha}.`);
    return { exitCode: 1, skipped: false, sha, stages, jobsFile };
  } finally {
    releaseNightlyLock(lockFile, pid);
  }
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const options = parseNightlyArgs(process.argv.slice(2));
  const result = await runLocalNightly(options);
  process.exitCode = result.exitCode;
}
