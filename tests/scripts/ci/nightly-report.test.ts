// Guards the developer, not the user: broken, local nightly runs fail to open or comment on the
// nightly issue, leak raw host error text into public issues, drop recovery comments, or crash on
// unreadable results.json files.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runNightlyReport } from '../../../scripts/ci/nightly-report.mjs';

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
  createdUrl?: string;
};

function createFakeGh(state: FakeGhState) {
  const calls: string[][] = [];
  const runGh = (args: string[]): string => {
    calls.push(args);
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

function bodyOfIssueCall(calls: string[][], action: 'create' | 'comment'): string {
  const call = calls.find((args) => args[0] === 'issue' && args[1] === action);
  if (!call) throw new Error(`Expected gh issue ${action} call`);
  const body = call[call.indexOf('--body') + 1];
  if (body === undefined) throw new Error(`Missing --body in gh issue ${action} call`);
  return body;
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

function localEnv(jobsFile: string, resultsDir?: string) {
  return {
    GITHUB_REPOSITORY: 'derektu/xr-collector',
    REF_NAME: 'main',
    SHA: '9876543210abcdef9876543210abcdef98765432',
    JOBS_FILE: jobsFile,
    ...(resultsDir ? { RESULTS_DIR: resultsDir } : {}),
    HOST_LABEL: 'win32-x64 (local)',
    LOG_PATH: '.local/nightly-logs/20261228-030000.log',
    EVIDENCE_DIR: '.local/nightly-logs/20261228-030000/evidence',
  };
}

describe('runNightlyReport', () => {
  it('opens a failure issue from JOBS_FILE with relative paths, unreadable JSON marker, and no raw host errors', () => {
    const dir = makeTempDir('xr-nightly-open-');
    const resultsDir = path.join(dir, 'evidence');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFlowResults(resultsDir);
    writeFileSync(jobsFile, JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 120 },
        { name: 'Desktop flows (win32-x64)', conclusion: 'skipped', durationSeconds: 0 },
        { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 245.4, log: 'http://10.0.0.5:4873/private' },
      ],
    }));

    const fake = createFakeGh({ openIssues: [], createdUrl: 'https://github.com/derektu/xr-collector/issues/720' });
    const outcome = runNightlyReport({
      env: localEnv(jobsFile, resultsDir),
      runGh: fake.runGh,
    });

    expect(outcome).toEqual({ outcome: 'failed', issueNumber: 720, action: 'opened' });
    const body = bodyOfIssueCall(fake.calls, 'create');
    expect(body).toContain('Web flows (win32-x64)：failure（245s）');
    expect(body).toContain('OB-1 ob.fail');
    expect(body).toContain('results.json 無法解析');
    expect(body).toContain('.local/nightly-logs/20261228-030000.log');
    expect(body).toContain('.local/nightly-logs/20261228-030000/evidence');
    expect(body).not.toContain('Verify (win32-x64)');
    expect(body).not.toContain('Desktop flows (win32-x64)');
    expect(body).not.toContain('ob.ok');
    expect(body).not.toContain('private-user');
    expect(body).not.toContain('secret.txt');
    expect(body).not.toContain('10.0.0.5');
  });

  it('comments on an existing open issue without opening a duplicate or leaking raw error text', () => {
    const dir = makeTempDir('xr-nightly-comment-');
    const resultsDir = path.join(dir, 'evidence');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFlowResults(resultsDir);
    writeFileSync(jobsFile, JSON.stringify({
      jobs: [
        { name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 120 },
        { name: 'Web flows (win32-x64)', conclusion: 'failure', durationSeconds: 180.2, log: 'http://10.0.0.5:4873/private' },
      ],
    }));

    const fake = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
    });

    expect(runNightlyReport({ env: localEnv(jobsFile, resultsDir), runGh: fake.runGh }))
      .toEqual({ outcome: 'failed', issueNumber: 512, action: 'commented_failure' });
    expect(fake.calls.some((call) => call[0] === 'issue' && call[1] === 'create')).toBe(false);
    const body = bodyOfIssueCall(fake.calls, 'comment');
    expect(body).toContain('Web flows (win32-x64)：failure（180s）');
    expect(body).toContain('OB-1 ob.fail');
    expect(body).toContain('results.json 無法解析');
    expect(body).toContain('.local/nightly-logs/20261228-030000.log');
    expect(body).not.toContain('private-user');
    expect(body).not.toContain('secret.txt');
    expect(body).not.toContain('10.0.0.5');
  });

  it('comments recovery when passing with an open issue and stays silent when none is open', () => {
    const dir = makeTempDir('xr-nightly-pass-');
    const jobsFile = path.join(dir, 'jobs.json');
    writeFileSync(jobsFile, JSON.stringify({
      jobs: [{ name: 'Verify (win32-x64)', conclusion: 'success', durationSeconds: 120 }],
    }));

    const withOpen = createFakeGh({
      openIssues: [{ number: 512, url: 'https://github.com/derektu/xr-collector/issues/512' }],
    });
    expect(runNightlyReport({ env: localEnv(jobsFile), runGh: withOpen.runGh }))
      .toEqual({ outcome: 'passed', issueNumber: 512, action: 'commented_pass' });
    expect(bodyOfIssueCall(withOpen.calls, 'comment')).toContain('Nightly（win32-x64 (local)）在 `main`（9876543）通過');

    const withoutOpen = createFakeGh({ openIssues: [] });
    expect(runNightlyReport({ env: localEnv(jobsFile), runGh: withoutOpen.runGh }))
      .toEqual({ outcome: 'passed', issueNumber: null, action: 'none' });
    expect(withoutOpen.calls.some((call) => call[0] === 'issue' && (call[1] === 'comment' || call[1] === 'create'))).toBe(false);
  });
});
