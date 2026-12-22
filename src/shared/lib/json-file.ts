import { constants, copyFile, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from './errors.js';
import { waitUntil } from './time.js';

// External: On Windows, renaming over a target that another process holds open without delete sharing fails
// with EPERM; antivirus and indexing scans open a file just written this way for a short time.
const REPLACE_RETRY = { interval: 50, timeout: 1_270 };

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
 * Replaces the file with UTF-8 text, creating missing folders; readers see the old file or the new one,
 * never part of it. `mode` is the new file's permission bits.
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
 * Replaces the file with pretty-printed JSON, creating missing folders; readers see the old file or the new one,
 * never part of it. `mode` is the new file's permission bits.
 */
export async function writeJsonFile(filePath: string, value: unknown, options: { mode?: number } = {}): Promise<void> {
  await writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

/** Renames a finished temporary file over its target, retrying on EPERM for a bounded time and then throwing that EPERM. */
export async function replaceFile(temporaryPath: string, filePath: string): Promise<void> {
  await waitUntil(async () => {
    await rename(temporaryPath, filePath);
    return true;
  }, { ...REPLACE_RETRY, label: `${filePath} to be replaceable`, retryOn: (error) => errorCode(error) === 'EPERM' });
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
