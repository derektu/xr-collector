// Guards the developer, not the user: broken, GitHub Actions or local Windows nightly runs fail to
// open or comment on the nightly issue, miss Project #3 board sync, drop recovery comments, or crash
// on unreadable results.json files.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { failedJobsFromFile, failedResults, runNightlyReport } from '../../../scripts/ci/nightly-report.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type FakeGhState = {
  openIssues: Array<{ number: number; url: string }>;
  actionsJobs?: Array<{ name: string; status: string; conclusion: string; html_url: string }>;
  createdUrl?: string;
};

function createFakeGh(state: FakeGhState) {
  const calls: string[][] = [];
  const runGh = (args: string[]): string => {
    calls.push(args);
    if (args[0] === 'api' && args[1]?.includes('/actions/runs/')) {
      return JSON.stringify({ jobs: state.actionsJobs ?? [] });
    }
    if (args[0] === 'issue' && args[1] === 'list') {
      return JSON.stringify(state.openIssues);
    }
    if (args[0] === 'label' && args[1] === 'create') {
      return '';
    }
    if (args[0] === 'issue' && args[1] === 'create') {
      return `${state.createdUrl ?? 'https://github.com/derektu/xr-collector/issues/701'}\n`;
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      return '';
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };
  return { runGh, calls };
}

function writeFlowResults(resultsDir: string): void {
  const passingDir = path.join(resultsDir, 'web', 'core-journey');
  const failingDir = path.join(resultsDir, 'web', 'onboarding');
  const corruptDir = path.join(resultsDir, 'desktop', 'tray');
  mkdirSync(passingDir, { recursive: true });
  mkdirSync(failingDir, { recursive: true });
  mkdirSync(corruptDir, { recursive: true });

  writeFileSync(path.join(passingDir, 'results.json'), JSON.stringify({
    flow: 'core-journey',
    passed: true,
    results: [{ id: 'CJ-1', pass: true, checks: [{ id: 'cj.ok', ok: true, text: 'ok' }] }],
  }));
  writeFileSync(path.join(failingDir, 'results.json'), JSON.stringify({
    flow: 'onboarding',
    passed: false,
    error: 'first line\nsecond line',
    results: [{
      id: 'OB-1',
      pass: false,
      checks: [
        { id: 'ob.ok', ok: true, text: 'passed check' },
        { id: 'ob.fail', ok: false, text: 'vault status mismatch' },
      ],
    }],
  }));
  writeFileSync(path.join(corruptDir, 'results.json'), '{not-valid-json');
}

describe('failedResults', () => {
  it('returns failing flows and unreadable results.json entries while skipping passing runs', () => {
    const dir = makeTempDir('xr-nightly-results-');
    writeFlowResults(dir);

    expect(failedResults(dir)).toEqual([
      { file: 'desktop/tray/results.json', unreadable: true, checks: [], checkIds: [] },
      {
        file: 'web/onboarding/results.json',
        flow: 'onboarding',
        error: 'first line\nsecond line',
        checks: ['OB-1 ob.fail vault status mismatch'],
        checkIds: ['OB-1 ob.fail'],
      },
    ]);
    expect(failedResults(path.join(dir, 'does-not-exist'))).toEqual([]);
  });
});

describe('failedJobsFromFile', () => {
  it('filters out success and skipped stages, preserves duration and single-line log, and rejects empty files', () => {
    const dir = makeTempDir('xr-nightly-jobs-');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFileSync(jobsFile, `\uFEFF${JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 95 },
        { name: 'Desktop flows (win32-x64)', conclusion: 'skipped' },
        { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 184.6, log: 'exit code 1\nstack' },
      ],
    })}`);

    expect(failedJobsFromFile(jobsFile)).toEqual([
      { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 184.6, log: 'exit code 1\nstack' },
    ]);

    const emptyFile = path.join(dir, 'empty.json');
    writeFileSync(emptyFile, JSON.stringify({ jobs: [] }));
    expect(() => failedJobsFromFile(emptyFile)).toThrow(/contains no jobs/u);
  });
});

describe('runNightlyReport in GitHub Actions mode', () => {
  const baseActionsEnv = (resultsDir: string, overrides: Record<string, string | undefined> = {}) => ({
    GITHUB_REPOSITORY: 'derektu/xr-collector',
    RUN_ID: '123456',
    RUN_URL: 'https://github.com/derektu/xr-collector/actions/runs/123456',
    REF_NAME: 'main',
    SHA: 'abcdef1234567890abcdef1234567890abcdef12',
    RESULTS_DIR: resultsDir,
    PROJECT_TOKEN: 'project-secret',
    PROJECT_OWNER: 'derektu',
    PROJECT_NUMBER: '3',
    ...overrides,
  });

  it('opens a nightly issue and syncs Project #3 when jobs fail and no open issue exists', () => {
    const resultsDir = makeTempDir('xr-nightly-actions-open-');
    writeFlowResults(resultsDir);
    const fake = createFakeGh({
      openIssues: [],
      actionsJobs: [
        { name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' },
        { name: 'Web flows (darwin-arm64)', status: 'completed', conclusion: 'failure', html_url: 'https://example.test/2' },
      ],
      createdUrl: 'https://github.com/derektu/xr-collector/issues/710',
    });
    const boardCalls: Array<{ number: number; allowDefaultAuth: boolean | undefined }> = [];

    const outcome = runNightlyReport({
      env: baseActionsEnv(resultsDir),
      runGh: fake.runGh,
      ensureBoard: (number, opts) => {
        boardCalls.push({ number, allowDefaultAuth: opts?.allowDefaultAuth });
        return { projectTitle: 'XR Collector', status: 'Todo', action: 'added' };
      },
      now: () => new Date('2026-12-28T02:00:00.000Z'),
      log: () => undefined,
      warn: () => undefined,
    });

    expect(outcome).toEqual({ outcome: 'failed', issueNumber: 710, action: 'opened' });
    expect(boardCalls).toEqual([{ number: 710, allowDefaultAuth: false }]);
    const createCall = fake.calls.find((call) => call[0] === 'issue' && call[1] === 'create');
    expect(createCall).toBeDefined();
    const body = createCall![createCall!.indexOf('--body') + 1]!;
    expect(body).toContain('Nightly 在 `main`（abcdef1）失敗：https://github.com/derektu/xr-collector/actions/runs/123456');
    expect(body).toContain('- [Web flows (darwin-arm64)](https://example.test/2)：failure');
    expect(body).toContain('`desktop/tray/results.json`：results.json 無法解析');
    expect(body).toContain('`web/onboarding/results.json`（onboarding）');
    expect(body).toContain('OB-1 ob.fail vault status mismatch');
  });

  it('comments on an existing open issue and checks the board when PROJECT_TOKEN is set', () => {
    const resultsDir = makeTempDir('xr-nightly-actions-comment-');
    const fake = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
      actionsJobs: [
        { name: 'Verify (win32-x64)', status: 'completed', conclusion: 'failure', html_url: 'https://example.test/3' },
      ],
    });
    const boardCalls: number[] = [];

    const outcome = runNightlyReport({
      env: baseActionsEnv(resultsDir),
      runGh: fake.runGh,
      ensureBoard: (number) => {
        boardCalls.push(number);
        return { projectTitle: 'XR Collector', status: 'In Progress', action: 'preserved' };
      },
      log: () => undefined,
      warn: () => undefined,
    });

    expect(outcome).toEqual({ outcome: 'failed', issueNumber: 512, action: 'commented_failure' });
    expect(boardCalls).toEqual([512]);
    expect(fake.calls.some((call) => call[0] === 'issue' && call[1] === 'create')).toBe(false);
  });

  it('comments recovery when passing with an open issue and does nothing when no open issue exists', () => {
    const resultsDir = makeTempDir('xr-nightly-actions-pass-');
    const withOpen = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' }],
    });

    expect(runNightlyReport({
      env: baseActionsEnv(resultsDir),
      runGh: withOpen.runGh,
      log: () => undefined,
      warn: () => undefined,
    })).toEqual({ outcome: 'passed', issueNumber: 512, action: 'commented_pass' });
    const commentCall = withOpen.calls.find((call) => call[0] === 'issue' && call[1] === 'comment');
    expect(commentCall![commentCall!.indexOf('--body') + 1]).toBe(
      'Nightly 在 `main`（abcdef1）通過：https://github.com/derektu/xr-collector/actions/runs/123456',
    );

    const noOpen = createFakeGh({
      openIssues: [],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' }],
    });
    expect(runNightlyReport({
      env: baseActionsEnv(resultsDir),
      runGh: noOpen.runGh,
      log: () => undefined,
      warn: () => undefined,
    })).toEqual({ outcome: 'passed', issueNumber: null, action: 'none' });
    expect(noOpen.calls.filter((call) => call[1] === 'comment' || call[1] === 'create')).toEqual([]);
  });

  it('warns and comments on a new Actions issue when NIGHTLY_PROJECT_TOKEN is missing', () => {
    const resultsDir = makeTempDir('xr-nightly-actions-notoken-');
    const fake = createFakeGh({
      openIssues: [],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'failure', html_url: 'https://example.test/1' }],
      createdUrl: 'https://github.com/derektu/xr-collector/issues/711',
    });
    const warnings: string[] = [];

    runNightlyReport({
      env: baseActionsEnv(resultsDir, { PROJECT_TOKEN: undefined }),
      runGh: fake.runGh,
      log: () => undefined,
      warn: (line) => warnings.push(line),
    });

    const boardWarningComment = fake.calls.find((call) => call[0] === 'issue' && call[1] === 'comment');
    expect(boardWarningComment![boardWarningComment!.indexOf('--body') + 1]).toContain('the NIGHTLY_PROJECT_TOKEN secret is not set');
    expect(warnings[0]).toContain('NIGHTLY_PROJECT_TOKEN');
  });
});

describe('runNightlyReport in local JOBS_FILE mode', () => {
  it('opens an issue with host label and relative log/evidence paths while omitting raw host error text in local mode', () => {
    const dir = makeTempDir('xr-nightly-local-open-');
    const resultsDir = path.join(dir, 'evidence');
    const jobsFile = path.join(dir, 'jobs.json');
    const failingFlowDir = path.join(resultsDir, 'web', 'onboarding');
    mkdirSync(failingFlowDir, { recursive: true });
    writeFileSync(path.join(failingFlowDir, 'results.json'), JSON.stringify({
      flow: 'onboarding',
      passed: false,
      error: 'Command failed: C:\\Users\\private-user\\work\\vite.js',
      results: [{
        id: 'OB-1',
        pass: false,
        checks: [{ id: 'ob.fail', ok: false, text: 'failed at C:\\Users\\private-user\\secret.txt' }],
      }],
    }));
    writeFileSync(jobsFile, JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 120 },
        {
          name: 'Web flows (win32-x64)',
          conclusion: 'failure',
          durationSeconds: 245.4,
          log: 'Cannot remove item C:\\Users\\private-user\\release via http://10.0.0.5:4873',
        },
      ],
    }));

    const fake = createFakeGh({
      openIssues: [],
      createdUrl: 'https://github.com/derektu/xr-collector/issues/720',
    });
    const boardCalls: Array<{ number: number; allowDefaultAuth: boolean | undefined }> = [];

    const outcome = runNightlyReport({
      env: {
        GITHUB_REPOSITORY: 'derektu/xr-collector',
        REF_NAME: 'main',
        SHA: '9876543210abcdef9876543210abcdef98765432',
        JOBS_FILE: jobsFile,
        RESULTS_DIR: resultsDir,
        HOST_LABEL: 'win32-x64 (local)',
        LOG_PATH: '.local/nightly-logs/20261228-030000.log',
        EVIDENCE_DIR: '.local/nightly-logs/20261228-030000/evidence',
        PROJECT_OWNER: 'derektu',
        PROJECT_NUMBER: '3',
      },
      runGh: fake.runGh,
      ensureBoard: (number, opts) => {
        boardCalls.push({ number, allowDefaultAuth: opts?.allowDefaultAuth });
        return { projectTitle: 'XR Collector', status: 'Todo', action: 'added' };
      },
      now: () => new Date('2026-12-28T03:00:00.000Z'),
      log: () => undefined,
      warn: () => undefined,
    });

    expect(outcome).toEqual({ outcome: 'failed', issueNumber: 720, action: 'opened' });
    expect(boardCalls).toEqual([{ number: 720, allowDefaultAuth: true }]);
    const createCall = fake.calls.find((call) => call[0] === 'issue' && call[1] === 'create');
    const body = createCall![createCall!.indexOf('--body') + 1]!;
    expect(body).toContain('Nightly（win32-x64 (local)）在 `main`（9876543）失敗');
    expect(body).toContain('- Web flows (win32-x64)：failure（245s）');
    expect(body).toContain('`web/onboarding/results.json`（onboarding）');
    expect(body).toContain('  - OB-1 ob.fail');
    expect(body).toContain('.local/nightly-logs/20261228-030000.log');
    expect(body).toContain('.local/nightly-logs/20261228-030000/evidence');
    expect(body).not.toContain('private-user');
    expect(body).not.toContain('10.0.0.5');
    expect(body).not.toContain('Cannot remove item');
    expect(body).not.toContain('Command failed');
    expect(body).not.toContain('secret.txt');
  });

  it('comments on an existing open issue and verifies the board in local mode, and comments recovery on pass', () => {
    const dir = makeTempDir('xr-nightly-local-existing-');
    const jobsFail = path.join(dir, 'jobs-fail.json');
    const jobsPass = path.join(dir, 'jobs-pass.json');
    writeFileSync(jobsFail, JSON.stringify({ jobs: [{ name: 'Package and startup (win32-x64)', conclusion: 'failure', durationSeconds: 88 }] }));
    writeFileSync(jobsPass, JSON.stringify({ jobs: [{ name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 60 }] }));

    const baseLocalEnv = {
      GITHUB_REPOSITORY: 'derektu/xr-collector',
      REF_NAME: 'main',
      SHA: '9876543210abcdef9876543210abcdef98765432',
      HOST_LABEL: 'win32-x64 (local)',
      PROJECT_OWNER: 'derektu',
      PROJECT_NUMBER: '3',
    };

    const failGh = createFakeGh({ openIssues: [{ number: 720, url: 'https://github.com/derektu/xr-collector/issues/720' }] });
    const boardCalls: Array<{ number: number; allowDefaultAuth: boolean | undefined }> = [];
    expect(runNightlyReport({
      env: { ...baseLocalEnv, JOBS_FILE: jobsFail },
      runGh: failGh.runGh,
      ensureBoard: (number, opts) => {
        boardCalls.push({ number, allowDefaultAuth: opts?.allowDefaultAuth });
        return { projectTitle: 'XR Collector', status: 'Todo', action: 'preserved' };
      },
      log: () => undefined,
      warn: () => undefined,
    })).toEqual({ outcome: 'failed', issueNumber: 720, action: 'commented_failure' });
    expect(boardCalls).toEqual([{ number: 720, allowDefaultAuth: true }]);

    const passGh = createFakeGh({ openIssues: [{ number: 720, url: 'https://github.com/derektu/xr-collector/issues/720' }] });
    expect(runNightlyReport({
      env: { ...baseLocalEnv, JOBS_FILE: jobsPass },
      runGh: passGh.runGh,
      log: () => undefined,
      warn: () => undefined,
    })).toEqual({ outcome: 'passed', issueNumber: 720, action: 'commented_pass' });
    const passComment = passGh.calls.find((call) => call[0] === 'issue' && call[1] === 'comment');
    expect(passComment![passComment!.indexOf('--body') + 1]).toBe('Nightly（win32-x64 (local)）在 `main`（9876543）通過');
  });
});
