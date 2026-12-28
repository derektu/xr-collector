// Guards the developer, not the user: broken, GitHub Actions or local Windows nightly runs fail to
// open or comment on the nightly issue, leak raw host error text into public issues, drop recovery
// comments, or crash on unreadable results.json files.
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
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(state.openIssues);
    if (args[0] === 'label' && args[1] === 'create') return '';
    if (args[0] === 'issue' && args[1] === 'create') {
      return `${state.createdUrl ?? 'https://github.com/derektu/xr-collector/issues/701'}\n`;
    }
    if (args[0] === 'issue' && args[1] === 'comment') return '';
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
    error: 'Command failed: C:\\Users\\private-user\\work\\vite.js',
    results: [{
      id: 'OB-1',
      pass: false,
      checks: [
        { id: 'ob.ok', ok: true, text: 'passed check' },
        { id: 'ob.fail', ok: false, text: 'failed at C:\\Users\\private-user\\secret.txt' },
      ],
    }],
  }));
  writeFileSync(path.join(corruptDir, 'results.json'), '{not-valid-json');
}

describe('failedResults and failedJobsFromFile', () => {
  it('collects failing check IDs and unreadable results.json while omitting raw error text', () => {
    const dir = makeTempDir('xr-nightly-results-');
    writeFlowResults(dir);

    expect(failedResults(dir)).toEqual([
      { file: 'desktop/tray/results.json', unreadable: true, checkIds: [] },
      { file: 'web/onboarding/results.json', flow: 'onboarding', checkIds: ['OB-1 ob.fail'] },
    ]);
    expect(failedResults(path.join(dir, 'does-not-exist'))).toEqual([]);
  });

  it('filters out success and skipped stages, strips raw log text, and rejects empty files', () => {
    const dir = makeTempDir('xr-nightly-jobs-');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFileSync(jobsFile, `\uFEFF${JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 95 },
        { name: 'Desktop flows (win32-x64)', conclusion: 'skipped' },
        { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 184.6, log: 'secret stack' },
      ],
    })}`);

    expect(failedJobsFromFile(jobsFile)).toEqual([
      { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 184.6 },
    ]);

    const emptyFile = path.join(dir, 'empty.json');
    writeFileSync(emptyFile, JSON.stringify({ jobs: [] }));
    expect(() => failedJobsFromFile(emptyFile)).toThrow(/contains no jobs/u);
  });
});

describe('runNightlyReport', () => {
  const actionsEnv = (resultsDir: string) => ({
    GITHUB_REPOSITORY: 'derektu/xr-collector',
    RUN_ID: '123456',
    RUN_URL: 'https://github.com/derektu/xr-collector/actions/runs/123456',
    REF_NAME: 'main',
    SHA: 'abcdef1234567890abcdef1234567890abcdef12',
    RESULTS_DIR: resultsDir,
  });

  it('opens a conservative issue in Actions mode without leaking raw error text, comments on open issues, and reports recovery', () => {
    const resultsDir = makeTempDir('xr-nightly-actions-');
    writeFlowResults(resultsDir);

    const opened = createFakeGh({
      openIssues: [],
      actionsJobs: [
        { name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' },
        { name: 'Web flows (darwin-arm64)', status: 'completed', conclusion: 'failure', html_url: 'https://example.test/2' },
      ],
      createdUrl: 'https://github.com/derektu/xr-collector/issues/710',
    });
    expect(runNightlyReport({
      env: actionsEnv(resultsDir),
      runGh: opened.runGh,
      now: () => new Date('2026-12-28T02:00:00.000Z'),
      log: () => undefined,
    })).toEqual({ outcome: 'failed', issueNumber: 710, action: 'opened' });

    const createCall = opened.calls.find((call) => call[0] === 'issue' && call[1] === 'create');
    const body = createCall![createCall!.indexOf('--body') + 1]!;
    expect(body).toContain('Web flows (darwin-arm64)');
    expect(body).toContain('https://example.test/2');
    expect(body).toContain('OB-1 ob.fail');
    expect(body).not.toContain('private-user');
    expect(body).not.toContain('secret.txt');

    const commented = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'failure', html_url: 'https://example.test/3' }],
    });
    expect(runNightlyReport({ env: actionsEnv(resultsDir), runGh: commented.runGh, log: () => undefined }))
      .toEqual({ outcome: 'failed', issueNumber: 512, action: 'commented_failure' });

    const passWithOpen = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' }],
    });
    expect(runNightlyReport({ env: actionsEnv(resultsDir), runGh: passWithOpen.runGh, log: () => undefined }))
      .toEqual({ outcome: 'passed', issueNumber: 512, action: 'commented_pass' });

    const passNoOpen = createFakeGh({
      openIssues: [],
      actionsJobs: [{ name: 'Verify (win32-x64)', status: 'completed', conclusion: 'success', html_url: 'https://example.test/1' }],
    });
    expect(runNightlyReport({ env: actionsEnv(resultsDir), runGh: passNoOpen.runGh, log: () => undefined }))
      .toEqual({ outcome: 'passed', issueNumber: null, action: 'none' });
  });

  it('opens and updates local JOBS_FILE reports with relative log/evidence paths and no raw host errors', () => {
    const dir = makeTempDir('xr-nightly-local-');
    const resultsDir = path.join(dir, 'evidence');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFlowResults(resultsDir);
    writeFileSync(jobsFile, JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 120 },
        { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 245.4, log: 'http://10.0.0.5:4873/private' },
      ],
    }));

    const fake = createFakeGh({ openIssues: [], createdUrl: 'https://github.com/derektu/xr-collector/issues/720' });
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
      },
      runGh: fake.runGh,
      now: () => new Date('2026-12-28T03:00:00.000Z'),
      log: () => undefined,
    });

    expect(outcome).toEqual({ outcome: 'failed', issueNumber: 720, action: 'opened' });
    const createCall = fake.calls.find((call) => call[0] === 'issue' && call[1] === 'create');
    const body = createCall![createCall!.indexOf('--body') + 1]!;
    expect(body).toContain('win32-x64 (local)');
    expect(body).toContain('Web flows (win32-x64)');
    expect(body).toContain('OB-1 ob.fail');
    expect(body).toContain('.local/nightly-logs/20261228-030000.log');
    expect(body).toContain('.local/nightly-logs/20261228-030000/evidence');
    expect(body).not.toContain('private-user');
    expect(body).not.toContain('10.0.0.5');
  });
});
