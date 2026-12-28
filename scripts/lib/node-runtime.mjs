import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Checks whether `actualVersion` matches the Node major version pinned in `<workDir>/.nvmrc`.
 * @param {string} workDir
 * @param {string} [actualVersion]
 * @returns {{
 *   ok: boolean,
 *   status: 'missing_nvmrc' | 'major_mismatch' | 'minor_mismatch' | 'exact',
 *   pinned: string | null,
 *   actual: string,
 *   message: string,
 * }}
 */
export function checkNodeMajorVersion(workDir, actualVersion = process.version) {
  const actual = actualVersion.replace(/^v/u, '');
  const nvmrcPath = path.join(workDir, '.nvmrc');
  if (!existsSync(nvmrcPath)) {
    return {
      ok: false,
      status: 'missing_nvmrc',
      pinned: null,
      actual,
      message: `ERROR: .nvmrc not found at ${nvmrcPath}`,
    };
  }
  const pinned = readFileSync(nvmrcPath, 'utf8').trim();
  const expectedMajor = pinned.split('.')[0];
  const actualMajor = actual.split('.')[0];
  if (!expectedMajor || actualMajor !== expectedMajor) {
    return {
      ok: false,
      status: 'major_mismatch',
      pinned,
      actual,
      message: `ERROR: Node major version mismatch. Expected ${expectedMajor}.x (.nvmrc pins ${pinned}), got ${actualVersion}.`,
    };
  }
  if (actual !== pinned) {
    return {
      ok: true,
      status: 'minor_mismatch',
      pinned,
      actual,
      message: `Note: Node ${actualVersion} matches major ${expectedMajor} (.nvmrc pins ${pinned}).`,
    };
  }
  return {
    ok: true,
    status: 'exact',
    pinned,
    actual,
    message: `Node version OK: ${actualVersion}`,
  };
}

/**
 * Returns the absolute `npm_execpath` from `env` when invoked through an npm script, or `null`.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function npmExecPath(env = process.env) {
  const value = env.npm_execpath;
  return value && path.isAbsolute(value) ? value : null;
}

/**
 * Resolves how to invoke npm without shell quoting hazards on Windows.
 * @param {string[]} args
 * @param {{
 *   platform?: NodeJS.Platform,
 *   execPath?: string,
 *   env?: Record<string, string | undefined>,
 *   fileExists?: (candidate: string) => boolean,
 * }} [options]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveNpmCommand(args, {
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  fileExists = existsSync,
} = {}) {
  // External: npm sets npm_execpath to its own CLI script in the environment of scripts it runs
  // (https://github.com/npm/cli/blob/v10.9.8/workspaces/config/lib/set-envs.js), and Node refuses
  // to spawn `.cmd` directly on Windows without a shell (https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2).
  const envNpm = npmExecPath(env);
  if (envNpm && fileExists(envNpm)) {
    return { command: execPath, args: [envNpm, ...args] };
  }
  const bundled = platform === 'win32'
    ? path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : path.resolve(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fileExists(bundled)) {
    return { command: execPath, args: [bundled, ...args] };
  }
  if (platform === 'win32') {
    return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', ...args] };
  }
  return { command: 'npm', args };
}
