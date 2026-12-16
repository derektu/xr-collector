#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCorpus } from './run-corpus.mjs';
import { runProbes } from './verify-probes.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPORTS_DIR = path.join(REPO_ROOT, '.local', 'doc-engine-verify', 'reports');

function checkNpmLatest(pkgNames) {
  const out = {};
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const name of pkgNames) {
    try {
      const latest = execFileSync(npmCmd, ['view', name, 'version'], {
        encoding: 'utf8',
        timeout: 8_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      out[name] = latest || null;
    } catch {
      out[name] = null;
    }
  }
  return out;
}

function buildMarkdownReport({ stamp, skipNpmCheck, npmLatest, probes, corpus }) {
  const { snapshot, diff, baselineUpdated, baselineRefusedReason } = corpus;
  const pkgs = snapshot.environment.packages;
  const lines = [
    `# 文件轉換引擎定期驗證報告（${stamp}）`,
    '',
    `- 執行時間：\`${snapshot.recordedAt}\``,
    `- 環境：\`${snapshot.environment.platform}\` / Node \`${snapshot.environment.node}\``,
    `- 語料庫：\`${snapshot.corpusDir}\`（共 ${snapshot.totalFiles} 份，模式 \`${snapshot.environment.mode}\` / 併發 ${snapshot.environment.concurrency}）`,
    '',
    '## 1. 引擎版本與上游更新檢查',
    '',
    '| 套件 | 本機安裝 | npm 最新版 | 狀態 |',
    '| --- | --- | --- | --- |',
  ];
  for (const [name, cur] of Object.entries(pkgs)) {
    const latest = npmLatest[name];
    const status = skipNpmCheck ? '略過（離線模式）' : !latest ? '無法連線查詢' : latest === cur ? '最新' : `有新版 ${latest}`;
    lines.push(`| \`${name}\` | \`${cur}\` | \`${latest ?? '—'}\` | ${status} |`);
  }

  lines.push(
    '',
    '## 2. 核心探針（Probes）',
    '',
    `結果：**${probes.passed} / ${probes.total} 通過**`,
    '',
  );

  for (const f of probes.results.filter((r) => !r.passed)) {
    lines.push(`- \`${f.id}\`：${f.reasons.join('；')}`);
  }

  const pp = snapshot.postProcessStillNeeded;
  lines.push(
    '',
    '## 3. 全量語料庫回歸',
    '',
    `- 通過率：**${snapshot.succeeded} / ${snapshot.totalFiles}**（耗時 ${snapshot.wallSec} 秒）`,
    `- 單檔耗時：min ${snapshot.timingMs.min} ms / 中位數 ${snapshot.timingMs.median} ms / P90 ${snapshot.timingMs.p90} ms / max ${snapshot.timingMs.max} ms`,
    `- Worker RSS：中位數 ${snapshot.workerRssMB.median} MB / P90 ${snapshot.workerRssMB.p90} MB / max ${snapshot.workerRssMB.max} MB`,
    `- Workers：spawns=${snapshot.workerStats.spawns}, crashes=${snapshot.workerStats.crashes}, timeouts=${snapshot.workerStats.timeouts}`,
    pp.status === 'evaluated'
      ? `- 後處理開關必要性：\`normalizeInlineHtml=${pp.normalizeInlineHtml}\`（影響 ${pp.htmlAffectedFiles} 份）`
      : `- 後處理開關必要性：\`${pp.status}\`（僅評估 ${pp.evaluatedCount}/${pp.expectedCount} 份）`,
    '',
    '| 格式 | 通過數 | 含 `U+FFFD` 檔數 | 最慢單檔 (ms) |',
    '| --- | --- | --- | --- |',
  );
  for (const [ext, info] of Object.entries(snapshot.byExt)) {
    lines.push(`| \`.${ext}\` | ${info.ok} / ${info.total} | ${info.replFiles} | ${info.maxMs} |`);
  }

  if (diff) {
    lines.push(
      '',
      `## 4. 與基準比對（基準時間：\`${diff.baselineRecordedAt}\`）`,
      '',
      `- 退化：**${diff.regressions.length}** / 改善：**${diff.improvements.length}** / 新增：**${diff.newFilesCount}**`,
    );
    for (const r of diff.regressions) lines.push(`- [REGRESSION] \`${r.type}\` \`${r.rel}\`（${r.detail}）`);
  }

  if (baselineUpdated) lines.push('', '- 基準檔狀態：已更新 `.local/doc-engine-verify/baseline.json`');
  else if (baselineRefusedReason) lines.push('', `- 基準檔狀態：拒絕更新（\`${baselineRefusedReason}\`）`);

  lines.push('');
  return lines.join('\n');
}

const argv = process.argv.slice(2);
const wantUpdateBaseline = argv.includes('--update-baseline');
const skipNpmCheck = argv.includes('--offline');
const corpusIdx = argv.indexOf('--corpus');
const corpusDir = corpusIdx >= 0 && argv[corpusIdx + 1] ? argv[corpusIdx + 1] : undefined;

const probes = await runProbes({ corpusDir });
const allowBaselineWrite = wantUpdateBaseline && probes.failed === 0;
const corpus = await runCorpus({ corpusDir, updateBaseline: allowBaselineWrite });
if (wantUpdateBaseline && !allowBaselineWrite && !corpus.baselineRefusedReason) {
  corpus.baselineRefusedReason = `prereq_failed:probes=${probes.failed}`;
}
const npmLatest = skipNpmCheck ? {} : checkNpmLatest(Object.keys(corpus.snapshot.environment.packages));

const stamp = new Date().toISOString().replace(/[:]/gu, '').replace(/\..*$/u, '').replace('T', '-');
fs.mkdirSync(REPORTS_DIR, { recursive: true });
const mdPath = path.join(REPORTS_DIR, `review-${stamp}.md`);
const md = buildMarkdownReport({ stamp, skipNpmCheck, npmLatest, probes, corpus });
fs.writeFileSync(mdPath, md, 'utf8');

console.log(md);
console.log(`Report saved to: ${mdPath}`);

const hasFailure = probes.failed > 0
  || corpus.snapshot.totalFiles === 0
  || corpus.snapshot.failed > 0
  || (!allowBaselineWrite && corpus.diff && corpus.diff.regressions.length > 0)
  || Boolean(corpus.baselineRefusedReason);
if (hasFailure) process.exit(1);
