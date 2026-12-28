#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKDOWN_READ_BY_TESTS = [
  /^skills\/xr-collector-agent\/SKILL\.md$/u,
  /^\.claude\/skills\/verify\/features\/[^/]+\.md$/u,
  /^docs\/code-guidelines\.md$/u,
];

const PLAIN_TEXT_EXTENSION = /\.(?:md|txt)$/iu;
const SRC_CODE_EXTENSION = /\.(?:ts|tsx|cts|mts|js|mjs|cjs)$/u;

const CROSS_PLATFORM_PREFIXES = [
  'src/desktop/',
  'scripts/',
  '.claude/skills/verify/',
];

const CROSS_PLATFORM_ROOT_FILES = new Set([
  'package.json',
  'package-lock.json',
  '.nvmrc',
]);

const CROSS_PLATFORM_PATTERNS = [
  /^electron-builder[^/]*$/u,
];

const NODE_OS_USAGE = /(?:from\s+|import\s*\(\s*)['"]node:(?:fs|fs\/promises|child_process|sqlite|worker_threads|os)['"]|\bprocess\.platform\b/u;

const DEFAULT_MAX_LISTED = 15;

function normalizeRepoPath(file) {
  return String(file).replaceAll('\\', '/');
}

function usesNodeOsApi(file, cwd) {
  if (!file.startsWith('src/') || !SRC_CODE_EXTENSION.test(file)) return false;
  try {
    return NODE_OS_USAGE.test(readFileSync(path.join(cwd, file), 'utf8'));
  } catch {
    return false;
  }
}

function isCrossPlatformPath(file, cwd) {
  if (PLAIN_TEXT_EXTENSION.test(file)) return false;
  if (CROSS_PLATFORM_ROOT_FILES.has(file)) return true;
  if (CROSS_PLATFORM_PREFIXES.some((prefix) => file.startsWith(prefix))) return true;
  if (CROSS_PLATFORM_PATTERNS.some((pattern) => pattern.test(file))) return true;
  return usesNodeOsApi(file, cwd);
}

/**
 * Whether changed repository paths need the CI gate: any file that is not Markdown, or Markdown that tests read
 * (the Agent skill, the verify feature map and the code guidelines).
 * @param {readonly string[]} files
 * @returns {boolean}
 */
export function isCodeChange(files) {
  return files.some((file) => {
    const normalized = normalizeRepoPath(file);
    return !normalized.endsWith('.md') || MARKDOWN_READ_BY_TESTS.some((pattern) => pattern.test(normalized));
  });
}

/**
 * Returns the deduplicated subset of `files` that touch cross-platform high-risk areas: desktop
 * shell, scripts, verify tooling, root packaging/runtime configs, or `src/` files importing Node OS
 * modules (`fs`, `child_process`, `sqlite`, `worker_threads`, `os`) or checking `process.platform`.
 * @param {readonly string[]} files
 * @param {{ cwd?: string }} [options]
 * @returns {string[]}
 */
export function crossPlatformFiles(files, { cwd = process.cwd() } = {}) {
  const seen = new Set();
  const matched = [];
  for (const raw of files) {
    const file = normalizeRepoPath(raw);
    if (!seen.has(file) && isCrossPlatformPath(file, cwd)) {
      seen.add(file);
      matched.push(file);
    }
  }
  return matched;
}

/**
 * Whether any path in `files` touches a cross-platform high-risk area that requires Windows verification.
 * @param {readonly string[]} files
 * @param {{ cwd?: string }} [options]
 * @returns {boolean}
 */
export function needsWindowsVerification(files, options) {
  return crossPlatformFiles(files, options).length > 0;
}

/**
 * Formats a terminal reminder listing matched cross-platform high-risk paths (up to `maxListed`).
 * @param {readonly string[]} files
 * @param {number} [maxListed]
 * @returns {string}
 */
export function formatCrossPlatformReminder(files, maxListed = DEFAULT_MAX_LISTED) {
  if (files.length === 0) return '';
  const shown = files.slice(0, maxListed);
  const remaining = files.length - shown.length;
  const lines = [
    `[cross-platform] Changed files touch cross-platform high-risk paths (${files.length} file(s)):`,
    ...shown.map((file) => `  - ${file}`),
  ];
  if (remaining > 0) lines.push(`  ... and ${remaining} more`);
  lines.push('[cross-platform] Verify on a real Windows machine through the official entry points before delivery/merge (check VPN/intranet access with the user if needed). See AGENTS.md and docs/project-validation.md.');
  return lines.join('\n');
}

function formatGitHubStepSummary(files, maxListed = DEFAULT_MAX_LISTED) {
  const shown = files.slice(0, maxListed);
  const remaining = files.length - shown.length;
  const lines = [
    '### Cross-platform verification reminder',
    '',
    `This change touches **${files.length}** cross-platform high-risk path(s). Verify on a real Windows machine through the official entry points before delivery or merge (see \`AGENTS.md\` and \`docs/project-validation.md\`):`,
    '',
    ...shown.map((file) => `- \`${file}\``),
  ];
  if (remaining > 0) lines.push(`- ... and ${remaining} more`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function runGitNullList(args, cwd) {
  try {
    const output = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return output.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Lists repository-relative paths changed relative to `origin/main` plus staged, unstaged, and
 * untracked workspace files. When `origin/main` is unavailable, omits the committed diff while
 * still returning workspace changes; returns an empty array outside a Git repository.
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function changedWorkspaceFiles(cwd = process.cwd()) {
  const combined = [
    ...runGitNullList(['diff', '--name-only', '--no-renames', '-z', 'origin/main...HEAD'], cwd),
    ...runGitNullList(['diff', '--name-only', '--no-renames', '-z'], cwd),
    ...runGitNullList(['diff', '--cached', '--name-only', '--no-renames', '-z'], cwd),
    ...runGitNullList(['ls-files', '--others', '--exclude-standard', '-z'], cwd),
  ];
  return [...new Set(combined.map(normalizeRepoPath))];
}

function changedFiles(base, head) {
  const output = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, head], { encoding: 'utf8' });
  return output.split('\0').filter(Boolean);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error('usage: code-change.mjs <base> <head>');
  const files = changedFiles(base, head);
  const matched = crossPlatformFiles(files);
  console.log(`code=${isCodeChange(files)}`);
  console.log(`cross_platform=${matched.length > 0}`);
  if (matched.length > 0 && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatGitHubStepSummary(matched), 'utf8');
  }
}
