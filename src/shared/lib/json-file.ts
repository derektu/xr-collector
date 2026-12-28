import { constants, copyFile, link, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from './errors.js';
import { waitUntil } from './time.js';

// External: On Windows, libuv's fs__rename calls MoveFileExW with MOVEFILE_REPLACE_EXISTING rather than
// a POSIX-semantics rename (FileRenameInfoEx with FILE_RENAME_FLAG_POSIX_SEMANTICS;
// https://github.com/libuv/libuv/blob/v1.51.0/src/win/fs.c), and uv_translate_sys_error maps
// ERROR_ACCESS_DENIED to EPERM and ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION to EBUSY
// (https://github.com/libuv/libuv/blob/v1.51.0/src/win/error.c). MoveFileExW fails with EPERM whenever
// another process holds the target open even with FILE_SHARE_DELETE (whereas renaming the target aside
// succeeds when delete sharing is present, and libuv's unlink uses POSIX delete semantics), and also
// fails with EPERM when the target is an existing directory.
const REPLACE_RETRY = { interval: 50, timeout: 3_000 };
const RETRYABLE_REPLACE_CODES = new Set(['EPERM', 'EBUSY']);

/** The parsed JSON of a file, or undefined when the file does not exist. */
export async function readJsonFile(filePath: string): Promise<unknown> {
  let contents: string;
  try {
    contents = await readFile(filePath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(contents);
}

/**
 * Replaces the file with UTF-8 text, creating missing folders; readers never see half a file, though on
 * Windows a concurrent reader may briefly see the path missing while an open target with delete sharing
 * is moved aside. `mode` is the new file's permission bits.
 */
export async function writeTextFile(filePath: string, text: string, options: { mode?: number } = {}): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporaryPath, text, { encoding: 'utf8', flag: 'wx', ...options });
  try {
    await replaceFile(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

/**
 * Replaces the file with pretty-printed JSON, creating missing folders; readers never see half a file,
 * though on Windows a concurrent reader may briefly see the path missing while an open target with
 * delete sharing is moved aside. `mode` is the new file's permission bits.
 */
export async function writeJsonFile(filePath: string, value: unknown, options: { mode?: number } = {}): Promise<void> {
  await writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * Renames a finished temporary file over its target, retrying on transient Windows lock errors (`EPERM`
 * and `EBUSY`) for a bounded time and then throwing the last error. When replacing an open regular file
 * fails with `EPERM` while delete sharing is allowed, moves the old target aside and unlinks it so
 * readers keep their open handle without blocking the write (leaving the moved-aside `*.replacing.tmp`
 * file behind if the platform refuses deletion, such as a mapped view on Windows). Fails at once when
 * the target is an existing directory.
 */
export async function replaceFile(temporaryPath: string, filePath: string): Promise<void> {
  let checkedTarget = false;
  let targetKind: 'directory' | 'file' | 'other' = 'other';
  let moveAsideBlockedBySource = false;
  await waitUntil(async () => {
    try {
      await rename(temporaryPath, filePath);
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (!isRetryableReplaceCode(code)) throw error;
      if (!checkedTarget) {
        checkedTarget = true;
        targetKind = await inspectTarget(filePath);
      }
      if (code === 'EPERM' && targetKind === 'file' && !moveAsideBlockedBySource) {
        const outcome = await replaceByMovingAside(temporaryPath, filePath);
        if (outcome === 'replaced') return true;
        if (outcome === 'source-failed') moveAsideBlockedBySource = true;
      }
      throw error;
    }
  }, {
    ...REPLACE_RETRY,
    label: `${filePath} to be replaceable`,
    retryOn: (error) => targetKind !== 'directory' && isRetryableReplaceCode(errorCode(error)),
  });
}

function isRetryableReplaceCode(code: string | undefined): boolean {
  return code !== undefined && RETRYABLE_REPLACE_CODES.has(code);
}

async function inspectTarget(filePath: string): Promise<'directory' | 'file' | 'other'> {
  try {
    const stats = await lstat(filePath);
    if (stats.isDirectory()) return 'directory';
    if (stats.isFile()) return 'file';
    return 'other';
  } catch {
    return 'other';
  }
}

async function replaceByMovingAside(temporaryPath: string, filePath: string): Promise<'replaced' | 'target-locked' | 'source-failed'> {
  const asidePath = `${filePath}.${process.pid}.${crypto.randomUUID()}.replacing.tmp`;
  try {
    await rename(filePath, asidePath);
  } catch {
    return 'target-locked';
  }
  try {
    await rename(temporaryPath, filePath);
  } catch {
    await waitUntil(async () => {
      await rename(asidePath, filePath);
      return true;
    }, {
      ...REPLACE_RETRY,
      label: `${filePath} to be restored`,
      retryOn: (error) => isRetryableReplaceCode(errorCode(error)),
    }).catch(() => undefined);
    return 'source-failed';
  }
  await rm(asidePath, { force: true }).catch(() => undefined);
  return 'replaced';
}

/**
 * Places a finished temporary file at `filePath` without overwriting an existing file, throwing `EEXIST`
 * when `filePath` already exists. Leaves `temporaryPath` behind so callers clean it up in a `finally` block.
 */
export async function placeNewFile(temporaryPath: string, filePath: string): Promise<void> {
  try {
    await link(temporaryPath, filePath);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw error;
    await copyFile(temporaryPath, filePath, constants.COPYFILE_EXCL);
  }
}
