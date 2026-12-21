#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureIssueOnBoard, gh, graphql, requireEnv } from './github-board.mjs';

export const AUDIT_LABEL = 'code-audit';
export const AUTHORIZED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const BASELINE_MARKER_RE = /^[ \t]*<!--[ \t]*code-audit-baseline:[ \t]*commit=([0-9a-f]{40})[ \t]+date=(\d{4}-\d{2}-\d{2})[ \t]*-->[ \t]*$/u;

const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/u;
const MS_PER_DAY = 86_400_000;
const MAX_BUFFER = 10 * 1024 * 1024;
const MAX_ISSUE_PAGES = 50;
const MAX_COMMENT_PAGES = 50;

const CLOSED_AUDIT_ISSUES_QUERY = `query($owner: String!, $repo: String!, $label: String!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(
      states: [CLOSED]
      labels: [$label]
      first: 50
      after: $cursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      nodes {
        number
        url
        closedAt
        comments(last: 50) {
          nodes {
            body
            createdAt
            authorAssociation
          }
          pageInfo {
            hasPreviousPage
            startCursor
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}`;

const ISSUE_COMMENTS_BEFORE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      comments(last: 50, before: $before) {
        nodes {
          body
          createdAt
          authorAssociation
        }
        pageInfo {
          hasPreviousPage
          startCursor
        }
      }
    }
  }
}`;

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

function linesOutsideFencedCodeBlocks(text) {
  const result = [];
  let fenceChar = null;
  let fenceLength = 0;

  for (const line of text.split(/\r?\n/u)) {
    if (fenceChar === null) {
      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch?.[1]) {
        const marker = openMatch[1];
        const rest = line.slice(openMatch[0].length);
        if (marker[0] === '~' || !rest.includes('`')) {
          fenceChar = marker[0];
          fenceLength = marker.length;
          continue;
        }
      }
      result.push(line);
    } else {
      const closePattern = new RegExp(`^ {0,3}${fenceChar}{${fenceLength},}[ \\t]*$`, 'u');
      if (closePattern.test(line)) {
        fenceChar = null;
        fenceLength = 0;
      }
    }
  }

  return result;
}

/**
 * Parses the last valid single-line standalone `code-audit-baseline` HTML comment marker outside
 * Markdown fenced code blocks, or returns null.
 * @param {string | null | undefined} text
 * @returns {{ commit: string, date: string } | null}
 */
export function parseBaselineMarker(text) {
  if (typeof text !== 'string' || !text) return null;
  let found = null;
  for (const line of linesOutsideFencedCodeBlocks(text)) {
    const match = BASELINE_MARKER_RE.exec(line);
    if (!match) continue;
    const commit = match[1];
    const date = match[2];
    if (commit && date && FULL_SHA_RE.test(commit) && isValidIsoDate(date)) {
      found = { commit, date };
    }
  }
  return found;
}

function searchCommentsPageForBaseline(issue, rawComments, closedTime, warn) {
  const authorizedComments = rawComments
    .map((comment, index) => ({
      comment,
      index,
      createdTime: typeof comment.createdAt === 'string' ? Date.parse(comment.createdAt) : Number.NaN,
    }))
    .filter(({ comment, createdTime }) => (
      typeof comment.authorAssociation === 'string'
      && AUTHORIZED_AUTHOR_ASSOCIATIONS.has(comment.authorAssociation)
      && !Number.isNaN(createdTime)
      && createdTime <= closedTime
    ))
    .sort((left, right) => {
      if (right.createdTime !== left.createdTime) return right.createdTime - left.createdTime;
      return right.index - left.index;
    });

  for (const { comment } of authorizedComments) {
    const marker = parseBaselineMarker(comment.body);
    if (marker) {
      return { ...marker, source: 'issue', issueNumber: issue.number, issueUrl: issue.url ?? null };
    }
    if (typeof comment.body === 'string') {
      const nonCodeText = linesOutsideFencedCodeBlocks(comment.body).join('\n');
      if (nonCodeText.includes('code-audit-baseline:')) {
        warn(`::warning::Authorized comment on closed code-audit issue #${issue.number} mentions code-audit-baseline without a valid standalone marker.`);
      }
    }
  }

  return null;
}

/**
 * Finds the most recent valid baseline marker from authorized pre-close comments on closed `code-audit` issues.
 * @param {Array<{
 *   number: number,
 *   url?: string | null,
 *   body?: string | null,
 *   closedAt?: string | null,
 *   comments?: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }> | null,
 *   commentsPageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 * }>} closedIssues
 * @param {{
 *   warn?: (message: string) => void,
 *   loadEarlierComments?: (input: { issueNumber: number, before: string }) => {
 *     comments: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }>,
 *     pageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   },
 * }} [options]
 * @returns {{ commit: string, date: string, source: 'issue', issueNumber: number, issueUrl: string | null } | null}
 */
export function findLatestClosedBaseline(closedIssues, options = {}) {
  const warn = options.warn ?? (() => undefined);
  const loadEarlierComments = options.loadEarlierComments;

  const ordered = [...closedIssues].sort((left, right) => {
    const leftTime = left.closedAt ? Date.parse(left.closedAt) : Number.NEGATIVE_INFINITY;
    const rightTime = right.closedAt ? Date.parse(right.closedAt) : Number.NEGATIVE_INFINITY;
    if (rightTime !== leftTime) return rightTime - leftTime;
    return right.number - left.number;
  });

  for (const issue of ordered) {
    const closedTime = typeof issue.closedAt === 'string' ? Date.parse(issue.closedAt) : Number.NaN;
    if (Number.isNaN(closedTime)) continue;

    const initialComments = Array.isArray(issue.comments) ? issue.comments : [];
    const foundInitial = searchCommentsPageForBaseline(issue, initialComments, closedTime, warn);
    if (foundInitial) return foundInitial;

    let pageInfo = issue.commentsPageInfo ?? null;
    for (let page = 0; pageInfo?.hasPreviousPage; page += 1) {
      if (page >= MAX_COMMENT_PAGES) {
        throw new Error(`closed code-audit issue #${issue.number} exceeded ${MAX_COMMENT_PAGES} comment pages`);
      }
      if (!pageInfo.startCursor) {
        throw new Error(`closed code-audit issue #${issue.number} comments pagination returned hasPreviousPage without startCursor`);
      }
      if (!loadEarlierComments) {
        throw new Error(`closed code-audit issue #${issue.number} has earlier comments but no loader was provided`);
      }
      const earlier = loadEarlierComments({ issueNumber: issue.number, before: pageInfo.startCursor });
      const earlierComments = Array.isArray(earlier?.comments) ? earlier.comments : [];
      const foundEarlier = searchCommentsPageForBaseline(issue, earlierComments, closedTime, warn);
      if (foundEarlier) return foundEarlier;
      pageInfo = earlier?.pageInfo ?? null;
    }
  }

  return null;
}

/**
 * Fetches one earlier page of comments for a single issue using GraphQL backward pagination (`before`).
 * @param {{
 *   repo: string,
 *   issueNumber: number,
 *   before: string,
 *   token?: string,
 *   runGraphql?: (query: string, variables: Record<string, string | number | undefined>, token?: string) => unknown,
 * }} options
 * @returns {{
 *   comments: Array<{ body: string | null, createdAt: string | null, authorAssociation: string | null }>,
 *   pageInfo: { hasPreviousPage: boolean, startCursor: string | null },
 * }}
 */
export function fetchEarlierIssueComments({ repo, issueNumber, before, token, runGraphql = graphql }) {
  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName) throw new Error(`GITHUB_REPOSITORY must be in owner/repo format, got: ${repo}`);

  const data = runGraphql(ISSUE_COMMENTS_BEFORE_QUERY, { owner, repo: repoName, number: issueNumber, before }, token);
  const connection = data?.repository?.issue?.comments;
  const commentNodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
  return {
    comments: commentNodes.map((comment) => ({
      body: comment.body ?? null,
      createdAt: comment.createdAt ?? null,
      authorAssociation: comment.authorAssociation ?? null,
    })),
    pageInfo: {
      hasPreviousPage: Boolean(connection?.pageInfo?.hasPreviousPage),
      startCursor: connection?.pageInfo?.startCursor ?? null,
    },
  };
}

/**
 * Fetches all closed `code-audit` issues and their latest comment page with GraphQL pagination.
 * @param {{
 *   repo: string,
 *   label?: string,
 *   token?: string,
 *   runGraphql?: (query: string, variables: Record<string, string | number | undefined>, token?: string) => unknown,
 * }} options
 * @returns {Array<{
 *   number: number,
 *   url: string | null,
 *   closedAt: string | null,
 *   comments: Array<{ body: string | null, createdAt: string | null, authorAssociation: string | null }>,
 *   commentsPageInfo: { hasPreviousPage: boolean, startCursor: string | null },
 * }>}
 */
export function fetchClosedAuditIssues({ repo, label = AUDIT_LABEL, token, runGraphql = graphql }) {
  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName) throw new Error(`GITHUB_REPOSITORY must be in owner/repo format, got: ${repo}`);

  const issues = [];
  let cursor;

  for (let page = 0; page < MAX_ISSUE_PAGES; page += 1) {
    const variables = cursor === undefined
      ? { owner, repo: repoName, label }
      : { owner, repo: repoName, label, cursor };
    const data = runGraphql(CLOSED_AUDIT_ISSUES_QUERY, variables, token);
    const connection = data?.repository?.issues;
    const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
    for (const node of nodes) {
      const commentNodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : [];
      issues.push({
        number: node.number,
        url: node.url ?? null,
        closedAt: node.closedAt ?? null,
        comments: commentNodes.map((comment) => ({
          body: comment.body ?? null,
          createdAt: comment.createdAt ?? null,
          authorAssociation: comment.authorAssociation ?? null,
        })),
        commentsPageInfo: {
          hasPreviousPage: Boolean(node.comments?.pageInfo?.hasPreviousPage),
          startCursor: node.comments?.pageInfo?.startCursor ?? null,
        },
      });
    }
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage) return issues;
    if (!pageInfo.endCursor) {
      throw new Error('closed code-audit issues pagination returned hasNextPage without endCursor');
    }
    cursor = pageInfo.endCursor;
  }

  throw new Error(`closed code-audit issues exceeded ${MAX_ISSUE_PAGES} pages`);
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
 *   baseline: { commit: string, date: string, source: 'issue' | 'initial', issueNumber: number | null, issueUrl: string | null },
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

  const baselineSource = baseline.source === 'issue' && baseline.issueNumber !== null
    ? (baseline.issueUrl ? `[#${baseline.issueNumber}](${baseline.issueUrl})` : `#${baseline.issueNumber}`)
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
  ];

  if (recentSubjects.length > 0) {
    for (const subject of recentSubjects) lines.push(`- ${subject}`);
  } else {
    lines.push('- （目前無 `src/` 變更）');
  }

  lines.push(
    '',
    '## 執行方式',
    '',
    '- 依 `.claude/skills/code-audit/SKILL.md` 與 `docs/code-audit-checklist.md` 執行唯讀程式碼巡檢並提出分級報告。',
    '- 未經使用者拍板前不修改產品程式碼，也不開立巡檢產出的清理 issue。',
    '',
    '## 結案與推進基準',
    '',
    '- 使用者確認結論後，先以 `git merge-base --is-ancestor <SHA> origin/main` 驗證終點 SHA 屬於 `main` 歷史。',
    '- 由具 `OWNER`、`MEMBER` 或 `COLLABORATOR` 身分的帳號於關閉本 issue 前留言（必須先留結案標記再關票），只記錄實際完整掃描到的終點完整 40 碼 SHA（不記錄掃描後新增的 commit），並附上獨立成行的精確標記：',
    '',
    '```html',
    '<!-- code-audit-baseline: commit=<實際完整掃描的40碼SHA> date=<YYYY-MM-DD> -->',
    '```',
  );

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

function parseRequiredPositiveInt(name, env) {
  const raw = requireEnv(name, env);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return parsed;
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

function defaultCommentIssue({ repo, number, body }) {
  gh(['issue', 'comment', String(number), '--repo', repo, '--body', body]);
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

function resolveRepoName(env) {
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  return gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim();
}

/**
 * Resolves the active code audit baseline for read-only CLI inspection (`--print-baseline`).
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   workflowPath?: string,
 *   runGraphql?: (query: string, variables: Record<string, string | number | undefined>, token?: string) => unknown,
 *   listClosedIssues?: (query: { repo: string, label: string }) => Array<{
 *     number: number,
 *     url?: string | null,
 *     closedAt?: string | null,
 *     comments?: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }> | null,
 *     commentsPageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   }>,
 *   loadEarlierComments?: (input: { issueNumber: number, before: string }) => {
 *     comments: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }>,
 *     pageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   },
 *   warn?: (message: string) => void,
 * }} [options]
 * @returns {{
 *   baseline: { commit: string, date: string } | null,
 *   source: 'issue' | 'env' | 'workflow' | 'none',
 *   issueNumber: number | null,
 *   issueUrl: string | null,
 *   closedIssueCount: number,
 * }}
 */
export function resolveAuditBaseline(options = {}) {
  const env = options.env ?? process.env;
  const warn = options.warn ?? console.error;
  const repo = resolveRepoName(env);
  const runGraphql = options.runGraphql ?? graphql;
  const listClosedIssues = options.listClosedIssues ?? ((query) => fetchClosedAuditIssues({ ...query, runGraphql }));
  const loadEarlierComments = options.loadEarlierComments
    ?? ((input) => fetchEarlierIssueComments({ repo, ...input, runGraphql }));
  const closedIssues = listClosedIssues({ repo, label: AUDIT_LABEL });
  const closedBaseline = findLatestClosedBaseline(closedIssues, { warn, loadEarlierComments });
  if (closedBaseline) {
    return {
      baseline: { commit: closedBaseline.commit, date: closedBaseline.date },
      source: 'issue',
      issueNumber: closedBaseline.issueNumber,
      issueUrl: closedBaseline.issueUrl,
      closedIssueCount: closedIssues.length,
    };
  }

  if (env.INITIAL_AUDIT_COMMIT && env.INITIAL_AUDIT_DATE) {
    return {
      baseline: { commit: env.INITIAL_AUDIT_COMMIT, date: env.INITIAL_AUDIT_DATE },
      source: 'env',
      issueNumber: null,
      issueUrl: null,
      closedIssueCount: closedIssues.length,
    };
  }

  const defaultWorkflowPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.github/workflows/code-audit-reminder.yml');
  const workflowInitial = readWorkflowInitialBaseline(options.workflowPath ?? defaultWorkflowPath);
  if (workflowInitial) {
    return {
      baseline: workflowInitial,
      source: 'workflow',
      issueNumber: null,
      issueUrl: null,
      closedIssueCount: closedIssues.length,
    };
  }

  return {
    baseline: null,
    source: 'none',
    issueNumber: null,
    issueUrl: null,
    closedIssueCount: closedIssues.length,
  };
}

/**
 * Evaluates whether a periodic code audit issue should be opened and synchronizes its project board status.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date,
 *   runGraphql?: (query: string, variables: Record<string, string | number | undefined>, token?: string) => unknown,
 *   listIssues?: (query: { repo: string, state: 'open' | 'closed', label: string, limit: number }) => Array<{
 *     number: number,
 *     url?: string | null,
 *     body?: string | null,
 *     closedAt?: string | null,
 *     comments?: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }> | null,
 *     commentsPageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   }>,
 *   listClosedIssues?: (query: { repo: string, label: string }) => Array<{
 *     number: number,
 *     url?: string | null,
 *     closedAt?: string | null,
 *     comments?: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }> | null,
 *     commentsPageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   }>,
 *   loadEarlierComments?: (input: { issueNumber: number, before: string }) => {
 *     comments: Array<{ body?: string | null, createdAt?: string | null, authorAssociation?: string | null }>,
 *     pageInfo?: { hasPreviousPage?: boolean, startCursor?: string | null } | null,
 *   },
 *   ensureLabel?: (input: { repo: string, label: string }) => void,
 *   createIssue?: (input: { repo: string, title: string, label: string, body: string }) => { number: number, url: string },
 *   commentIssue?: (input: { repo: string, number: number, body: string }) => void,
 *   isAncestor?: (commit: string, ref: string) => boolean,
 *   listSrcCommits?: (baselineCommit: string, headRef: string) => string[],
 *   ensureBoard?: (number: number, options: { token: string, owner: string, projectNumber: number, repository: string }) => { projectTitle: string, status: string, action: string },
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 * }} [options]
 */
export function runAuditReminder(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const runGraphql = options.runGraphql ?? graphql;
  const listOpenIssues = options.listIssues
    ? (query) => options.listIssues({ ...query, state: 'open' })
    : defaultListOpenIssues;
  const listClosedIssues = options.listClosedIssues
    ?? (options.listIssues
      ? (query) => options.listIssues({ ...query, state: 'closed', limit: 50 })
      : (query) => fetchClosedAuditIssues({ ...query, runGraphql }));
  const ensureLabel = options.ensureLabel ?? defaultEnsureLabel;
  const createIssue = options.createIssue ?? defaultCreateIssue;
  const commentIssue = options.commentIssue ?? defaultCommentIssue;
  const isAncestor = options.isAncestor ?? defaultIsAncestor;
  const listSrcCommits = options.listSrcCommits ?? defaultListSrcCommits;
  const ensureBoard = options.ensureBoard ?? ensureIssueOnBoard;
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.error;

  const repo = requireEnv('GITHUB_REPOSITORY', env);
  const initialCommit = requireEnv('INITIAL_AUDIT_COMMIT', env);
  const initialDate = requireEnv('INITIAL_AUDIT_DATE', env);
  const minSrcCommits = parsePositiveInt('MIN_SRC_COMMITS', env, 15);
  const maxDaysBetweenAudits = parsePositiveInt('MAX_DAYS_BETWEEN_AUDITS', env, 30);
  const forced = env.FORCE_OPEN === 'true';
  const projectToken = env.PROJECT_TOKEN ?? '';

  const loadEarlierComments = options.loadEarlierComments
    ?? ((input) => fetchEarlierIssueComments({ repo, ...input, runGraphql }));
  const closedIssues = listClosedIssues({ repo, label: AUDIT_LABEL });
  const closedBaseline = findLatestClosedBaseline(closedIssues, { warn, loadEarlierComments });
  const baseline = closedBaseline ?? {
    commit: initialCommit,
    date: initialDate,
    source: 'initial',
    issueNumber: null,
    issueUrl: null,
  };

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

  const openIssues = listOpenIssues({ repo, label: AUDIT_LABEL, limit: 1 });
  const open = openIssues[0];
  if (open) {
    if (!projectToken) {
      warn(`::warning::Open code-audit issue #${open.number} exists, but PROJECT_TOKEN is not set; skipped board check.`);
      return { action: 'existing_open', issueNumber: open.number, issueUrl: open.url ?? null, board: null, baseline };
    }
    try {
      const owner = requireEnv('PROJECT_OWNER', env);
      const projectNumber = parseRequiredPositiveInt('PROJECT_NUMBER', env);
      const board = ensureBoard(open.number, { token: projectToken, owner, projectNumber, repository: repo });
      log(`Open code-audit issue #${open.number} already exists; board status: ${board.projectTitle} / ${board.status} (${board.action}).`);
      return { action: 'existing_open', issueNumber: open.number, issueUrl: open.url ?? null, board, baseline };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`::warning::Open code-audit issue #${open.number} board check failed: ${reason}`);
      return { action: 'existing_open', issueNumber: open.number, issueUrl: open.url ?? null, board: null, boardError: reason, baseline };
    }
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

  try {
    if (!projectToken) throw new Error('the NIGHTLY_PROJECT_TOKEN secret is not set');
    const owner = requireEnv('PROJECT_OWNER', env);
    const projectNumber = parseRequiredPositiveInt('PROJECT_NUMBER', env);
    const board = ensureBoard(created.number, { token: projectToken, owner, projectNumber, repository: repo });
    log(`Board status of #${created.number}: ${board.projectTitle} / ${board.status} (${board.action}).`);
    return { action: 'opened', issueNumber: created.number, issueUrl: created.url, verdict, forced, board, baseline };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    commentIssue({ repo, number: created.number, body: `issue 已建立，看板設定尚未完成：${reason}` });
    warn(`::warning::Issue opened, board not set: ${reason}`);
    return { action: 'opened', issueNumber: created.number, issueUrl: created.url, verdict, forced, board: null, boardError: reason, baseline };
  }
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--print-baseline')) {
    console.log(JSON.stringify(resolveAuditBaseline(), null, 2));
  } else {
    runAuditReminder();
  }
}
