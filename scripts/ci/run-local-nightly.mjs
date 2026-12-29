#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkNodeMajorVersion, resolveNpmCommand } from '../lib/node-runtime.mjs';
import { withPidLock } from '../lib/pid-lock.mjs';
import { LOCAL_PREP_STAGE_NAMES, createLocalNightlyStages } from './nightly-stages.mjs';

const REPO = 'derektu/xr-collector';
const HOST_LABEL = 'win32-x64 (local)';
const RETENTION_DAYS = 14;
const RM_RETRY = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };

function defaultWorkDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * Parses CLI arguments for the local nightly runner.
 * @param {string[]} argv
 */
export function parseNightlyArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      'work-dir': { type: 'string' },
      branch: { type: 'string' },
      'npm-registry': { type: 'string' },
      'npm-cache': { type: 'string' },
      force: { type: 'boolean' },
      'skip-report': { type: 'boolean' },
    },
  });

  return {
    workDir: path.resolve(values['work-dir'] ?? defaultWorkDir()),
    branch: values.branch ?? 'main',
    npmRegistry: values['npm-registry'] ?? '',
    npmCache: values['npm-cache'] ?? '',
    force: values.force ?? false,
    skipReport: values['skip-report'] ?? false,
  };
}

function formatRunStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatLogClock(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function removeOldEntries(directory, log) {
  if (!existsSync(directory)) return;
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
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
    readline.createInterface({ input: child.stdout }).on('line', onLine);
    readline.createInterface({ input: child.stderr }).on('line', onLine);
    child.once('error', (error) => {
      onLine(`Command launch error (${command}): ${error.message}`);
      resolve(1);
    });
    child.once('close', (code) => resolve(code ?? 1));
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
 * code (`0` on pass or already-verified skip, `1` on failure).
 * @param {ReturnType<typeof parseNightlyArgs>} options
 * @param {{
 *   runLogged?: (command: string, args: string[], context: { cwd: string, env: Record<string, string | undefined>, onLine: (line: string) => void }) => Promise<number>,
 *   runCapture?: (command: string, args: string[], context: { cwd: string, env: Record<string, string | undefined> }) => { code: number, stdout: string },
 * }} [deps]
 * @returns {Promise<{
 *   exitCode: number,
 *   skipped: boolean,
 *   sha?: string,
 *   stages: Array<{ name: string, conclusion: string, durationSeconds: number, log?: string }>,
 *   jobsFile?: string,
 * }>}
 */
export async function runLocalNightly(options, deps = {}) {
  const workDir = path.resolve(options.workDir);
  const baseEnv = { ...process.env };
  const runLogged = deps.runLogged ?? defaultRunLogged;
  const runCapture = deps.runCapture ?? defaultRunCapture;

  const stamp = formatRunStamp();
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
    console.log(line);
    appendFileSync(logFile, `${line}\n`, 'utf8');
  };
  const log = (message) => writeRawLine(`[${formatLogClock()}] ${message}`);

  return withPidLock(lockFile, async () => {
    log(`Starting local Windows nightly in ${workDir} (repo=${REPO}, branch=${options.branch}, host=${HOST_LABEL})`);

    const status = runCapture('git', ['status', '--porcelain'], { cwd: workDir, env: baseEnv });
    if (status.code !== 0) {
      throw new Error(`git status --porcelain failed with exit code ${status.code}`);
    }
    if (status.stdout.trim()) {
      throw new Error('Refusing to reset a dirty checkout; run this script only in a dedicated clean nightly checkout.');
    }

    removeOldEntries(logsRoot, log);
    removeOldEntries(path.join(localDir, 'ticket-artifacts', 'nightly'), log);

    mkdirSync(runEvidenceDir, { recursive: true });
    const verificationStages = createLocalNightlyStages({ stamp, runEvidenceDir });
    const stages = [];

    const invokeLogged = async (command, args, env = baseEnv) => {
      log(`RUN: ${command} ${args.join(' ')}`.trim());
      return runLogged(command, args, { cwd: workDir, env, onLine: writeRawLine });
    };

    const invokeNpm = async (args, env = baseEnv) => {
      const resolved = resolveNpmCommand(args, { env });
      return invokeLogged(resolved.command, resolved.args, env);
    };

    const invokeStage = async (name, action) => {
      log(`=== Stage: ${name} ===`);
      const started = Date.now();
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
      const durationSeconds = Math.round(((Date.now() - started) / 1000) * 10) / 10;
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
      for (const stage of verificationStages) addSkipped(stage.name);
    };
    const syncFailure = (note) => stages.push({
      name: LOCAL_PREP_STAGE_NAMES.sync,
      conclusion: 'failure',
      durationSeconds: 0,
      log: note,
    });

    const headCapture = runCapture('git', ['rev-parse', 'HEAD'], { cwd: workDir, env: baseEnv });
    let sha = headCapture.code === 0 && headCapture.stdout.trim() ? headCapture.stdout.trim() : '0000000';
    let syncPassed = false;

    const fetchCode = await invokeLogged('git', ['fetch', 'origin', options.branch]);
    if (fetchCode !== 0) {
      syncFailure(`git fetch exited with ${fetchCode}`);
    } else {
      const resolved = runCapture('git', ['rev-parse', `origin/${options.branch}`], { cwd: workDir, env: baseEnv });
      if (resolved.code !== 0 || !resolved.stdout.trim()) {
        syncFailure(`unable to resolve origin/${options.branch}`);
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

        syncPassed = await invokeStage(LOCAL_PREP_STAGE_NAMES.sync, async () => {
          const resetCode = await invokeLogged('git', ['reset', '--hard', `origin/${options.branch}`]);
          if (resetCode !== 0) return resetCode;
          return invokeLogged('git', ['clean', '-fd', '-e', '.local']);
        });
      }
    }

    if (!syncPassed) {
      addSkipped(LOCAL_PREP_STAGE_NAMES.setup);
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

      const setupPassed = await invokeStage(LOCAL_PREP_STAGE_NAMES.setup, async () => {
        const nodeCheck = checkNodeMajorVersion(workDir, process.version);
        log(nodeCheck.message);
        if (!nodeCheck.ok) return false;
        const ciCode = await invokeNpm(['ci', '--prefer-offline'], runEnv);
        if (ciCode !== 0) return ciCode;
        const rtCode = await invokeNpm(['run', 'prepare:runtime', '--', 'win'], runEnv);
        if (rtCode !== 0) return rtCode;
        const electronCode = await invokeLogged(process.execPath, ['node_modules/electron/install.js'], runEnv);
        if (electronCode !== 0) return electronCode;
        return invokeLogged(process.execPath, ['node_modules/playwright/cli.js', 'install', 'chromium'], runEnv);
      });

      if (!setupPassed) {
        addAllVerificationSkipped();
      } else {
        let buildReady = false;
        for (const stage of verificationStages) {
          if (stage.requiresBuild && !buildReady) {
            addSkipped(stage.name);
            continue;
          }

          const passed = await invokeStage(stage.name, async () => {
            if (stage.cleanReleaseDir) {
              const releaseDir = path.join(workDir, 'release');
              if (existsSync(releaseDir)) rmSync(releaseDir, RM_RETRY);
            }
            let exitCode = 0;
            for (const step of stage.steps) {
              const stepEnv = step.env ? { ...runEnv, ...step.env } : runEnv;
              exitCode = step.kind === 'npm'
                ? await invokeNpm(step.args, stepEnv)
                : await invokeLogged(process.execPath, step.args, stepEnv);
              if (exitCode !== 0) break;
            }
            if (stage.evidenceCopy) {
              copyFlowEvidence(localDir, stage.evidenceCopy.labelPrefix, stage.evidenceCopy.destination, log);
            }
            return exitCode;
          });

          if (stage.id === 'verify' && passed) buildReady = true;
        }
      }
    }

    const allPassed = stages.length > 0 && stages.every((stage) => stage.conclusion === 'success');
    const summary = {
      repo: REPO,
      branch: options.branch,
      sha,
      hostLabel: HOST_LABEL,
      finishedAt: new Date().toISOString(),
      jobs: stages,
    };
    mkdirSync(path.dirname(jobsFile), { recursive: true });
    writeFileSync(jobsFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

    let reportSucceeded = true;
    if (options.skipReport) {
      log('SkipReport is set; skipped nightly-report.mjs and did not advance nightly-state.json.');
    } else {
      const reportEnv = {
        ...baseEnv,
        JOBS_FILE: jobsFile,
        RESULTS_DIR: runEvidenceDir,
        GITHUB_REPOSITORY: REPO,
        REF_NAME: options.branch,
        SHA: sha,
        HOST_LABEL: HOST_LABEL,
        LOG_PATH: relativeLogPath,
        EVIDENCE_DIR: relativeEvidenceDir,
      };
      const reportCode = await invokeLogged(process.execPath, ['scripts/ci/nightly-report.mjs'], reportEnv);
      reportSucceeded = reportCode === 0;
      if (reportSucceeded) {
        writeFileSync(stateFile, `${JSON.stringify({ lastRunSha: sha, lastRunAt: new Date().toISOString(), passed: allPassed }, null, 2)}\n`, 'utf8');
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
  }, { label: 'nightly run' });
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runLocalNightly(parseNightlyArgs(process.argv.slice(2)))
    .then((result) => { process.exitCode = result.exitCode; })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
