#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gh, requireEnv } from './gh.mjs';

export const AUDIT_LABEL = 'code-audit';
export const AUDIT_TAG_PREFIX = 'audit/code/';

const AUDIT_TAG_RE = /^audit\/code\/(\d{4}-\d{2}-\d{2})$/u;
const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const MS_PER_DAY = 86_400_000;
const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Validates that a string is a real Gregorian calendar date in `YYYY-MM-DD` format.
 * @param {string} value
 * @returns {boolean}
 */
export function isValidIsoDate(value) {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Parses an `audit/code/<YYYY-MM-DD>` tag name, or returns null when invalid.
 * @param {string} tagName
 * @returns {{ tag: string, date: string } | null}
 */
export function parseAuditTag(tagName) {
  const match = AUDIT_TAG_RE.exec(tagName);
  const date = match?.[1];
  if (!date || !isValidIsoDate(date)) return null;
  return { tag: tagName, date };
}

/**
 * Picks the most recent valid `audit/code/<YYYY-MM-DD>` tag entry by calendar date.
 * @param {Array<{ tag: string, commit: string }>} entries
 * @returns {{ commit: string, date: string, source: 'tag', tag: string } | null}
 */
export function findLatestTagBaseline(entries) {
  const valid = [];
  for (const entry of entries) {
    const parsed = parseAuditTag(entry.tag);
    if (!parsed || !FULL_SHA_RE.test(entry.commit)) continue;
    valid.push({ commit: entry.commit, date: parsed.date, source: /** @type {const} */ ('tag'), tag: parsed.tag });
  }
  valid.sort((left, right) => right.date.localeCompare(left.date));
  return valid[0] ?? null;
}

/**
 * Decides whether an automatic code audit reminder is due.
 * @param {{
 *   srcCommits: number,
 *   daysSinceLastAudit: number,
 *   minSrcCommits: number,
 *   maxDaysBetweenAudits: number,
 * }} input
 * @returns {{ due: boolean, reason: 'no_src_changes' | 'commit_threshold' | 'age_threshold' | 'below_threshold' }}
 */
export function evaluateAuditDue({ srcCommits, daysSinceLastAudit, minSrcCommits, maxDaysBetweenAudits }) {
  if (srcCommits <= 0) return { due: false, reason: 'no_src_changes' };
  if (srcCommits >= minSrcCommits) return { due: true, reason: 'commit_threshold' };
  if (daysSinceLastAudit >= maxDaysBetweenAudits) return { due: true, reason: 'age_threshold' };
  return { due: false, reason: 'below_threshold' };
}

/**
 * Formats the issue body for a code audit reminder issue.
 * @param {{
 *   baseline: { commit: string, date: string, source: 'tag' | 'env' | 'workflow', tag: string | null },
 *   srcCommits: number,
 *   daysSinceLastAudit: number,
 *   recentSubjects: string[],
 *   verdict: { due: boolean, reason: 'no_src_changes' | 'commit_threshold' | 'age_threshold' | 'below_threshold' },
 *   forced: boolean,
 * }} input
 * @returns {string}
 */
export function buildAuditIssueBody({ baseline, srcCommits, daysSinceLastAudit, recentSubjects, verdict, forced }) {
  let triggerSummary;
  if (forced && !verdict.due) {
    triggerSummary = `手動觸發巡檢（目前未達自動門檻：累積 ${srcCommits} 個 \`src/\` commit、距上次巡檢 ${daysSinceLastAudit} 天）。`;
  } else if (verdict.reason === 'commit_threshold') {
    const prefix = forced ? '手動觸發巡檢（已達自動門檻）：' : '';
    triggerSummary = `${prefix}自上次巡檢起 \`src/\` 累積 ${srcCommits} 個 commit（距上次巡檢 ${daysSinceLastAudit} 天），已達 commit 門檻。`;
  } else {
    const prefix = forced ? '手動觸發巡檢（已達自動門檻）：' : '';
    triggerSummary = `${prefix}距上次巡檢已過 ${daysSinceLastAudit} 天且 \`src/\` 有 ${srcCommits} 個新 commit，已達時間門檻。`;
  }

  const baselineSource = baseline.source === 'tag' && baseline.tag
    ? `git tag \`${baseline.tag}\``
    : 'workflow 初始基準設定';

  const lines = [
    triggerSummary,
    '',
    '## 本次巡檢基準',
    '',
    `- 上次巡檢 commit：\`${baseline.commit}\``,
    `- 上次巡檢日期：\`${baseline.date}\``,
    `- 基準來源：${baselineSource}`,
    `- 自基準起 \`src/\` 變動數：${srcCommits} 個 commit`,
    '',
    '## 近期 `src/` 變更摘要',
    '',
    ...(recentSubjects.length > 0 ? recentSubjects.map((subject) => `- ${subject}`) : ['- （目前無 `src/` 變更）']),
    '',
    '## 執行方式',
    '',
    '- 依 `.claude/skills/code-audit/SKILL.md` 與 `docs/code-audit-checklist.md` 執行唯讀程式碼巡檢並提出分級報告。',
    '- 未經使用者拍板前不修改產品程式碼，也不開立巡檢產出的清理 issue。',
    '',
    '## 結案與推進基準',
    '',
    '- 使用者確認結論後，先以 `git merge-base --is-ancestor <SHA> origin/main` 驗證終點 SHA 屬於 `main` 歷史。',
    '- 建立並推送輕量 tag 指向實際完整掃描的終點 commit，再於本 issue 留言摘要結論並關閉：',
    '',
    '```sh',
    'git tag audit/code/<YYYY-MM-DD> <實際完整掃描的40碼SHA>',
    'git push origin audit/code/<YYYY-MM-DD>',
    '```',
  ];

  return lines.join('\n');
}

function diffUtcDaysValidated(baselineDate, todayIso, source) {
  const fromMs = Date.parse(`${baselineDate}T00:00:00Z`);
  const toMs = Date.parse(`${todayIso}T00:00:00Z`);
  if (fromMs - toMs > MS_PER_DAY) {
    throw new Error(`Baseline date ${baselineDate} (${source}) is more than 1 day in the future relative to ${todayIso}`);
  }
  return Math.max(0, Math.floor((toMs - fromMs) / MS_PER_DAY));
}

function parsePositiveInt(name, env, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return parsed;
}

function defaultListAuditTags(cwd = process.cwd()) {
  const output = execFileSync(
    'git',
    ['for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(*objectname)', `refs/tags/${AUDIT_TAG_PREFIX}`],
    { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return output
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [tag = '', objectName = '', peeled = ''] = line.split('\t');
      return { tag, commit: peeled || objectName };
    });
}

function defaultListOpenIssues({ repo, label, limit }) {
  return JSON.parse(
    gh(['issue', 'list', '--repo', repo, '--label', label, '--state', 'open', '--json', 'number,url', '--limit', String(limit)]),
  );
}

function defaultEnsureLabel({ repo, label }) {
  gh(['label', 'create', label, '--repo', repo, '--color', '1D76DB', '--description', 'Periodic code audit', '--force']);
}

function defaultCreateIssue({ repo, title, label, body }) {
  const url = gh(['issue', 'create', '--repo', repo, '--title', title, '--label', label, '--body', body]).trim();
  const number = Number(url.split('/').pop());
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`Unable to parse created issue number from URL: ${url}`);
  }
  return { number, url };
}

function defaultIsAncestor(commit, ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, ref], { stdio: 'ignore' });
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 1) return false;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`git merge-base --is-ancestor failed for ${commit}: ${message}`);
  }
}

function defaultListSrcCommits(baselineCommit, headRef) {
  const output = execFileSync('git', ['log', '--format=%s', `${baselineCommit}..${headRef}`, '--', 'src'], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

function readWorkflowInitialBaseline(workflowPath) {
  if (!existsSync(workflowPath)) return null;
  const content = readFileSync(workflowPath, 'utf8');
  const commitMatch = /^\s*INITIAL_AUDIT_COMMIT:\s*['"]?([0-9a-f]{40})['"]?\s*$/mu.exec(content);
  const dateMatch = /^\s*INITIAL_AUDIT_DATE:\s*['"]?(\d{4}-\d{2}-\d{2})['"]?\s*$/mu.exec(content);
  if (!commitMatch?.[1] || !dateMatch?.[1]) return null;
  return { commit: commitMatch[1], date: dateMatch[1] };
}

/**
 * Resolves the active code audit baseline for read-only CLI inspection (`--print-baseline`),
 * checking git tags (`audit/code/<YYYY-MM-DD>`), then env vars, then workflow defaults.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   workflowPath?: string,
 *   listAuditTags?: () => Array<{ tag: string, commit: string }>,
 * }} [options]
 * @returns {{
 *   baseline: { commit: string, date: string } | null,
 *   source: 'tag' | 'env' | 'workflow' | 'none',
 *   tag: string | null,
 * }}
 */
export function resolveAuditBaseline(options = {}) {
  const env = options.env ?? process.env;
  const listAuditTags = options.listAuditTags ?? defaultListAuditTags;
  const tagBaseline = findLatestTagBaseline(listAuditTags());
  if (tagBaseline) {
    return {
      baseline: { commit: tagBaseline.commit, date: tagBaseline.date },
      source: 'tag',
      tag: tagBaseline.tag,
    };
  }

  if (env.INITIAL_AUDIT_COMMIT && env.INITIAL_AUDIT_DATE) {
    return {
      baseline: { commit: env.INITIAL_AUDIT_COMMIT, date: env.INITIAL_AUDIT_DATE },
      source: 'env',
      tag: null,
    };
  }

  const defaultWorkflowPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.github/workflows/code-audit-reminder.yml');
  const workflowInitial = readWorkflowInitialBaseline(options.workflowPath ?? defaultWorkflowPath);
  if (workflowInitial) {
    return {
      baseline: workflowInitial,
      source: 'workflow',
      tag: null,
    };
  }

  return { baseline: null, source: 'none', tag: null };
}

/**
 * Evaluates whether a periodic code audit issue should be opened based on the latest
 * `audit/code/<YYYY-MM-DD>` git tag (falling back to `INITIAL_AUDIT_COMMIT`/`INITIAL_AUDIT_DATE`).
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date,
 *   listAuditTags?: () => Array<{ tag: string, commit: string }>,
 *   listOpenIssues?: (query: { repo: string, label: string, limit: number }) => Array<{ number: number, url?: string | null }>,
 *   ensureLabel?: (input: { repo: string, label: string }) => void,
 *   createIssue?: (input: { repo: string, title: string, label: string, body: string }) => { number: number, url: string },
 *   isAncestor?: (commit: string, ref: string) => boolean,
 *   listSrcCommits?: (baselineCommit: string, headRef: string) => string[],
 *   log?: (message: string) => void,
 * }} [options]
 */
export function runAuditReminder(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const listAuditTags = options.listAuditTags ?? defaultListAuditTags;
  const listOpenIssues = options.listOpenIssues ?? defaultListOpenIssues;
  const ensureLabel = options.ensureLabel ?? defaultEnsureLabel;
  const createIssue = options.createIssue ?? defaultCreateIssue;
  const isAncestor = options.isAncestor ?? defaultIsAncestor;
  const listSrcCommits = options.listSrcCommits ?? defaultListSrcCommits;
  const log = options.log ?? console.log;

  const repo = requireEnv('GITHUB_REPOSITORY', env);
  requireEnv('INITIAL_AUDIT_COMMIT', env);
  requireEnv('INITIAL_AUDIT_DATE', env);
  const minSrcCommits = parsePositiveInt('MIN_SRC_COMMITS', env, 15);
  const maxDaysBetweenAudits = parsePositiveInt('MAX_DAYS_BETWEEN_AUDITS', env, 30);
  const forced = env.FORCE_OPEN === 'true';

  const resolved = resolveAuditBaseline({ env, listAuditTags });
  if (!resolved.baseline || resolved.source === 'none') {
    throw new Error('Unable to resolve code audit baseline');
  }
  const baseline = { ...resolved.baseline, source: resolved.source, tag: resolved.tag };

  if (!FULL_SHA_RE.test(baseline.commit)) {
    throw new Error(`Invalid baseline commit (${baseline.source}): ${baseline.commit}`);
  }
  if (!isValidIsoDate(baseline.date)) {
    throw new Error(`Invalid baseline date (${baseline.source}): ${baseline.date}`);
  }
  if (!isAncestor(baseline.commit, 'HEAD')) {
    throw new Error(`Baseline commit ${baseline.commit} (${baseline.source}) is not an ancestor of HEAD`);
  }

  const todayIso = now().toISOString().slice(0, 10);
  const daysSinceLastAudit = diffUtcDaysValidated(baseline.date, todayIso, baseline.source);

  const open = listOpenIssues({ repo, label: AUDIT_LABEL, limit: 1 })[0];
  if (open) {
    log(`Open code-audit issue #${open.number} already exists; skipping.`);
    return { action: 'existing_open', issueNumber: open.number, issueUrl: open.url ?? null, baseline };
  }

  const subjects = listSrcCommits(baseline.commit, 'HEAD');
  const srcCommits = subjects.length;
  const verdict = evaluateAuditDue({ srcCommits, daysSinceLastAudit, minSrcCommits, maxDaysBetweenAudits });

  if (!verdict.due && !forced) {
    log(`Code audit not due (${verdict.reason}): ${srcCommits} src commits, ${daysSinceLastAudit} days since ${baseline.date}.`);
    return { action: 'skipped', verdict, srcCommits, daysSinceLastAudit, baseline };
  }

  ensureLabel({ repo, label: AUDIT_LABEL });
  const body = buildAuditIssueBody({
    baseline,
    srcCommits,
    daysSinceLastAudit,
    recentSubjects: subjects.slice(0, 20),
    verdict,
    forced,
  });
  const created = createIssue({
    repo,
    title: `程式碼巡檢：${todayIso}`,
    label: AUDIT_LABEL,
    body,
  });
  log(`Opened code-audit issue #${created.number} (${created.url}).`);
  return { action: 'opened', issueNumber: created.number, issueUrl: created.url, verdict, forced, baseline };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--print-baseline')) {
    console.log(JSON.stringify(resolveAuditBaseline(), null, 2));
  } else {
    runAuditReminder();
  }
}
