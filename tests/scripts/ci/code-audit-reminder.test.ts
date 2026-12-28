// Guards the developer, not the user: broken, the weekly code-audit reminder misreads audit
// baseline tags, misses fallback config, duplicates open audit issues, or ignores thresholds.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateAuditDue,
  findLatestTagBaseline,
  parseAuditTag,
  resolveAuditBaseline,
  runAuditReminder,
} from '../../../scripts/ci/code-audit-reminder.mjs';

const SHA_INITIAL = '07e8be2ab6bbeb4930c90117a2af6e2e25aa5f7c';
const SHA_OLDER = '1111111111111111111111111111111111111111';
const SHA_NEWER = '2222222222222222222222222222222222222222';

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GITHUB_REPOSITORY: 'derektu/xr-collector',
    INITIAL_AUDIT_COMMIT: SHA_INITIAL,
    INITIAL_AUDIT_DATE: '2026-12-01',
    MIN_SRC_COMMITS: '15',
    MAX_DAYS_BETWEEN_AUDITS: '30',
    FORCE_OPEN: 'false',
    ...overrides,
  };
}

describe('parseAuditTag and findLatestTagBaseline', () => {
  it('picks the latest valid audit/code/<YYYY-MM-DD> tag and ignores malformed names, impossible dates, or short SHAs', () => {
    expect(parseAuditTag('audit/code/2026-12-21')).toEqual({ tag: 'audit/code/2026-12-21', date: '2026-12-21' });
    expect(parseAuditTag('audit/code/2026-02-30')).toBeNull();
    expect(parseAuditTag('v0.1.0')).toBeNull();

    expect(findLatestTagBaseline([
      { tag: 'audit/code/2026-12-10', commit: SHA_OLDER },
      { tag: 'audit/code/2026-12-21', commit: SHA_NEWER },
      { tag: 'audit/code/2026-12-32', commit: SHA_INITIAL },
      { tag: 'audit/code/2026-12-25', commit: 'shortsha' },
      { tag: 'audit/other/2026-12-30', commit: SHA_INITIAL },
    ])).toEqual({
      commit: SHA_NEWER,
      date: '2026-12-21',
      source: 'tag',
      tag: 'audit/code/2026-12-21',
    });

    expect(findLatestTagBaseline([])).toBeNull();
  });
});

describe('resolveAuditBaseline', () => {
  it('resolves baseline in priority order: tag -> env -> workflow -> none', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xr-audit-baseline-'));
    tempDirs.push(dir);
    const workflowPath = path.join(dir, 'code-audit-reminder.yml');
    await writeFile(workflowPath, [
      `INITIAL_AUDIT_COMMIT: '${SHA_INITIAL}'`,
      "INITIAL_AUDIT_DATE: '2026-12-21'",
    ].join('\n'));

    expect(resolveAuditBaseline({
      env: { INITIAL_AUDIT_COMMIT: SHA_OLDER, INITIAL_AUDIT_DATE: '2026-12-10' },
      workflowPath,
      listAuditTags: () => [{ tag: 'audit/code/2026-12-28', commit: SHA_NEWER }],
    })).toEqual({
      baseline: { commit: SHA_NEWER, date: '2026-12-28' },
      source: 'tag',
      tag: 'audit/code/2026-12-28',
    });

    expect(resolveAuditBaseline({
      env: { INITIAL_AUDIT_COMMIT: SHA_OLDER, INITIAL_AUDIT_DATE: '2026-12-10' },
      workflowPath,
      listAuditTags: () => [],
    })).toEqual({
      baseline: { commit: SHA_OLDER, date: '2026-12-10' },
      source: 'env',
      tag: null,
    });

    expect(resolveAuditBaseline({
      env: {},
      workflowPath,
      listAuditTags: () => [],
    })).toEqual({
      baseline: { commit: SHA_INITIAL, date: '2026-12-21' },
      source: 'workflow',
      tag: null,
    });

    expect(resolveAuditBaseline({
      env: {},
      workflowPath: path.join(dir, 'missing.yml'),
      listAuditTags: () => [],
    })).toEqual({
      baseline: null,
      source: 'none',
      tag: null,
    });
  });
});

describe('evaluateAuditDue', () => {
  it('requires at least one src/ commit and triggers on commit count or elapsed days', () => {
    expect(evaluateAuditDue({ srcCommits: 0, daysSinceLastAudit: 60, minSrcCommits: 15, maxDaysBetweenAudits: 30 }))
      .toEqual({ due: false, reason: 'no_src_changes' });
    expect(evaluateAuditDue({ srcCommits: 15, daysSinceLastAudit: 3, minSrcCommits: 15, maxDaysBetweenAudits: 30 }))
      .toEqual({ due: true, reason: 'commit_threshold' });
    expect(evaluateAuditDue({ srcCommits: 1, daysSinceLastAudit: 30, minSrcCommits: 15, maxDaysBetweenAudits: 30 }))
      .toEqual({ due: true, reason: 'age_threshold' });
    expect(evaluateAuditDue({ srcCommits: 14, daysSinceLastAudit: 29, minSrcCommits: 15, maxDaysBetweenAudits: 30 }))
      .toEqual({ due: false, reason: 'below_threshold' });
  });
});

describe('runAuditReminder', () => {
  it('does not open a duplicate when an open code-audit issue already exists', () => {
    let created = false;
    const result = runAuditReminder({
      env: baseEnv({ FORCE_OPEN: 'true' }),
      now: () => new Date('2026-12-28T01:00:00Z'),
      listAuditTags: () => [{ tag: 'audit/code/2026-12-21', commit: SHA_NEWER }],
      listOpenIssues: () => [{ number: 520, url: 'https://github.com/derektu/xr-collector/issues/520' }],
      createIssue: () => {
        created = true;
        return { number: 999, url: 'https://github.com/derektu/xr-collector/issues/999' };
      },
      isAncestor: () => true,
      listSrcCommits: () => ['feat: a'],
      log: () => undefined,
    });

    expect(result).toMatchObject({ action: 'existing_open', issueNumber: 520 });
    expect(created).toBe(false);
  });

  it('skips below thresholds and opens a new issue with tag baseline when threshold or FORCE_OPEN is met', () => {
    const skipped = runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-25T01:00:00Z'),
      listAuditTags: () => [{ tag: 'audit/code/2026-12-21', commit: SHA_NEWER }],
      listOpenIssues: () => [],
      isAncestor: () => true,
      listSrcCommits: () => ['feat: a', 'feat: b'],
      log: () => undefined,
    });
    expect(skipped).toMatchObject({ action: 'skipped', verdict: { due: false, reason: 'below_threshold' } });

    const createdIssues: Array<{ title: string; label: string; body: string }> = [];
    const opened = runAuditReminder({
      env: baseEnv({ MIN_SRC_COMMITS: '2' }),
      now: () => new Date('2026-12-28T01:00:00Z'),
      listAuditTags: () => [{ tag: 'audit/code/2026-12-21', commit: SHA_NEWER }],
      listOpenIssues: () => [],
      ensureLabel: () => undefined,
      createIssue: (input) => {
        createdIssues.push(input);
        return { number: 561, url: 'https://github.com/derektu/xr-collector/issues/561' };
      },
      isAncestor: () => true,
      listSrcCommits: () => ['feat: one', 'fix: two'],
      log: () => undefined,
    });

    expect(opened).toMatchObject({
      action: 'opened',
      issueNumber: 561,
      baseline: { commit: SHA_NEWER, date: '2026-12-21', source: 'tag', tag: 'audit/code/2026-12-21' },
    });
    expect(createdIssues).toHaveLength(1);
    expect(createdIssues[0]?.label).toBe('code-audit');
    expect(createdIssues[0]?.body).toContain(SHA_NEWER);
    expect(createdIssues[0]?.body).toContain('audit/code/2026-12-21');
    expect(createdIssues[0]?.body).toContain('git tag audit/code/<YYYY-MM-DD>');

    const forcedFallback = runAuditReminder({
      env: baseEnv({ FORCE_OPEN: 'true' }),
      now: () => new Date('2026-12-05T01:00:00Z'),
      listAuditTags: () => [],
      listOpenIssues: () => [],
      ensureLabel: () => undefined,
      createIssue: () => ({ number: 562, url: 'https://github.com/derektu/xr-collector/issues/562' }),
      isAncestor: () => true,
      listSrcCommits: () => [],
      log: () => undefined,
    });
    expect(forcedFallback).toMatchObject({
      action: 'opened',
      issueNumber: 562,
      forced: true,
      baseline: { commit: SHA_INITIAL, date: '2026-12-01', source: 'env', tag: null },
    });
  });

  it('rejects non-ancestor baseline commits and future baseline dates', () => {
    expect(() => runAuditReminder({
      env: baseEnv(),
      now: () => new Date('2026-12-28T01:00:00Z'),
      listAuditTags: () => [],
      isAncestor: () => false,
    })).toThrow(/not an ancestor/u);

    expect(() => runAuditReminder({
      env: baseEnv({ INITIAL_AUDIT_DATE: '2027-01-05' }),
      now: () => new Date('2026-12-28T01:00:00Z'),
      listAuditTags: () => [],
      isAncestor: () => true,
    })).toThrow(/in the future/u);
  });
});
