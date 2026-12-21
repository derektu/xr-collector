// Guards the developer, not the user: broken, the weekly code-audit reminder accepts forged,
// post-close, fenced-code or unauthorized baseline markers, reads markers from issue bodies, misses
// closed issues or earlier comments across pages, accepts invalid thresholds or future dates,
// duplicates open audit issues, or regresses In Progress to Todo.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAuditIssueBody,
  evaluateAuditDue,
  fetchClosedAuditIssues,
  fetchEarlierIssueComments,
  findLatestClosedBaseline,
  parseBaselineMarker,
  resolveAuditBaseline,
  runAuditReminder,
} from '../../../scripts/ci/code-audit-reminder.mjs';
import { ensureIssueOnBoard } from '../../../scripts/ci/github-board.mjs';

const SHA_INITIAL = '07e8be2ab6bbeb4930c90117a2af6e2e25aa5f7c';
const SHA_OLDER = '1111111111111111111111111111111111111111';
const SHA_NEWER = '2222222222222222222222222222222222222222';
const SHA_LATEST = '3333333333333333333333333333333333333333';
const SHA_FORGED = '4444444444444444444444444444444444444444';

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GITHUB_REPOSITORY: 'derektu/xr-collector',
    PROJECT_TOKEN: 'project-token',
    PROJECT_OWNER: 'derektu',
    PROJECT_NUMBER: '3',
    INITIAL_AUDIT_COMMIT: SHA_INITIAL,
    INITIAL_AUDIT_DATE: '2026-12-01',
    MIN_SRC_COMMITS: '15',
    MAX_DAYS_BETWEEN_AUDITS: '30',
    FORCE_OPEN: 'false',
    ...overrides,
  };
}

describe('parseBaselineMarker', () => {
  it('parses single-line standalone 40-char lowercase SHA and real calendar date (including CRLF), taking the last valid marker', () => {
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-12-21 -->`)).toEqual({
      commit: SHA_INITIAL,
      date: '2026-12-21',
    });
    expect(parseBaselineMarker(`  <!-- code-audit-baseline: commit=${SHA_OLDER} date=2024-02-29 -->  \r\n`)).toEqual({
      commit: SHA_OLDER,
      date: '2024-02-29',
    });
    const combined = [
      '模板：<!-- code-audit-baseline: commit=<實際完整掃描的40碼SHA> date=<YYYY-MM-DD> -->',
      `<!-- code-audit-baseline: commit=${SHA_OLDER} date=2026-12-01 -->`,
      `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-15 -->`,
    ].join('\r\n');
    expect(parseBaselineMarker(combined)).toEqual({ commit: SHA_NEWER, date: '2026-12-15' });
  });

  it('rejects inline quotes, list items, multiline markers, fenced code blocks, invalid SHAs, and impossible dates', () => {
    expect(parseBaselineMarker(`quoted: <!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker(`- <!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline:\ncommit=${SHA_INITIAL} date=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL}\ndate=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker([
      '```html',
      `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-21 -->`,
      '```',
    ].join('\n'))).toBeNull();
    expect(parseBaselineMarker([
      '~~~html',
      `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-21 -->`,
      '~~~',
    ].join('\n'))).toBeNull();
    expect(parseBaselineMarker('<!-- code-audit-baseline: commit=07e8be2 date=2026-12-21 -->')).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL.slice(0, 39)} date=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL.toUpperCase()} date=2026-12-21 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-02-30 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-02-29 -->`)).toBeNull();
    expect(parseBaselineMarker(`<!-- code-audit-baseline: commit=${SHA_INITIAL} date=2026-13-01 -->`)).toBeNull();
    expect(parseBaselineMarker(null)).toBeNull();
  });
});

describe('findLatestClosedBaseline', () => {
  it('picks the latest closed issue and latest authorized pre-close comment even when closedAt and createdAt are unsorted', () => {
    const warnings: string[] = [];
    const result = findLatestClosedBaseline([
      {
        number: 500,
        url: 'https://github.com/derektu/xr-collector/issues/500',
        closedAt: '2026-12-12T00:00:00Z',
        comments: [
          {
            body: `<!-- code-audit-baseline: commit=${SHA_OLDER} date=2026-12-12 -->`,
            createdAt: '2026-12-12T00:00:00Z',
            authorAssociation: 'OWNER',
          },
        ],
      },
      {
        number: 488,
        url: 'https://github.com/derektu/xr-collector/issues/488',
        closedAt: '2026-12-18T12:00:00Z',
        comments: [
          {
            body: `<!-- code-audit-baseline: commit=${SHA_LATEST} date=2026-12-18 -->`,
            createdAt: '2026-12-18T09:00:00Z',
            authorAssociation: 'COLLABORATOR',
          },
          {
            body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-16 -->`,
            createdAt: '2026-12-16T09:00:00Z',
            authorAssociation: 'MEMBER',
          },
        ],
      },
      {
        number: 505,
        url: 'https://github.com/derektu/xr-collector/issues/505',
        closedAt: '2026-12-20T00:00:00Z',
        comments: [
          {
            body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-02-30 -->`,
            createdAt: '2026-12-20T00:00:00Z',
            authorAssociation: 'OWNER',
          },
        ],
      },
    ], { warn: (message) => { warnings.push(message); } });

    expect(result).toEqual({
      commit: SHA_LATEST,
      date: '2026-12-18',
      source: 'issue',
      issueNumber: 488,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/488',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('#505');
  });

  it('ignores authorized comments posted after closedAt and keeps the pre-close baseline marker', () => {
    const result = findLatestClosedBaseline([
      {
        number: 496,
        url: 'https://github.com/derektu/xr-collector/issues/496',
        closedAt: '2026-12-15T10:00:00Z',
        comments: [
          {
            body: `<!-- code-audit-baseline: commit=${SHA_OLDER} date=2026-12-15 -->`,
            createdAt: '2026-12-15T09:59:00Z',
            authorAssociation: 'OWNER',
          },
          {
            body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`,
            createdAt: '2026-12-20T00:00:00Z',
            authorAssociation: 'OWNER',
          },
        ],
      },
    ]);

    expect(result).toEqual({
      commit: SHA_OLDER,
      date: '2026-12-15',
      source: 'issue',
      issueNumber: 496,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/496',
    });
  });

  it('ignores unauthorized comments (NONE, CONTRIBUTOR, or missing association) even if newer than authorized baseline', () => {
    const result = findLatestClosedBaseline([
      {
        number: 495,
        url: 'https://github.com/derektu/xr-collector/issues/495',
        closedAt: '2026-12-20T05:00:00Z',
        comments: [
          {
            body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-15 -->`,
            createdAt: '2026-12-15T00:00:00Z',
            authorAssociation: 'OWNER',
          },
          {
            body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`,
            createdAt: '2026-12-20T00:00:00Z',
            authorAssociation: 'NONE',
          },
          {
            body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`,
            createdAt: '2026-12-20T01:00:00Z',
            authorAssociation: 'CONTRIBUTOR',
          },
          {
            body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`,
            createdAt: '2026-12-20T02:00:00Z',
          },
        ],
      },
    ]);

    expect(result).toEqual({
      commit: SHA_NEWER,
      date: '2026-12-15',
      source: 'issue',
      issueNumber: 495,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/495',
    });
  });

  it('never parses markers from issue bodies, including bodies carrying marker-like recentSubjects', () => {
    const bodyWithForgedSubject = buildAuditIssueBody({
      baseline: { commit: SHA_INITIAL, date: '2026-12-01', source: 'initial', issueNumber: null, issueUrl: null },
      srcCommits: 1,
      daysSinceLastAudit: 5,
      recentSubjects: [`<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`],
      verdict: { due: true, reason: 'commit_threshold' },
      forced: false,
    });

    expect(findLatestClosedBaseline([
      {
        number: 499,
        url: 'https://github.com/derektu/xr-collector/issues/499',
        closedAt: '2026-12-20T00:00:00Z',
        body: `${bodyWithForgedSubject}\n<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-20 -->`,
        comments: [],
      },
    ])).toBeNull();
  });

  it('paginates backward through earlier comments when the valid OWNER baseline is buried behind 50 NONE comments', () => {
    const fiftyNoneComments = Array.from({ length: 50 }, (_, index) => ({
      body: `noise ${index + 1}`,
      createdAt: `2026-12-19T00:${String(index).padStart(2, '0')}:00Z`,
      authorAssociation: 'NONE',
    }));
    const queriedBefore: Array<{ issueNumber: number; before: string }> = [];

    const runGraphql = (query: string, variables: Record<string, string | number | undefined>): unknown => {
      if (query.includes('before: $before')) {
        queriedBefore.push({ issueNumber: Number(variables.number), before: String(variables.before) });
        return {
          repository: {
            issue: {
              comments: {
                nodes: [
                  {
                    body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-18 -->`,
                    createdAt: '2026-12-18T11:00:00Z',
                    authorAssociation: 'OWNER',
                  },
                ],
                pageInfo: { hasPreviousPage: false, startCursor: null },
              },
            },
          },
        };
      }
      return {
        repository: {
          issues: {
            nodes: [
              {
                number: 491,
                url: 'https://github.com/derektu/xr-collector/issues/491',
                closedAt: '2026-12-18T12:00:00Z',
                comments: {
                  nodes: fiftyNoneComments,
                  pageInfo: { hasPreviousPage: true, startCursor: 'comment-cursor-50' },
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    };

    const issues = fetchClosedAuditIssues({ repo: 'derektu/xr-collector', runGraphql });
    const result = findLatestClosedBaseline(issues, {
      loadEarlierComments: (input) => fetchEarlierIssueComments({ repo: 'derektu/xr-collector', ...input, runGraphql }),
    });

    expect(queriedBefore).toEqual([{ issueNumber: 491, before: 'comment-cursor-50' }]);
    expect(result).toEqual({
      commit: SHA_NEWER,
      date: '2026-12-18',
      source: 'issue',
      issueNumber: 491,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/491',
    });

    expect(() => findLatestClosedBaseline([
      {
        number: 492,
        url: 'https://github.com/derektu/xr-collector/issues/492',
        closedAt: '2026-12-18T12:00:00Z',
        comments: [],
        commentsPageInfo: { hasPreviousPage: true, startCursor: null },
      },
    ])).toThrow('closed code-audit issue #492 comments pagination returned hasPreviousPage without startCursor');
  });
});

describe('fetchClosedAuditIssues', () => {
  it('paginates through closed code-audit issues until finding a valid authorized baseline on later pages', () => {
    const page1 = Array.from({ length: 6 }, (_, index) => ({
      number: 510 - index,
      url: `https://github.com/derektu/xr-collector/issues/${510 - index}`,
      closedAt: `2026-12-${String(20 - index).padStart(2, '0')}T00:00:00Z`,
      comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
    }));
    const page2 = [
      {
        number: 480,
        url: 'https://github.com/derektu/xr-collector/issues/480',
        closedAt: '2026-12-10T00:00:00Z',
        comments: {
          nodes: [
            {
              body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-10 -->`,
              createdAt: '2026-12-10T00:00:00Z',
              authorAssociation: 'OWNER',
            },
          ],
          pageInfo: { hasPreviousPage: false, startCursor: null },
        },
      },
    ];
    const cursors: Array<string | undefined> = [];
    const fetched = fetchClosedAuditIssues({
      repo: 'derektu/xr-collector',
      runGraphql: (_query, variables) => {
        cursors.push(typeof variables.cursor === 'string' ? variables.cursor : undefined);
        if (!variables.cursor) {
          return {
            repository: {
              issues: { nodes: page1, pageInfo: { hasNextPage: true, endCursor: 'page-2' } },
            },
          };
        }
        return {
          repository: {
            issues: { nodes: page2, pageInfo: { hasNextPage: false, endCursor: null } },
          },
        };
      },
    });

    expect(cursors).toEqual([undefined, 'page-2']);
    expect(fetched).toHaveLength(7);
    expect(findLatestClosedBaseline(fetched)).toEqual({
      commit: SHA_NEWER,
      date: '2026-12-10',
      source: 'issue',
      issueNumber: 480,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/480',
    });
  });
});

describe('evaluateAuditDue', () => {
  it('classifies no_src_changes, below_threshold, commit_threshold, and age_threshold', () => {
    expect(evaluateAuditDue({ srcCommits: 0, daysSinceLastAudit: 60, minSrcCommits: 15, maxDaysBetweenAudits: 30 })).toEqual({
      due: false,
      reason: 'no_src_changes',
    });
    expect(evaluateAuditDue({ srcCommits: 14, daysSinceLastAudit: 29, minSrcCommits: 15, maxDaysBetweenAudits: 30 })).toEqual({
      due: false,
      reason: 'below_threshold',
    });
    expect(evaluateAuditDue({ srcCommits: 15, daysSinceLastAudit: 3, minSrcCommits: 15, maxDaysBetweenAudits: 30 })).toEqual({
      due: true,
      reason: 'commit_threshold',
    });
    expect(evaluateAuditDue({ srcCommits: 1, daysSinceLastAudit: 30, minSrcCommits: 15, maxDaysBetweenAudits: 30 })).toEqual({
      due: true,
      reason: 'age_threshold',
    });
  });
});

describe('buildAuditIssueBody', () => {
  const baseline = { commit: SHA_INITIAL, date: '2026-12-01', source: 'initial' as const, issueNumber: null, issueUrl: null };

  it('distinguishes automatic commit/age thresholds from forced runs below, at commit, and at age thresholds', () => {
    const autoCommit = buildAuditIssueBody({
      baseline,
      srcCommits: 18,
      daysSinceLastAudit: 10,
      recentSubjects: ['fix: guard edge case'],
      verdict: { due: true, reason: 'commit_threshold' },
      forced: false,
    });
    expect(autoCommit).toContain('自上次巡檢起 `src/` 累積 18 個 commit（距上次巡檢 10 天），已達 commit 門檻。');
    expect(autoCommit).not.toContain('手動觸發巡檢');
    expect(parseBaselineMarker(autoCommit)).toBeNull();

    const autoAge = buildAuditIssueBody({
      baseline,
      srcCommits: 2,
      daysSinceLastAudit: 31,
      recentSubjects: ['feat: small improvement'],
      verdict: { due: true, reason: 'age_threshold' },
      forced: false,
    });
    expect(autoAge).toContain('距上次巡檢已過 31 天且 `src/` 有 2 個新 commit，已達時間門檻。');
    expect(autoAge).not.toContain('手動觸發巡檢');
    expect(parseBaselineMarker(autoAge)).toBeNull();

    const forcedBelow = buildAuditIssueBody({
      baseline,
      srcCommits: 3,
      daysSinceLastAudit: 5,
      recentSubjects: ['feat: sample change'],
      verdict: { due: false, reason: 'below_threshold' },
      forced: true,
    });
    expect(forcedBelow).toContain('手動觸發巡檢（目前未達自動門檻：累積 3 個 `src/` commit、距上次巡檢 5 天）。');
    expect(forcedBelow).not.toContain('已達 commit 門檻');
    expect(forcedBelow).not.toContain('已達時間門檻');
    expect(parseBaselineMarker(forcedBelow)).toBeNull();

    const forcedCommit = buildAuditIssueBody({
      baseline,
      srcCommits: 16,
      daysSinceLastAudit: 4,
      recentSubjects: ['feat: many changes'],
      verdict: { due: true, reason: 'commit_threshold' },
      forced: true,
    });
    expect(forcedCommit).toContain('手動觸發巡檢（已達自動門檻）：自上次巡檢起 `src/` 累積 16 個 commit（距上次巡檢 4 天），已達 commit 門檻。');
    expect(parseBaselineMarker(forcedCommit)).toBeNull();

    const forcedAge = buildAuditIssueBody({
      baseline,
      srcCommits: 2,
      daysSinceLastAudit: 35,
      recentSubjects: ['feat: overdue change'],
      verdict: { due: true, reason: 'age_threshold' },
      forced: true,
    });
    expect(forcedAge).toContain('手動觸發巡檢（已達自動門檻）：距上次巡檢已過 35 天且 `src/` 有 2 個新 commit，已達時間門檻。');
    expect(parseBaselineMarker(forcedAge)).toBeNull();
  });
});

describe('resolveAuditBaseline', () => {
  it('returns the authorized closed issue baseline or falls back to a workflow file initial baseline', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xr-audit-workflow-'));
    tempDirs.push(dir);
    const workflowPath = path.join(dir, 'code-audit-reminder.yml');
    await writeFile(workflowPath, [
      'env:',
      `  INITIAL_AUDIT_COMMIT: '${SHA_OLDER}'`,
      "  INITIAL_AUDIT_DATE: '2026-11-15'",
    ].join('\n'));

    const fromIssue = resolveAuditBaseline({
      env: { GITHUB_REPOSITORY: 'derektu/xr-collector' },
      workflowPath,
      listClosedIssues: () => [
        {
          number: 492,
          url: 'https://github.com/derektu/xr-collector/issues/492',
          closedAt: '2026-12-19T10:00:00Z',
          comments: [
            {
              body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-19 -->`,
              createdAt: '2026-12-19T09:00:00Z',
              authorAssociation: 'OWNER',
            },
          ],
        },
      ],
      warn: () => undefined,
    });
    expect(fromIssue).toEqual({
      baseline: { commit: SHA_NEWER, date: '2026-12-19' },
      source: 'issue',
      issueNumber: 492,
      issueUrl: 'https://github.com/derektu/xr-collector/issues/492',
      closedIssueCount: 1,
    });

    const fromWorkflow = resolveAuditBaseline({
      env: { GITHUB_REPOSITORY: 'derektu/xr-collector' },
      workflowPath,
      listClosedIssues: () => [],
      warn: () => undefined,
    });
    expect(fromWorkflow).toEqual({
      baseline: { commit: SHA_OLDER, date: '2026-11-15' },
      source: 'workflow',
      issueNumber: null,
      issueUrl: null,
      closedIssueCount: 0,
    });
  });
});

describe('runAuditReminder', () => {
  it('skips creating an issue when below threshold and not forced', () => {
    let createdCount = 0;
    let boardCalls = 0;
    const result = runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-10T01:00:00Z'),
      listIssues: () => [],
      isAncestor: () => true,
      listSrcCommits: () => ['c1', 'c2', 'c3'],
      ensureLabel: () => { throw new Error('should not ensure label'); },
      createIssue: () => { createdCount += 1; return { number: 1, url: 'https://example/1' }; },
      commentIssue: () => { throw new Error('should not comment'); },
      ensureBoard: () => { boardCalls += 1; return { projectTitle: 'XR Collector', status: 'Todo', action: 'added' }; },
      log: () => undefined,
      warn: () => undefined,
    });

    expect(result.action).toBe('skipped');
    expect(createdCount).toBe(0);
    expect(boardCalls).toBe(0);
  });

  it('opens an issue and places it on the board as Todo when due and no open issue exists', () => {
    const created: Array<{ title: string; label: string; body: string }> = [];
    const boardArgs: Array<{ number: number; projectNumber: number }> = [];
    const result = runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-15T01:00:00Z'),
      listIssues: () => [],
      isAncestor: () => true,
      listSrcCommits: () => Array.from({ length: 15 }, (_, index) => `commit ${index + 1}`),
      ensureLabel: () => undefined,
      createIssue: (input) => {
        created.push(input);
        return { number: 501, url: 'https://github.com/derektu/xr-collector/issues/501' };
      },
      commentIssue: () => { throw new Error('should not comment on board success'); },
      ensureBoard: (number, options) => {
        boardArgs.push({ number, projectNumber: options.projectNumber });
        return { projectTitle: 'XR Collector', status: 'Todo', action: 'added' };
      },
      log: () => undefined,
      warn: () => undefined,
    });

    expect(result).toMatchObject({
      action: 'opened',
      issueNumber: 501,
      board: { projectTitle: 'XR Collector', status: 'Todo', action: 'added' },
    });
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe('程式碼巡檢：2026-12-15');
    expect(created[0]?.body).toContain('已達 commit 門檻');
    expect(boardArgs).toEqual([{ number: 501, projectNumber: 3 }]);
  });

  it('comments on board failure during creation and repairs board linkage on rerun without creating a duplicate issue', () => {
    const openIssues: Array<{ number: number; url: string }> = [];
    const comments: Array<{ number: number; body: string }> = [];
    const warnings: string[] = [];
    let shouldFailBoard = true;

    const runOnce = () => runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-20T01:00:00Z'),
      listIssues: ({ state }) => (state === 'open' ? openIssues : []),
      isAncestor: () => true,
      listSrcCommits: () => Array.from({ length: 16 }, (_, index) => `change ${index + 1}`),
      ensureLabel: () => undefined,
      createIssue: () => {
        const issue = { number: 502, url: 'https://github.com/derektu/xr-collector/issues/502' };
        openIssues.push(issue);
        return issue;
      },
      commentIssue: (input) => { comments.push({ number: input.number, body: input.body }); },
      ensureBoard: () => {
        if (shouldFailBoard) throw new Error('temporary GraphQL outage');
        return { projectTitle: 'XR Collector', status: 'Todo', action: 'added' };
      },
      log: () => undefined,
      warn: (message) => { warnings.push(message); },
    });

    const first = runOnce();
    expect(first).toMatchObject({ action: 'opened', issueNumber: 502, board: null, boardError: 'temporary GraphQL outage' });
    expect(openIssues).toHaveLength(1);
    expect(comments).toEqual([{ number: 502, body: 'issue 已建立，看板設定尚未完成：temporary GraphQL outage' }]);
    expect(warnings[0]).toContain('temporary GraphQL outage');

    shouldFailBoard = false;
    const second = runOnce();
    expect(second).toMatchObject({
      action: 'existing_open',
      issueNumber: 502,
      board: { projectTitle: 'XR Collector', status: 'Todo', action: 'added' },
    });
    expect(openIssues).toHaveLength(1);
  });

  it('preserves In Progress status on an existing open issue without regressing it to Todo', () => {
    const mutations: string[] = [];
    const fakeRunGraphql = (query: string): unknown => {
      if (query.includes('projectV2(number:')) {
        return {
          user: {
            projectV2: {
              id: 'PVT_3',
              title: 'XR Collector',
              status: { id: 'FIELD_STATUS', options: [{ id: 'OPT_TODO', name: 'Todo' }] },
            },
          },
        };
      }
      if (query.includes('projectItems(first: 20')) {
        return {
          repository: {
            issue: {
              id: 'ISSUE_503',
              projectItems: {
                nodes: [{ id: 'ITEM_503', project: { id: 'PVT_3', title: 'XR Collector' }, status: { name: 'In Progress' } }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      mutations.push(query);
      throw new Error('should not mutate an In Progress board item');
    };

    const result = runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-20T01:00:00Z'),
      listIssues: ({ state }) => (state === 'open' ? [{ number: 503, url: 'https://github.com/derektu/xr-collector/issues/503' }] : []),
      isAncestor: () => true,
      listSrcCommits: () => { throw new Error('should not list commits when open issue exists'); },
      createIssue: () => { throw new Error('should not create a duplicate issue'); },
      ensureBoard: (number, options) => ensureIssueOnBoard(number, { ...options, runGraphql: fakeRunGraphql }),
      log: () => undefined,
      warn: () => undefined,
    });

    expect(result).toMatchObject({
      action: 'existing_open',
      issueNumber: 503,
      board: { projectTitle: 'XR Collector', status: 'In Progress', action: 'preserved' },
    });
    expect(mutations).toEqual([]);
  });

  it('opens a forced issue below threshold with accurate forced wording and uses the latest authorized closed baseline', () => {
    let capturedBaselineCommit = '';
    let capturedBody = '';
    const result = runAuditReminder({
      env: baseEnv({ FORCE_OPEN: 'true' }),
      now: () => new Date('2026-12-21T01:00:00Z'),
      listIssues: ({ state }) => (state === 'closed'
        ? [{
          number: 490,
          url: 'https://github.com/derektu/xr-collector/issues/490',
          closedAt: '2026-12-18T12:00:00Z',
          body: '',
          comments: [
            {
              body: `<!-- code-audit-baseline: commit=${SHA_NEWER} date=2026-12-18 -->`,
              createdAt: '2026-12-18T00:00:00Z',
              authorAssociation: 'OWNER',
            },
            {
              body: `<!-- code-audit-baseline: commit=${SHA_FORGED} date=2026-12-18 -->`,
              createdAt: '2026-12-18T06:00:00Z',
              authorAssociation: 'NONE',
            },
          ],
        }]
        : []),
      isAncestor: (commit) => commit === SHA_NEWER,
      listSrcCommits: (baselineCommit) => {
        capturedBaselineCommit = baselineCommit;
        return ['refactor: small cleanup'];
      },
      ensureLabel: () => undefined,
      createIssue: ({ body }) => {
        capturedBody = body;
        return { number: 504, url: 'https://github.com/derektu/xr-collector/issues/504' };
      },
      ensureBoard: () => ({ projectTitle: 'XR Collector', status: 'Todo', action: 'added' }),
      log: () => undefined,
      warn: () => undefined,
    });

    expect(result).toMatchObject({ action: 'opened', issueNumber: 504, forced: true });
    expect(capturedBaselineCommit).toBe(SHA_NEWER);
    expect(capturedBody).toContain('手動觸發巡檢（目前未達自動門檻：累積 1 個 `src/` commit、距上次巡檢 3 天）');
    expect(capturedBody).toContain('[#490](https://github.com/derektu/xr-collector/issues/490)');
  });

  it('rejects non-ancestor baseline commits, invalid dates, invalid threshold env values, and dates >1 day in the future while tolerating <=1 day skew', () => {
    expect(() => runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-10T01:00:00Z'),
      listIssues: () => [],
      isAncestor: () => false,
      createIssue: () => { throw new Error('must not open issue'); },
      log: () => undefined,
      warn: () => undefined,
    })).toThrow(`Baseline commit ${SHA_INITIAL} (initial) is not an ancestor of HEAD`);

    expect(() => runAuditReminder({
      env: baseEnv({ INITIAL_AUDIT_DATE: '2026-02-30' }),
      now: () => new Date('2026-12-10T01:00:00Z'),
      listIssues: () => [],
      isAncestor: () => true,
      createIssue: () => { throw new Error('must not open issue'); },
      log: () => undefined,
      warn: () => undefined,
    })).toThrow('Invalid baseline date (initial): 2026-02-30');

    for (const key of ['MIN_SRC_COMMITS', 'MAX_DAYS_BETWEEN_AUDITS']) {
      for (const invalid of ['NaN', '-1', '0', '1.5']) {
        expect(() => runAuditReminder({
          env: baseEnv({ [key]: invalid }),
          now: () => new Date('2026-12-10T01:00:00Z'),
          listIssues: () => [],
          isAncestor: () => true,
          log: () => undefined,
          warn: () => undefined,
        })).toThrow(`${key} must be a positive integer, got: ${invalid}`);
      }
    }

    expect(() => runAuditReminder({
      env: baseEnv({ INITIAL_AUDIT_DATE: '2026-12-23' }),
      now: () => new Date('2026-12-21T01:00:00Z'),
      listIssues: () => [],
      isAncestor: () => true,
      log: () => undefined,
      warn: () => undefined,
    })).toThrow('Baseline date 2026-12-23 (initial) is more than 1 day in the future relative to 2026-12-21');

    for (const allowedDate of ['2026-12-21', '2026-12-22']) {
      const skipped = runAuditReminder({
        env: baseEnv({ INITIAL_AUDIT_DATE: allowedDate }),
        now: () => new Date('2026-12-21T01:00:00Z'),
        listIssues: () => [],
        isAncestor: () => true,
        listSrcCommits: () => ['change'],
        log: () => undefined,
        warn: () => undefined,
      });
      expect(skipped).toMatchObject({ action: 'skipped', daysSinceLastAudit: 0 });
    }
  });
});
