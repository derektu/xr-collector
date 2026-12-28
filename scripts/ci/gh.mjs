import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Reads a required environment variable and throws if it is missing or empty.
 * @param {string} name
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function requireEnv(name, env = process.env) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Runs the GitHub CLI and returns its standard output.
 * @param {string[]} args
 * @returns {string}
 */
export function gh(args) {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      env: process.env,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : '';
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${stderr || message}`);
  }
}
