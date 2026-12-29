#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gh, requireEnv } from './gh.mjs';

const LABEL = 'nightly';

function failedJobsFromFile(file) {
  const jobs = JSON.parse(readFileSync(file, 'utf8'))?.jobs;
  if (!Array.isArray(jobs) || jobs.length === 0) {
    throw new Error(`JOBS_FILE ${file} contains no jobs`);
  }
  return jobs
    .filter((job) => !['success', 'skipped'].includes(job?.conclusion))
    .map((job) => ({
      name: String(job?.name ?? 'unknown'),
      conclusion: String(job?.conclusion ?? 'failure'),
      ...(typeof job?.durationSeconds === 'number' && Number.isFinite(job.durationSeconds)
        ? { durationSeconds: job.durationSeconds }
        : {}),
    }));
}

function failedResults(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((file) => path.basename(file) === 'results.json').sort()
    .flatMap((file) => {
      const normalized = file.replaceAll('\\', '/');
      let result;
      try { result = JSON.parse(readFileSync(path.join(dir, file), 'utf8')); } catch { return [{ file: normalized, unreadable: true, checkIds: [] }]; }
      if (result.passed) return [];
      const checkIds = (result.results ?? []).flatMap((scenario) => (scenario.checks ?? [])
        .filter((check) => !check.ok)
        .map((check) => `${scenario.id} ${check.id ?? ''}`.replace(/\s+/gu, ' ').trim()));
      return [{
        file: normalized,
        flow: result.flow ?? result.target?.kind ?? path.basename(path.dirname(file)),
        checkIds,
      }];
    });
}

function formatJobLine(job) {
  const duration = typeof job.durationSeconds === 'number' ? `（${Math.round(job.durationSeconds)}s）` : '';
  return `- ${job.name}：${job.conclusion}${duration}`;
}

function formatFailureBody({ refName, sha, hostLabel, logPath, evidenceDir, jobs, results }) {
  const shortSha = sha.slice(0, 7);
  const label = hostLabel ?? 'local';
  const lines = [
    `Nightly（${label}）在 \`${refName}\`（${shortSha}）失敗`,
    '',
    '**失敗的 job**',
    '',
    ...jobs.map(formatJobLine),
  ];
  if (results.length) {
    lines.push('', '**失敗的流程**', '');
    for (const result of results) {
      const flowLabel = result.flow ? `（${result.flow}）` : '';
      lines.push(`- \`${result.file}\`${flowLabel}${result.unreadable ? '：results.json 無法解析' : ''}`);
      for (const checkId of (result.checkIds ?? []).slice(0, 10)) lines.push(`  - ${checkId}`);
    }
  }
  const location = `完整紀錄在 \`${label}\`${logPath ? ` 的 \`${logPath}\`` : ''}${evidenceDir ? `，流程證據在 \`${evidenceDir}\`` : ''}。`;
  lines.push('', `${location}修正 nightly 失敗優先於新功能。`);
  return lines.join('\n');
}

function formatPassBody({ refName, sha, hostLabel }) {
  const shortSha = sha.slice(0, 7);
  return `Nightly（${hostLabel ?? 'local'}）在 \`${refName}\`（${shortSha}）通過`;
}

/**
 * Evaluates a local nightly run from `JOBS_FILE` and opens, comments on,
 * or reports recovery on the `nightly` issue.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   runGh?: (args: string[]) => string,
 * }} [options]
 * @returns {{ outcome: 'passed' | 'failed', issueNumber: number | null, action: 'none' | 'commented_pass' | 'commented_failure' | 'opened' }}
 */
export function runNightlyReport(options = {}) {
  const env = options.env ?? process.env;
  const runGh = options.runGh ?? gh;

  const repo = requireEnv('GITHUB_REPOSITORY', env);
  const refName = requireEnv('REF_NAME', env);
  const sha = requireEnv('SHA', env);
  const jobs = failedJobsFromFile(requireEnv('JOBS_FILE', env));
  const hostLabel = env.HOST_LABEL || 'local';

  const open = JSON.parse(runGh(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--json', 'number,url', '--limit', '1']))[0];
  if (!jobs.length) {
    if (open) {
      runGh(['issue', 'comment', String(open.number), '--repo', repo, '--body', formatPassBody({ refName, sha, hostLabel })]);
      console.log(`Passed; commented on #${open.number}.`);
      return { outcome: 'passed', issueNumber: open.number, action: 'commented_pass' };
    }
    console.log('Passed; no open nightly issue.');
    return { outcome: 'passed', issueNumber: null, action: 'none' };
  }

  const results = env.RESULTS_DIR ? failedResults(env.RESULTS_DIR) : [];
  const body = formatFailureBody({
    refName,
    sha,
    hostLabel,
    logPath: env.LOG_PATH || undefined,
    evidenceDir: env.EVIDENCE_DIR || undefined,
    jobs,
    results,
  });

  if (open) {
    runGh(['issue', 'comment', String(open.number), '--repo', repo, '--body', body]);
    console.log(`Failed; commented on #${open.number} (${open.url}).`);
    return { outcome: 'failed', issueNumber: open.number, action: 'commented_failure' };
  }

  runGh(['label', 'create', LABEL, '--repo', repo, '--color', 'B60205', '--description', 'Nightly build failures', '--force']);
  const url = runGh(['issue', 'create', '--repo', repo, '--title', `Nightly 失敗：${new Date().toISOString().slice(0, 10)}`, '--label', LABEL, '--body', body]).trim();
  const number = Number(url.split('/').pop());
  console.log(`Failed; opened ${url}.`);
  return { outcome: 'failed', issueNumber: number, action: 'opened' };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runNightlyReport();
