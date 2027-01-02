#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS_MARKDOWN = /^docs\/.+\.md$/u;
const TEST_CODE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const PLAIN_TEXT_EXTENSION = /\.(?:md|txt)$/iu;

const CROSS_PLATFORM_PREFIXES = [
  'src/desktop/',
  'scripts/package/',
  'scripts/runtime/',
  'scripts/lib/',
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

const DEFAULT_MAX_LISTED = 15;

function normalizeRepoPath(file) {
  return String(file).replaceAll('\\', '/');
}

function anyDocReferencedByTests(docPaths, testsDir) {
  if (!existsSync(testsDir)) return false;
  for (const entry of readdirSync(testsDir, { recursive: true })) {
    const relative = String(entry);
    if (!TEST_CODE_EXTENSION.test(relative)) continue;
    let content;
    try {
      content = readFileSync(path.join(testsDir, relative), 'utf8');
    } catch {
      continue;
    }
    if (docPaths.some((docPath) => content.includes(docPath))) return true;
  }
  return false;
}

function isCrossPlatformPath(file) {
  if (PLAIN_TEXT_EXTENSION.test(file)) return false;
  if (CROSS_PLATFORM_ROOT_FILES.has(file)) return true;
  if (CROSS_PLATFORM_PREFIXES.some((prefix) => file.startsWith(prefix))) return true;
  return CROSS_PLATFORM_PATTERNS.some((pattern) => pattern.test(file));
}

/**
 * Whether changed repository paths need the CI verify gate. Only changes restricted to
 * Markdown files under `docs/` that are not referenced by any test source under `tests/` skip the gate.
 * @param {readonly string[]} files
 * @param {{ cwd?: string, testsDir?: string }} [options]
 * @returns {boolean}
 */
export function isCodeChange(files, { cwd = process.cwd(), testsDir } = {}) {
  if (files.length === 0) return false;
  const normalized = files.map(normalizeRepoPath);
  if (normalized.some((file) => !DOCS_MARKDOWN.test(file))) return true;
  return anyDocReferencedByTests(normalized, testsDir ?? path.join(cwd, 'tests'));
}

/**
 * Returns the deduplicated subset of `files` that touch cross-platform high-risk areas:
 * desktop shell, packaging/runtime/lib scripts, verify tooling (excluding `.md`/`.txt`),
 * and root packaging/runtime configuration files.
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function crossPlatformFiles(files) {
  const seen = new Set();
  const matched = [];
  for (const raw of files) {
    const file = normalizeRepoPath(raw);
    if (!seen.has(file) && isCrossPlatformPath(file)) {
      seen.add(file);
      matched.push(file);
    }
  }
  return matched;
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
  lines.push('[cross-platform] Verify on a real Windows machine through the official entry points before delivery/merge unless confirmed Mac-only with no Windows impact (state the reason in the report; check VPN/intranet access with the user if needed). See AGENTS.md and docs/project-validation.md.');
  return lines.join('\n');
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
 * untracked workspace files.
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
  console.log(`code=${isCodeChange(changedFiles(base, head))}`);
}
