#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureIssueOnBoard, gh, requireEnv } from './github-board.mjs';

const LABEL = 'nightly';

function failedJobs() {
  const jobs = JSON.parse(gh(['api', `repos/${requireEnv('GITHUB_REPOSITORY')}/actions/runs/${requireEnv('RUN_ID')}/jobs?per_page=100`])).jobs;
  return jobs.filter((job) => job.status === 'completed' && !['success', 'skipped'].includes(job.conclusion))
    .map((job) => ({ name: job.name, conclusion: job.conclusion, url: job.html_url }));
}

function failedResults(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((file) => path.basename(file) === 'results.json').sort()
    .flatMap((file) => {
      let result;
      try { result = JSON.parse(readFileSync(path.join(dir, file), 'utf8')); } catch { return [{ file, unreadable: true, checks: [] }]; }
      if (result.passed) return [];
      const checks = (result.results ?? []).flatMap((scenario) => (scenario.checks ?? []).filter((check) => !check.ok)
        .map((check) => `${scenario.id} ${check.id ?? ''} ${check.text}`.replace(/\s+/gu, ' ').trim()));
      return [{ file, flow: result.flow ?? result.target?.kind ?? path.basename(path.dirname(file)), error: result.error ?? result.cleanupError ?? null, checks }];
    });
}

function failureText({ jobs, results }) {
  const lines = [`Nightly 在 \`${requireEnv('REF_NAME')}\`（${requireEnv('SHA').slice(0, 7)}）失敗：${requireEnv('RUN_URL')}`, '', '**失敗的 job**', ''];
  lines.push(...(jobs.length ? jobs.map((job) => `- [${job.name}](${job.url})：${job.conclusion}`) : ['- （沒有讀到失敗的 job）']));
  if (results.length) {
    lines.push('', '**失敗的流程**', '');
    for (const result of results) {
      lines.push(`- \`${result.file}\`（${result.flow}）${result.unreadable ? '：results.json 無法解析' : ''}`);
      if (result.error) lines.push(`  - ${String(result.error).split('\n')[0]}`);
      for (const check of result.checks.slice(0, 10)) lines.push(`  - ${check}`);
    }
  }
  lines.push('', '每支流程的 results.json 與失敗證據在這次 run 的 artifacts。修正 nightly 失敗優先於新功能。');
  return lines.join('\n');
}

function main() {
  const repo = requireEnv('GITHUB_REPOSITORY');
  const jobs = failedJobs();
  const results = failedResults(requireEnv('RESULTS_DIR'));
  const open = JSON.parse(gh(['issue', 'list', '--repo', repo, '--label', LABEL, '--state', 'open', '--json', 'number,url', '--limit', '1']))[0];
  if (!jobs.length) {
    if (open) {
      gh(['issue', 'comment', String(open.number), '--repo', repo, '--body', `Nightly 在 \`${requireEnv('REF_NAME')}\`（${requireEnv('SHA').slice(0, 7)}）通過：${requireEnv('RUN_URL')}`]);
      console.log(`Passed; commented on #${open.number}.`);
    } else console.log('Passed; no open nightly issue.');
    return;
  }
  const body = failureText({ jobs, results });
  if (open) {
    gh(['issue', 'comment', String(open.number), '--repo', repo, '--body', body]);
    console.log(`Failed; commented on #${open.number} (${open.url}).`);
    if (process.env.PROJECT_TOKEN) {
      try {
        const board = ensureIssueOnBoard(open.number);
        console.log(`Board status of #${open.number}: ${board.projectTitle} / ${board.status} (${board.action}).`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`::warning::Open nightly issue #${open.number} board check failed: ${reason}`);
      }
    }
    return;
  }
  gh(['label', 'create', LABEL, '--repo', repo, '--color', 'B60205', '--description', 'Nightly build failures', '--force']);
  const url = gh(['issue', 'create', '--repo', repo, '--title', `Nightly 失敗：${new Date().toISOString().slice(0, 10)}`, '--label', LABEL, '--body', body]).trim();
  const number = Number(url.split('/').pop());
  console.log(`Failed; opened ${url}.`);
  try {
    if (!process.env.PROJECT_TOKEN) throw new Error('the NIGHTLY_PROJECT_TOKEN secret is not set');
    const board = ensureIssueOnBoard(number);
    console.log(`Board status of #${number}: ${board.projectTitle} / ${board.status} (${board.action}).`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    gh(['issue', 'comment', String(number), '--repo', repo, '--body', `issue 已建立，看板設定尚未完成：${reason}`]);
    console.error(`::warning::Issue opened, board not set: ${reason}`);
  }
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
