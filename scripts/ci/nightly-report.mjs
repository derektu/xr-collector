#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureIssueOnBoard, gh, requireEnv } from './github-board.mjs';

const LABEL = 'nightly';

/**
 * @typedef {{
 *   name: string,
 *   conclusion: string,
 *   url?: string,
 *   durationSeconds?: number,
 *   log?: string,
 * }} FailedJob
 *
 * @typedef {{
 *   file: string,
 *   flow?: string,
 *   unreadable?: boolean,
 *   error?: string | null,
 *   checks: string[],
 *   checkIds: string[],
 * }} FailedResult
 */

/**
 * Reads failed jobs from a local nightly stage summary JSON file (`{ jobs: [...] }` or `[...]`).
 * @param {string} file
 * @returns {FailedJob[]}
 */
export function failedJobsFromFile(file) {
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
  const parsed = JSON.parse(raw);
  const jobs = Array.isArray(parsed) ? parsed : parsed?.jobs;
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
      ...(typeof job?.log === 'string' && job.log.trim() ? { log: job.log.trim() } : {}),
    }));
}

/**
 * Reads failed jobs from a GitHub Actions workflow run through `gh api`.
 * @param {string} repo
 * @param {string} runId
 * @param {(args: string[], token?: string) => string} [runGh]
 * @returns {FailedJob[]}
 */
export function failedJobsFromActions(repo, runId, runGh = gh) {
  const jobs = JSON.parse(runGh(['api', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`])).jobs;
  return jobs
    .filter((job) => job.status === 'completed' && !['success', 'skipped'].includes(job.conclusion))
    .map((job) => ({ name: job.name, conclusion: job.conclusion, url: job.html_url }));
}

/**
 * Recursively reads failed verify `results.json` files beneath `dir`.
 * @param {string} dir
 * @returns {FailedResult[]}
 */
export function failedResults(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((file) => path.basename(file) === 'results.json').sort()
    .flatMap((file) => {
      const normalized = file.replaceAll('\\', '/');
      let result;
      try { result = JSON.parse(readFileSync(path.join(dir, file), 'utf8')); } catch { return [{ file: normalized, unreadable: true, checks: [], checkIds: [] }]; }
      if (result.passed) return [];
      const failedChecks = (result.results ?? []).flatMap((scenario) => (scenario.checks ?? []).filter((check) => !check.ok)
        .map((check) => ({
          id: `${scenario.id} ${check.id ?? ''}`.replace(/\s+/gu, ' ').trim(),
          full: `${scenario.id} ${check.id ?? ''} ${check.text}`.replace(/\s+/gu, ' ').trim(),
        })));
      return [{
        file: normalized,
        flow: result.flow ?? result.target?.kind ?? path.basename(path.dirname(file)),
        error: result.error ?? result.cleanupError ?? null,
        checks: failedChecks.map((check) => check.full),
        checkIds: failedChecks.map((check) => check.id),
      }];
    });
}

function formatJobLine(job, mode) {
  if (job.url) return `- [${job.name}](${job.url})：${job.conclusion}`;
  const duration = typeof job.durationSeconds === 'number' ? `（${Math.round(job.durationSeconds)}s）` : '';
  if (mode === 'local') return `- ${job.name}：${job.conclusion}${duration}`;
  const detail = job.log ? ` — ${job.log.split('\n')[0]}` : '';
  return `- ${job.name}：${job.conclusion}${duration}${detail}`;
}

/**
 * Formats the issue or comment body for a failed nightly run.
 * @param {{
 *   mode: 'actions' | 'local',
 *   refName: string,
 *   sha: string,
 *   runUrl?: string,
 *   hostLabel?: string,
 *   logPath?: string,
 *   evidenceDir?: string,
 *   jobs: FailedJob[],
 *   results: FailedResult[],
 * }} params
 * @returns {string}
 */
export function formatFailureBody({ mode, refName, sha, runUrl, hostLabel, logPath, evidenceDir, jobs, results }) {
  const shortSha = sha.slice(0, 7);
  const headline = mode === 'local'
    ? `Nightly（${hostLabel ?? 'local'}）在 \`${refName}\`（${shortSha}）失敗`
    : `Nightly 在 \`${refName}\`（${shortSha}）失敗：${runUrl}`;
  const lines = [headline, '', '**失敗的 job**', ''];
  lines.push(...(jobs.length ? jobs.map((job) => formatJobLine(job, mode)) : ['- （沒有讀到失敗的 job）']));
  if (results.length) {
    lines.push('', '**失敗的流程**', '');
    for (const result of results) {
      const flowLabel = result.flow ? `（${result.flow}）` : '';
      lines.push(`- \`${result.file}\`${flowLabel}${result.unreadable ? '：results.json 無法解析' : ''}`);
      if (mode === 'local') {
        for (const checkId of (result.checkIds ?? []).slice(0, 10)) lines.push(`  - ${checkId}`);
      } else {
        if (result.error) lines.push(`  - ${String(result.error).split('\n')[0]}`);
        for (const check of result.checks.slice(0, 10)) lines.push(`  - ${check}`);
      }
    }
  }
  if (mode === 'local') {
    const label = hostLabel ?? 'local';
    if (logPath && evidenceDir) {
      lines.push('', `完整紀錄在 \`${label}\` 的 \`${logPath}\`，流程證據在 \`${evidenceDir}\`。修正 nightly 失敗優先於新功能。`);
    } else if (logPath) {
      lines.push('', `完整紀錄與失敗證據在 \`${label}\` 的 \`${logPath}\`。修正 nightly 失敗優先於新功能。`);
    } else {
      lines.push('', `完整紀錄與失敗證據保存在本機排程主機（\`${label}\`）。修正 nightly 失敗優先於新功能。`);
    }
  } else {
    lines.push('', '每支流程的 results.json 與失敗證據在這次 run 的 artifacts。修正 nightly 失敗優先於新功能。');
  }
  return lines.join('\n');
}

/**
 * Formats the recovery comment body for a passing nightly run.
 * @param {{
 *   mode: 'actions' | 'local',
 *   refName: string,
 *   sha: string,
 *   runUrl?: string,
 *   hostLabel?: string,
 * }} params
 * @returns {string}
 */
export function formatPassBody({ mode, refName, sha, runUrl, hostLabel }) {
  const shortSha = sha.slice(0, 7);
  return mode === 'local'
    ? `Nightly（${hostLabel ?? 'local'}）在 \`${refName}\`（${shortSha}）通過`
    : `Nightly 在 \`${refName}\`（${shortSha}）通過：${runUrl}`;
}

/**
 * Evaluates a nightly run (either GitHub Actions or local `JOBS_FILE` mode) and opens, comments on,
 * or reports recovery on the `nightly` issue, syncing newly opened or open issues onto Project #3.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   runGh?: (args: string[], token?: string) => string,
 *   ensureBoard?: typeof ensureIssueOnBoard,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 *   warn?: (line: string) => void,
 * }} [options]
 * @returns {{ outcome: 'passed' | 'failed', issueNumber: number | null, action: 'none' | 'commented_pass' | 'commented_failure' | 'opened' }}
 */
export function runNightlyReport(options = {}) {
  const env = options.env ?? process.env;
  const runGh = options.runGh ?? gh;
  const ensureBoard = options.ensureBoard ?? ensureIssueOnBoard;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line) => console.log(line));
  const warn = options.warn ?? ((line) => console.error(line));

  const repo = requireEnv('GITHUB_REPOSITORY', env);
  const refName = requireEnv('REF_NAME', env);
  const sha = requireEnv('SHA', env);
  const mode = env.JOBS_FILE ? 'local' : 'actions';
  const allowDefaultAuth = mode === 'local';

  const jobs = mode === 'local'
    ? failedJobsFromFile(requireEnv('JOBS_FILE', env))
    : failedJobsFromActions(repo, requireEnv('RUN_ID', env), runGh);
  const runUrl = mode === 'actions' ? requireEnv('RUN_URL', env) : undefined;
  const hostLabel = mode === 'local' ? (env.HOST_LABEL || 'local') : undefined;
  const results = mode === 'local'
    ? (env.RESULTS_DIR ? failedResults(env.RESULTS_DIR) : [])
    : failedResults(requireEnv('RESULTS_DIR', env));

  const open = JSON.parse(runGh(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--json', 'number,url', '--limit', '1']))[0];
  if (!jobs.length) {
    if (open) {
      runGh(['issue', 'comment', String(open.number), '--repo', repo, '--body', formatPassBody({ mode, refName, sha, runUrl, hostLabel })]);
      log(`Passed; commented on #${open.number}.`);
      return { outcome: 'passed', issueNumber: open.number, action: 'commented_pass' };
    }
    log('Passed; no open nightly issue.');
    return { outcome: 'passed', issueNumber: null, action: 'none' };
  }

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
    log(`Failed; commented on #${open.number} (${open.url}).`);
    if (env.PROJECT_TOKEN || allowDefaultAuth) {
      try {
        const board = ensureBoard(open.number, { env, allowDefaultAuth });
        log(`Board status of #${open.number}: ${board.projectTitle} / ${board.status} (${board.action}).`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warn(`::warning::Open nightly issue #${open.number} board check failed: ${reason}`);
      }
    }
    return { outcome: 'failed', issueNumber: open.number, action: 'commented_failure' };
  }

  runGh(['label', 'create', LABEL, '--repo', repo, '--color', 'B60205', '--description', 'Nightly build failures', '--force']);
  const url = runGh(['issue', 'create', '--repo', repo, '--title', `Nightly 失敗：${now().toISOString().slice(0, 10)}`, '--label', LABEL, '--body', body]).trim();
  const number = Number(url.split('/').pop());
  log(`Failed; opened ${url}.`);
  try {
    if (!allowDefaultAuth && !env.PROJECT_TOKEN) throw new Error('the NIGHTLY_PROJECT_TOKEN secret is not set');
    const board = ensureBoard(number, { env, allowDefaultAuth });
    log(`Board status of #${number}: ${board.projectTitle} / ${board.status} (${board.action}).`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    runGh(['issue', 'comment', String(number), '--repo', repo, '--body', `issue 已建立，看板設定尚未完成：${reason}`]);
    warn(`::warning::Issue opened, board not set: ${reason}`);
  }
  return { outcome: 'failed', issueNumber: number, action: 'opened' };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runNightlyReport();
