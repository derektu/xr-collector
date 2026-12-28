import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat as lstatFile, mkdir, rename as renameFile, rm as rmFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { waitFor } from './wait.mjs';

// External: On Windows, libuv's fs__rename calls MoveFileExW with MOVEFILE_REPLACE_EXISTING rather than
// a POSIX-semantics rename (FileRenameInfoEx with FILE_RENAME_FLAG_POSIX_SEMANTICS;
// https://github.com/libuv/libuv/blob/v1.51.0/src/win/fs.c), and uv_translate_sys_error maps
// ERROR_ACCESS_DENIED to EPERM and ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION to EBUSY
// (https://github.com/libuv/libuv/blob/v1.51.0/src/win/error.c). MoveFileExW fails with EPERM whenever
// another process holds the target open even with FILE_SHARE_DELETE, and also when the target is an
// existing directory.
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY']);
const RENAME_RETRY_TIMEOUT_MS = 3_000;
const RENAME_RETRY_INTERVAL_MS = 50;

function isRetryableCode(code) {
  return typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code);
}

async function inspectTarget(targetPath) {
  try {
    const stats = await lstatFile(targetPath);
    if (stats.isDirectory()) return 'directory';
    if (stats.isFile()) return 'file';
    return 'other';
  } catch {
    return 'other';
  }
}

async function replaceByMovingAside(from, to) {
  const aside = `${to}.${process.pid}.${randomUUID()}.replacing.tmp`;
  try {
    await renameFile(to, aside);
  } catch {
    return 'target-locked';
  }
  try {
    await renameFile(from, to);
  } catch {
    await waitFor(
      async () => {
        await renameFile(aside, to);
        return true;
      },
      `restore ${path.basename(to)}`,
      { timeout: RENAME_RETRY_TIMEOUT_MS, interval: RENAME_RETRY_INTERVAL_MS, retryOn: (error) => isRetryableCode(error?.code) },
    ).catch(() => undefined);
    return 'source-failed';
  }
  await rmFile(aside, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  return 'replaced';
}

/**
 * Replaces `to` with `from`, retrying transient Windows `EPERM` and `EBUSY` errors through
 * `waitFor`. When `moveAside` is true (default) and replacing an open regular file fails with
 * `EPERM` while delete sharing is allowed, moves `to` aside, places `from` at `to`, and unlinks
 * the moved-aside copy (restoring `to` if placing `from` fails). Callers that require `to` to stay
 * continuously present (such as directory lock metadata) pass `moveAside: false`. Fails at once
 * when `to` is an existing directory.
 *
 * @param {string} from
 * @param {string} to
 * @param {{
 *   moveAside?: boolean;
 *   windows?: boolean;
 * }} [options]
 * @returns {Promise<void>}
 */
export async function renameRetry(
  from,
  to,
  {
    moveAside = true,
    windows = process.platform === 'win32',
  } = {},
) {
  if (!windows) {
    await renameFile(from, to);
    return;
  }
  let checkedTarget = false;
  let targetKind = 'other';
  let moveAsideBlockedBySource = false;
  await waitFor(
    async () => {
      try {
        await renameFile(from, to);
        return true;
      } catch (error) {
        const code = error?.code;
        if (!isRetryableCode(code)) throw error;
        if (!checkedTarget) {
          checkedTarget = true;
          targetKind = await inspectTarget(to);
        }
        if (moveAside && code === 'EPERM' && targetKind === 'file' && !moveAsideBlockedBySource) {
          const outcome = await replaceByMovingAside(from, to);
          if (outcome === 'replaced') return true;
          if (outcome === 'source-failed') moveAsideBlockedBySource = true;
        }
        throw error;
      }
    },
    `rename ${path.basename(from)} to ${path.basename(to)}`,
    {
      timeout: RENAME_RETRY_TIMEOUT_MS,
      interval: RENAME_RETRY_INTERVAL_MS,
      retryOn: (error) => targetKind !== 'directory' && isRetryableCode(error?.code),
    },
  );
}

/**
 * Writes pretty-printed JSON to a sibling temporary file, creates missing parent directories,
 * replaces `filePath` through `renameRetry`, and removes the temporary file on failure.
 *
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, value, { mode } = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    ...(mode === undefined ? {} : { mode }),
  });
  try {
    await renameRetry(temporary, filePath);
  } finally {
    await rmFile(temporary, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}

/**
 * Computes the lowercase hexadecimal SHA-256 digest of `filePath`.
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function fileSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}
