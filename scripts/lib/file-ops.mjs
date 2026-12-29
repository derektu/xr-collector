import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename as renameFile, rm as rmFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { waitFor } from './wait.mjs';

// External: On Windows, libuv's fs__rename calls MoveFileExW with MOVEFILE_REPLACE_EXISTING
// (https://github.com/libuv/libuv/blob/v1.51.0/src/win/fs.c), and uv_translate_sys_error maps
// ERROR_ACCESS_DENIED to EPERM and ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION to EBUSY
// (https://github.com/libuv/libuv/blob/v1.51.0/src/win/error.c).
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY']);
const RENAME_RETRY_TIMEOUT_MS = 3_000;
const RENAME_RETRY_INTERVAL_MS = 50;

/**
 * Replaces `to` with `from`, retrying transient Windows `EPERM` and `EBUSY` errors through
 * `waitFor` for up to 3 seconds.
 *
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function renameRetry(from, to) {
  if (process.platform !== 'win32') {
    await renameFile(from, to);
    return;
  }
  await waitFor(
    async () => {
      await renameFile(from, to);
      return true;
    },
    `rename ${path.basename(from)} to ${path.basename(to)}`,
    {
      timeout: RENAME_RETRY_TIMEOUT_MS,
      interval: RENAME_RETRY_INTERVAL_MS,
      retryOn: (error) => typeof error?.code === 'string' && RETRYABLE_RENAME_CODES.has(error.code),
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
