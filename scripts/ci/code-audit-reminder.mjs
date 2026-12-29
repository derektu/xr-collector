#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gh, requireEnv } from './gh.mjs';

const AUDIT_LABEL = 'code-audit';
const AUDIT_TAG_RE = /^audit\/code\/(\d{4}-\d{2}-\d{2})$/u;
const MIN_SRC_COMMITS = 15;
const MAX_DAYS_BETWEEN_AUDITS = 30;
const MS_PER_DAY = 86_400_000;
const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Decides whether an automatic code audit reminder is due.
 * @param {{
 *   srcCommits: number,
 *   daysSinceLastAudit: number,
 *   minSrcCommits?: number,
 *   maxDaysBetweenAudits?: number,
 * }} input
 * @returns {{ due: boolean, reason: 'no_src_changes' | 'commit_threshold' | 'age_threshold' | 'below_threshold' }}
 */
export function evaluateAuditDue({
  srcCommits,
  daysSinceLastAudit,
  minSrcCommits = MIN_SRC_COMMITS,
  maxDaysBetweenAudits = MAX_DAYS_BETWEEN_AUDITS,
}) {
  if (srcCommits <= 0) return { due: false, reason: 'no_src_changes' };
  if (srcCommits >= minSrcCommits) return { due: true, reason: 'commit_threshold' };
  if (daysSinceLastAudit >= maxDaysBetweenAudits) return { due: true, reason: 'age_threshold' };
  return { due: false, reason: 'below_threshold' };
}

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveLatestAuditTag() {
  const tags = git(['tag', '--list', 'audit/code/[0-9]*', '--sort=-refname'])
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const tag of tags) {
    const match = AUDIT_TAG_RE.exec(tag);
    if (!match?.[1]) continue;
    const commit = git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]).trim();
    return { tag, commit, date: match[1] };
  }
  throw new Error('No audit/code/<YYYY-MM-DD> tag found; run `git fetch --tags` first.');
}

function buildAuditIssueBody({ baseline, srcCommits, daysSinceLastAudit, recentSubjects, verdict, forced }) {
  const triggerSummary = forced && !verdict.due
    ? `手動觸發巡檢（目前未達自動門檻：累積 ${srcCommits} 個 \`src/\` commit、距上次巡檢 ${daysSinceLastAudit} 天）。`
    : `${forced ? '手動觸發巡檢（已達自動門檻）：' : ''}自上次巡檢起 \`src/\` 累積 ${srcCommits} 個 commit（距上次巡檢 ${daysSinceLastAudit} 天），已達${verdict.reason === 'commit_threshold' ? ' commit ' : '時間'}門檻。`;

  return [
    triggerSummary,
    '',
    '## 本次巡檢基準',
    '',
    `- 上次巡檢 commit：\`${baseline.commit}\``,
    `- 上次巡檢日期：\`${baseline.date}\``,
    `- 基準來源：git tag \`${baseline.tag}\``,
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
  ].join('\n');
}

function runAuditReminder() {
  const repo = requireEnv('GITHUB_REPOSITORY');
  const forced = process.env.FORCE_OPEN === 'true';
  const baseline = resolveLatestAuditTag();
  const todayIso = new Date().toISOString().slice(0, 10);
  const daysSinceLastAudit = Math.max(
    0,
    Math.floor((Date.parse(`${todayIso}T00:00:00Z`) - Date.parse(`${baseline.date}T00:00:00Z`)) / MS_PER_DAY),
  );

  const open = JSON.parse(
    gh(['issue', 'list', '--repo', repo, '--label', AUDIT_LABEL, '--state', 'open', '--json', 'number,url', '--limit', '1']),
  )[0];
  if (open) {
    console.log(`Open code-audit issue #${open.number} already exists; skipping.`);
    return;
  }

  const subjects = git(['log', '--format=%s', `${baseline.commit}..HEAD`, '--', 'src'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const srcCommits = subjects.length;
  const verdict = evaluateAuditDue({ srcCommits, daysSinceLastAudit });

  if (!verdict.due && !forced) {
    console.log(`Code audit not due (${verdict.reason}): ${srcCommits} src commits, ${daysSinceLastAudit} days since ${baseline.date}.`);
    return;
  }

  gh(['label', 'create', AUDIT_LABEL, '--repo', repo, '--color', '1D76DB', '--description', 'Periodic code audit', '--force']);
  const body = buildAuditIssueBody({
    baseline,
    srcCommits,
    daysSinceLastAudit,
    recentSubjects: subjects.slice(0, 20),
    verdict,
    forced,
  });
  const url = gh(['issue', 'create', '--repo', repo, '--title', `程式碼巡檢：${todayIso}`, '--label', AUDIT_LABEL, '--body', body]).trim();
  console.log(`Opened code-audit issue (${url}).`);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--print-baseline')) {
    console.log(JSON.stringify(resolveLatestAuditTag(), null, 2));
  } else {
    runAuditReminder();
  }
}
