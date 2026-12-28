// Launching, attaching to and stopping one verification instance (Web mode): server.mts on a slot
// of VERIFY_POOL (slots.mjs), with its own profile, Vault and Web build under .local/verify-runs/<issue>-<time>-<pid>/.
// stop ends the PID run.json records, and only while its command line carries the run marker, so the
// user's own App, terminals and other agents' runs are never touched. Web mode runs on macOS and
// Windows; slots and stop also serve Desktop runs.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkoutRoot, claimEvidence, cleanEnv, dropUnusedEvidence, commitOf, hasMarker, runMarker, runsRoot, stamp } from './paths.mjs';
import { VERIFY_POOL } from './slots.mjs';
import { alive, commandOf, groupAlive, endWindowsTree, renameRetry, WINDOWS } from './platform.mjs';
import { readState } from './state.mjs';
import { defaultCatalog, syntheticAddresses } from './synthetic.mjs';
import { waitFor } from './wait.mjs';

/** Writes JSON through a temporary file and a rename, so readers never see a partial file. */
export async function writeJsonAtomic(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  // Run metadata can contain profile-local paths. The renamed destination keeps this mode on POSIX;
  // Windows continues to rely on the containing user's ACL.
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  try {
    await renameRetry(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** A run's run.json; null when missing, { unreadable: true } when it cannot be parsed. */
export function readRecord(runDir) {
  const file = path.join(runDir, 'run.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { unreadable: true, runDir };
  }
}

// ---- runs --------------------------------------------------------------------------------------

/**
 * Creates a new run directory and claims a slot for it; the PID in its name keeps launches from
 * different processes apart, and a counter (`-2`, `-3`…) the launches one process makes in the same
 * second, such as flows run side by side. When no slot is free the directory is removed again.
 */
export async function createRun(issue, { label, suffix = '' } = {}) {
  const root = runsRoot();
  await mkdir(root, { recursive: true });
  const base = path.join(root, `${issue}${label ? `-${label}` : ''}-${stamp()}-${process.pid}`);
  let runDir;
  for (let number = 1; !runDir; number += 1) {
    const candidate = `${base}${number === 1 ? '' : `-${number}`}${suffix}`;
    try {
      await mkdir(candidate);
      runDir = candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  try {
    return { runDir, ports: await VERIFY_POOL.claim(runDir) };
  } catch (error) {
    await rm(runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    throw error;
  }
}

/** The run directories under `root` that process `pid` created (createRun names them after it). */
export function runsLaunchedBy(pid, root = runsRoot()) {
  if (!existsSync(root)) return [];
  const launched = new RegExp(`T\\d{2}-\\d{2}-\\d{2}-${pid}(?:-\\d+)?(?:-electron)?$`, 'u');
  return readdirSync(root).filter((name) => launched.test(name)).map((name) => path.join(root, name));
}

/** Resolves the checkout's Node entry points for Vite and the tsx ESM loader so launches avoid `.bin` shims and wrapper child processes. */
export function webToolPaths(checkout) {
  const root = path.resolve(checkout);
  return {
    vite: path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
    tsxLoader: path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  };
}

/** Run-local sentinel file that requests a graceful shutdown from server.mts on Windows. */
export const shutdownRequestPath = (runDir) => path.join(runDir, 'shutdown-request');

/**
 * Ends a launch that failed: the run's log goes to the evidence folder for diagnosis, the slot is
 * released and the scratch folder removed; an evidence folder left empty is removed too.
 */
export function abandonRun({ runDir, ports, evidence }) {
  const log = path.join(runDir, 'server.log');
  if (existsSync(log)) {
    mkdirSync(evidence, { recursive: true });
    copyFileSync(log, path.join(evidence, `${path.basename(runDir)}-server.log`));
  }
  VERIFY_POOL.release(ports.slot, runDir);
  try {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (cleanupError) {
    void cleanupError;
  }
  dropUnusedEvidence({ evidence });
}

/**
 * Starts a Web instance and waits until the UI answers and search is ready. Options: issue
 * (required), label (names the run's new evidence folder, see claimEvidence), evidence (an explicit
 * evidence folder, missing or empty), checkout, data ('synthetic' | 'real'), vault ('selected' |
 * 'fixed' | 'none'), catalog (synthetic catalog; defaultCatalog() otherwise). The Web UI and the browser extension are built
 * from the checkout into the run every time, and the checkout's own server.mts serves them.
 */
export async function launchWeb({ issue, label, evidence, checkout = checkoutRoot(), data = 'synthetic', vault = 'selected', catalog } = {}) {
  if (!issue) throw new Error('launchWeb needs an issue (number or label) for the evidence folder');
  checkout = path.resolve(checkout);
  const claimed = claimEvidence(issue, label, { evidence });
  let run;
  try {
    run = await createRun(issue, { label: claimed.label ?? undefined });
  } catch (error) {
    dropUnusedEvidence(claimed);
    throw error;
  }
  const { runDir, ports } = run;
  await mkdir(path.join(runDir, 'profile'), { recursive: true });
  let pid = null;
  try {
    const initial = data === 'synthetic' ? (catalog ?? defaultCatalog()) : { youtube: { channels: [] }, feeds: {} };
    await writeFile(path.join(runDir, 'catalog.json'), JSON.stringify(initial, null, 2));
    const { vite } = webToolPaths(checkout);
    execFileSync(process.execPath, [vite, 'build', '--outDir', path.join(runDir, 'web'), '--emptyOutDir', '--logLevel', 'warn'],
      { cwd: checkout, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    execFileSync(process.execPath, [vite, 'build', '--config', 'vite.extension.config.ts',
      '--outDir', path.join(runDir, 'extension'), '--emptyOutDir', '--logLevel', 'warn'],
      { cwd: checkout, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    const record = {
      kind: 'web', issue: String(issue), ...(claimed.label ? { label: claimed.label } : {}), runDir, evidence: claimed.evidence,
      checkout, ...commitOf(checkout), data, vault, ports, pid: null, url: `http://127.0.0.1:${ports.ui}`,
      feedsOrigin: `http://127.0.0.1:${ports.feeds}`, server: path.join(checkout, '.claude', 'skills', 'verify', 'scripts', 'server.mts'),
      startedAt: new Date().toISOString(),
    };
    if (data === 'synthetic') record.synthetic = syntheticAddresses(initial, record.feedsOrigin);
    pid = await spawnServer(record);
    record.pid = pid;
    await writeJsonAtomic(path.join(runDir, 'run.json'), record);
    await serverReady(record);
    return instance(record);
  } catch (error) {
    if (pid) {
      if (WINDOWS) {
        endWindowsTree(pid);
        await waitFor(() => !alive(pid), 'abandoned run exit', { timeout: 5_000 }).catch(() => undefined);
      } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    abandonRun({ runDir, ports, evidence: claimed.evidence });
    throw error;
  }
}

/**
 * Starts the run's server.mts detached (leading its own process group on POSIX), its output
 * appended to the run's server.log, and records the new PID in the slot lock. Returns the PID.
 */
async function spawnServer(record) {
  const { checkout, runDir, ports } = record;
  rmSync(shutdownRequestPath(runDir), { force: true });
  const log = openSync(path.join(runDir, 'server.log'), 'a');
  const { tsxLoader } = webToolPaths(checkout);
  // server.mts does not read the marker; stop checks it before signalling the recorded PID.
  const server = spawn(process.execPath, ['--import', pathToFileURL(tsxLoader).href, record.server, runMarker(runDir)], {
    cwd: checkout, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    env: {
      ...cleanEnv(), XR_VERIFY_CHECKOUT: checkout, XR_VERIFY_RUN: runDir, XR_VERIFY_DATA: record.data, XR_VERIFY_VAULT_MODE: record.vault,
      XR_VERIFY_UI_PORT: String(ports.ui),
      XR_VERIFY_AGENT_PORT: String(ports.agent), XR_VERIFY_FEEDS_PORT: String(ports.feeds),
    },
  });
  server.unref();
  closeSync(log);
  await VERIFY_POOL.hold(ports.slot, runDir, server.pid);
  return server.pid;
}

/** Waits until the UI answers and search is ready (health only while no Vault is open). */
function serverReady(record) {
  return waitFor(async () => {
    if (!alive(record.pid)) throw new Error(`server exited:\n${tail(path.join(record.runDir, 'server.log'))}`);
    const health = await fetch(`${record.url}/api/health`).then((response) => response.ok, () => false);
    if (!health) return false;
    const vault = await fetch(`${record.url}/api/vault/status`).then((response) => response.json(), () => null);
    if (record.vault === 'none' && !vault?.vaultPath) return true;
    const search = await fetch(`${record.url}/api/search/status`).then((response) => response.json(), () => null);
    return search?.status?.state === 'ready';
  }, 'UI and search ready', { timeout: 120_000, fatal: (error) => error.message.startsWith('server exited') });
}

const tail = (file, lines = 30) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n') : '';

/** Reads a running instance back from its run directory. */
export function attach(runDir) {
  const record = readRecord(path.resolve(runDir));
  if (!record) throw new Error(`No run.json in ${runDir}`);
  if (record.unreadable) throw new Error(`${runDir}/run.json cannot be read`);
  if (record.kind === 'electron') throw new Error(`${runDir} is an Electron run; it is driven only by the flow that launched it`);
  return instance(record);
}

function instance(record) {
  const catalogFile = path.join(record.runDir, 'catalog.json');
  const self = {
    ...record,
    /**
     * JSON from the same HTTP API the Web UI calls; throws with the body on an error status. A
     * request carries content-type: application/json only when it has a body, as the UI's do.
     */
    async api(pathname, init = {}) {
      const response = await fetch(`${record.url}${pathname}`, {
        ...init, headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${pathname} → ${response.status} ${JSON.stringify(body)}`);
      return body;
    },
    async catalog() { return JSON.parse(await readFile(catalogFile, 'utf8')); },
    /** Edits the synthetic catalog; the server reads it again on its next request. */
    async updateCatalog(edit) {
      const current = JSON.parse(await readFile(catalogFile, 'utf8'));
      await writeJsonAtomic(catalogFile, edit(current) ?? current);
    },
    /** What the synthetic server holds now, by key (see server.mts): for example { 'capture:<video ID>': 1 }. */
    async held() {
      return JSON.parse(await readFile(path.join(record.runDir, 'held.json'), 'utf8').catch(() => '{}'));
    },
    /**
     * Stops the server and starts it again on the same run: same profile, Vault, catalog, ports and
     * slot. By default the runtime shuts down through SIGTERM, as a user quitting the app does;
     * `crash: true` SIGKILLs the run's processes, so the runtime sees an unclean stop on its next
     * start. Resolves once the restarted server is ready. A `page` given here waits on about:blank
     * meanwhile and loads its route again afterwards. server.log keeps growing: a line
     * `--- verify restart (graceful|crash) <time> ---` separates the runs of the server. A slot whose
     * lock names another run (taken after this run's server died) is refused.
     */
    async restart({ crash = false, page } = {}) {
      if (VERIFY_POOL.holder(record.ports.slot)?.owner !== record.runDir) {
        throw new Error(`Slot ${record.ports.slot} is no longer held by ${record.runDir}; launch a new run instead of restarting it`);
      }
      const route = page ? new URL(page.url()).pathname : null;
      if (page) await page.goto('about:blank');
      // Between the old server's exit and the new server's start the lock names this flow, so the
      // slot never looks stale to another launch.
      await VERIFY_POOL.hold(record.ports.slot, record.runDir, process.pid);
      await terminateRun(record, { kill: crash });
      appendFileSync(path.join(record.runDir, 'server.log'), `\n--- verify restart (${crash ? 'crash' : 'graceful'}) ${new Date().toISOString()} ---\n`);
      record.pid = await spawnServer(record);
      self.pid = record.pid;
      await writeJsonAtomic(path.join(record.runDir, 'run.json'), record);
      await serverReady(record);
      if (page) await page.goto(`${record.url}${route}`);
    },
    /** The run's data state from the API, the Vault, the profile and the index (see readState). */
    state: () => readState(record.runDir),
    stop: (options) => stopRun(record.runDir, options),
  };
  return self;
}

/** The process that runs the program under test: the Web server, or the app of an Electron run. */
const programPid = (record) => (record.kind === 'electron' ? record.appPid : record.pid);

/**
 * The live processes of a run: its program (the Web server or the app, while its command line
 * carries the run marker) with role 'server'.
 */
export function runProcesses(record) {
  const pid = programPid(record);
  return alive(pid) && hasMarker(commandOf(pid), record.runDir) ? [{ pid, role: 'server' }] : [];
}

/**
 * Ends a Windows run: a Web run without `kill` writes the run-local shutdown request file so
 * server.mts runs its own shutdown and exits cleanly; after `gracefulTimeoutMs` (or immediately
 * when `kill` is true or for Desktop runs) it ends the process tree via `taskkill /T /F`.
 */
export async function terminateWindowsRun(record, {
  kill = false,
  gracefulTimeoutMs = 15_000,
  killTimeoutMs = 10_000,
  isAlive = alive,
  endTree = endWindowsTree,
  wait = waitFor,
  requestShutdown = (runDir) => writeFileSync(shutdownRequestPath(runDir), `${Date.now()}\n`),
} = {}) {
  const pid = programPid(record);
  if (!pid || !isAlive(pid)) return;
  if (!kill && record.kind === 'web') {
    requestShutdown(record.runDir);
    if (await wait(() => !isAlive(pid), 'run exit', { timeout: gracefulTimeoutMs }).then(() => true, () => false)) return;
  }
  endTree(pid);
  await wait(() => !isAlive(pid), 'run kill', { timeout: killTimeoutMs });
}

/**
 * Ends the run's program through its own shutdown, falling back to a forced kill: on POSIX via
 * SIGTERM to its process group (with SIGKILL after 30 seconds), and on Windows via the run-local
 * shutdown request file for Web runs (with `taskkill /T /F` after 15 seconds). `kill: true` skips
 * graceful shutdown and kills at once, simulating an unclean stop. A live leader is signalled only
 * while its command line carries the run marker.
 */
export async function terminateRun(record, { kill = false } = {}) {
  const pid = programPid(record);
  if (!pid) return;
  if (alive(pid) && !hasMarker(commandOf(pid), record.runDir)) {
    throw new Error(`PID ${pid} in ${record.runDir}/run.json is no longer this run's program; end the run's processes by hand`);
  }
  if (WINDOWS) {
    await terminateWindowsRun(record, { kill });
    return;
  }
  if (!groupAlive(pid)) return;
  const signal = (name) => { try { process.kill(-pid, name); } catch { /* group gone */ } };
  if (!kill) {
    signal('SIGTERM');
    if (await waitFor(() => !groupAlive(pid), 'run exit', { timeout: 30_000 }).then(() => true, () => false)) return;
  }
  signal('SIGKILL');
  await waitFor(() => !groupAlive(pid), 'run kill', { timeout: 10_000 });
}

/**
 * Stops the run's processes (terminateRun), copies server.log into the evidence folder, releases
 * the slot and removes the scratch folder unless `keep`. Evidence stays. An Electron run whose flow
 * is still running is refused: the flow closes it. An Electron left behind by a crashed flow is
 * stopped like a server.
 */
export async function stopRun(runDir, { keep = false } = {}) {
  runDir = path.resolve(runDir);
  const record = readRecord(runDir);
  if (!record) throw new Error(`No run.json in ${runDir}`);
  if (record.unreadable) throw new Error(`${runDir}/run.json cannot be read; inspect the folder and its processes by hand`);
  if (record.kind === 'electron' && record.pid !== process.pid && alive(record.pid)) {
    throw new Error(`Electron run ${runDir} is held by flow PID ${record.pid}; close it from that flow`);
  }
  await terminateRun(record);
  await mkdir(record.evidence, { recursive: true });
  if (existsSync(path.join(runDir, 'server.log'))) {
    await copyFile(path.join(runDir, 'server.log'), path.join(record.evidence, `${path.basename(runDir)}-server.log`));
  }
  VERIFY_POOL.release(record.ports.slot, runDir);
  if (!keep) await rm(runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  return { runDir, removed: !keep, evidence: record.evidence };
}
