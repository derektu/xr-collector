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

function failedJobsFromActions(repo, runId, runGh) {
  const jobs = JSON.parse(runGh(['api', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`])).jobs;
  return jobs
    .filter((job) => job.status === 'completed' && !['success', 'skipped'].includes(job.conclusion))
    .map((job) => ({ name: job.name, conclusion: job.conclusion, url: job.html_url }));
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
  if (job.url) return `- [${job.name}](${job.url})：${job.conclusion}`;
  const duration = typeof job.durationSeconds === 'number' ? `（${Math.round(job.durationSeconds)}s）` : '';
  return `- ${job.name}：${job.conclusion}${duration}`;
}

function formatFailureBody({ mode, refName, sha, runUrl, hostLabel, logPath, evidenceDir, jobs, results }) {
  const shortSha = sha.slice(0, 7);
  const headline = mode === 'local'
    ? `Nightly（${hostLabel ?? 'local'}）在 \`${refName}\`（${shortSha}）失敗`
    : `Nightly 在 \`${refName}\`（${shortSha}）失敗：${runUrl}`;
  const lines = [headline, '', '**失敗的 job**', '', ...jobs.map(formatJobLine)];
  if (results.length) {
    lines.push('', '**失敗的流程**', '');
    for (const result of results) {
      const flowLabel = result.flow ? `（${result.flow}）` : '';
      lines.push(`- \`${result.file}\`${flowLabel}${result.unreadable ? '：results.json 無法解析' : ''}`);
      for (const checkId of (result.checkIds ?? []).slice(0, 10)) lines.push(`  - ${checkId}`);
    }
  }
  const location = mode === 'local'
    ? `完整紀錄在 \`${hostLabel ?? 'local'}\`${logPath ? ` 的 \`${logPath}\`` : ''}${evidenceDir ? `，流程證據在 \`${evidenceDir}\`` : ''}。`
    : '每支流程的 results.json 與失敗證據在這次 run 的 artifacts。';
  lines.push('', `${location}修正 nightly 失敗優先於新功能。`);
  return lines.join('\n');
}

function formatPassBody({ mode, refName, sha, runUrl, hostLabel }) {
  const shortSha = sha.slice(0, 7);
  return mode === 'local'
    ? `Nightly（${hostLabel ?? 'local'}）在 \`${refName}\`（${shortSha}）通過`
    : `Nightly 在 \`${refName}\`（${shortSha}）通過：${runUrl}`;
}

/**
 * Evaluates a nightly run (either GitHub Actions or local `JOBS_FILE` mode) and opens, comments on,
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
  const mode = env.JOBS_FILE ? 'local' : 'actions';

  const jobs = mode === 'local'
    ? failedJobsFromFile(requireEnv('JOBS_FILE', env))
    : failedJobsFromActions(repo, requireEnv('RUN_ID', env), runGh);
  const runUrl = mode === 'actions' ? requireEnv('RUN_URL', env) : undefined;
  const hostLabel = mode === 'local' ? (env.HOST_LABEL || 'local') : undefined;

  const open = JSON.parse(runGh(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--json', 'number,url', '--limit', '1']))[0];
  if (!jobs.length) {
    if (open) {
      runGh(['issue', 'comment', String(open.number), '--repo', repo, '--body', formatPassBody({ mode, refName, sha, runUrl, hostLabel })]);
      console.log(`Passed; commented on #${open.number}.`);
      return { outcome: 'passed', issueNumber: open.number, action: 'commented_pass' };
    }
    console.log('Passed; no open nightly issue.');
    return { outcome: 'passed', issueNumber: null, action: 'none' };
  }

  const results = mode === 'local'
    ? (env.RESULTS_DIR ? failedResults(env.RESULTS_DIR) : [])
    : failedResults(requireEnv('RESULTS_DIR', env));
  const body = formatFailureBody({
    mode,
    refName,
    sha,
    runUrl,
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
