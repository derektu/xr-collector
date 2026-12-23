#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKDOWN_READ_BY_TESTS = [
  /^skills\/xr-collector-agent\/SKILL\.md$/u,
  /^\.claude\/skills\/verify\/features\/[^/]+\.md$/u,
  /^docs\/code-guidelines\.md$/u,
];

/**
 * Whether changed repository paths need the CI gate: any file that is not Markdown, or Markdown that tests read
 * (the Agent skill, the verify feature map and the code guidelines).
 * @param {readonly string[]} files
 * @returns {boolean}
 */
export function isCodeChange(files) {
  return files.some((file) => !file.endsWith('.md') || MARKDOWN_READ_BY_TESTS.some((pattern) => pattern.test(file)));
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
