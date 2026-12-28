import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RM_RETRY = { force: true, maxRetries: 10, retryDelay: 50 };

function defaultIsPidAlive(candidate) {
  if (!Number.isInteger(candidate) || candidate <= 0) return false;
  try {
    process.kill(candidate, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readLockPid(lockFile) {
  try {
    const raw = (await readFile(lockFile, 'utf8')).trim();
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function busyError(lockFile, holderPid, label) {
  const holder = holderPid === null ? '' : ` (PID ${holderPid})`;
  return Object.assign(
    new Error(`Another ${label}${holder} already holds ${lockFile}.`),
    { code: 'PID_LOCK_BUSY', lockFile, holderPid, label },
  );
}

/**
 * Runs `work` while holding a single-machine exclusive PID lock file at `lockFile`.
 * When `lockFile` already exists, checks whether its recorded PID is still alive: a live holder
 * rejects with an error carrying `code: 'PID_LOCK_BUSY'`, while a dead or corrupt lock file is
 * removed and retried once. Releases `lockFile` in `finally` only if it still records this run's
 * PID.
 *
 * @template T
 * @param {string} lockFile
 * @param {() => Promise<T> | T} work
 * @param {{
 *   label?: string;
 *   pid?: number;
 *   isPidAlive?: (pid: number) => boolean | Promise<boolean>;
 * }} [options]
 * @returns {Promise<T>}
 */
export async function withPidLock(
  lockFile,
  work,
  {
    label = 'operation',
    pid = process.pid,
    isPidAlive = defaultIsPidAlive,
  } = {},
) {
  await mkdir(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockFile, `${pid}\n`, { encoding: 'utf8', flag: 'wx' });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existingPid = await readLockPid(lockFile);
      if (existingPid !== null && await isPidAlive(existingPid)) {
        throw busyError(lockFile, existingPid, label);
      }
      if (attempt === 1) throw busyError(lockFile, existingPid, label);
      await rm(lockFile, RM_RETRY);
    }
  }
  try {
    return await work();
  } finally {
    try {
      const holder = (await readFile(lockFile, 'utf8')).trim();
      if (holder === String(pid)) await rm(lockFile, RM_RETRY);
    } catch {}
  }
}
