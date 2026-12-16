#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createFileExtractor } from '../../dist/node/domain/file-extraction/index.js';
import { fileExtensionOf, isSupportedFileExtension } from '../../dist/node/shared/files/file-limits.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOCAL_DIR = path.join(REPO_ROOT, '.local', 'doc-engine-verify');
const BASELINE_PATH = path.join(LOCAL_DIR, 'baseline.json');

const ENGINE_PACKAGES = ['@llamaindex/liteparse', '@firecrawl/anydoc-wasm'];

function readPackageVersions() {
  const installed = {};
  for (const name of ENGINE_PACKAGES) {
    try {
      const depPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules', name, 'package.json'), 'utf8'));
      installed[name] = depPkg.version;
    } catch {
      installed[name] = 'unknown';
    }
  }
  return installed;
}

function collectFiles(dir, relBase = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      const ext = fileExtensionOf(entry.name);
      if (isSupportedFileExtension(ext)) out.push({ full, rel, ext });
    }
  }
  return out;
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function compareWithBaseline(baseline, files, workerStats) {
  const baseByRel = new Map(baseline.files.map((f) => [f.rel, f]));
  const curByRel = new Map(files.map((f) => [f.rel, f]));
  const regressions = [];
  const improvements = [];
  const newFiles = [];
  const sourceChangedFiles = [];
  const contentHashChanges = [];

  for (const prev of baseline.files) {
    if (!curByRel.has(prev.rel)) {
      regressions.push({ type: 'missing_file', rel: prev.rel, detail: 'file disappeared from corpus' });
    }
  }

  for (const cur of files) {
    const prev = baseByRel.get(cur.rel);
    if (!prev) {
      newFiles.push(cur.rel);
      continue;
    }
    if (prev.sourceSha256 && cur.sourceSha256 && prev.sourceSha256 !== cur.sourceSha256) {
      sourceChangedFiles.push(cur.rel);
      continue;
    }
    if (prev.ok && !cur.ok) {
      regressions.push({ type: 'new_failure', rel: cur.rel, detail: `${cur.code}` });
    } else if (!prev.ok && cur.ok) {
      improvements.push({ type: 'fixed_failure', rel: cur.rel });
    } else if (prev.ok && cur.ok) {
      if (cur.pages?.truncated) regressions.push({ type: 'truncated_pages', rel: cur.rel, detail: `${cur.pages.parsed}/${cur.pages.total}` });
      if ((cur.pages?.pageErrors ?? 0) > (prev.pages?.pageErrors ?? 0)) {
        regressions.push({ type: 'new_page_errors', rel: cur.rel, detail: `${prev.pages?.pageErrors ?? 0} -> ${cur.pages.pageErrors}` });
      }
      if (typeof prev.pages?.nonEmpty === 'number' && typeof cur.pages?.nonEmpty === 'number' && cur.pages.nonEmpty < prev.pages.nonEmpty) {
        regressions.push({ type: 'page_drop', rel: cur.rel, detail: `${prev.pages.nonEmpty} -> ${cur.pages.nonEmpty}` });
      }
      if (cur.replacementChars > prev.replacementChars + 10) {
        regressions.push({ type: 'more_replacement_chars', rel: cur.rel, detail: `${prev.replacementChars} -> ${cur.replacementChars}` });
      } else if (cur.replacementChars + 10 < prev.replacementChars) {
        improvements.push({ type: 'fewer_replacement_chars', rel: cur.rel, detail: `${prev.replacementChars} -> ${cur.replacementChars}` });
      }
      if (prev.chars >= 1000 && cur.chars < prev.chars * 0.75) {
        regressions.push({ type: 'char_drop', rel: cur.rel, detail: `${prev.chars} -> ${cur.chars}` });
      } else if (prev.chars > 0 && prev.chars < 1000 && cur.chars < prev.chars * 0.5) {
        regressions.push({ type: 'small_file_char_drop', rel: cur.rel, detail: `${prev.chars} -> ${cur.chars}` });
      }
      if ((prev.tableDataRows ?? 0) >= 10 && (cur.tableDataRows ?? 0) < prev.tableDataRows * 0.75) {
        regressions.push({ type: 'table_drop', rel: cur.rel, detail: `${prev.tableDataRows} -> ${cur.tableDataRows}` });
      }
      if (prev.outputSha256 && cur.outputSha256 && prev.outputSha256 !== cur.outputSha256) {
        contentHashChanges.push(cur.rel);
      }
    }
  }

  if (workerStats.crashes > 0 || workerStats.timeouts > 0) {
    regressions.push({ type: 'worker_instability', rel: '*', detail: JSON.stringify(workerStats) });
  }

  return {
    baselineRecordedAt: baseline.recordedAt,
    baselinePackages: baseline.environment.packages,
    regressions,
    improvements,
    newFilesCount: newFiles.length,
    sourceChangedCount: sourceChangedFiles.length,
    contentHashChangesCount: contentHashChanges.length,
  };
}

function writeJsonAtomic(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, targetPath);
}

export async function runCorpus({
  corpusDir: rawCorpusDir,
  concurrency = 4,
  updateBaseline = false,
  forceBaseline = false,
} = {}) {
  const corpusDir = rawCorpusDir || process.env.DOC_ENGINE_CORPUS_DIR;
  if (!corpusDir) {
    throw new Error('Missing corpus directory. Set DOC_ENGINE_CORPUS_DIR or pass --corpus <dir>.');
  }
  const resolvedDir = path.resolve(corpusDir);
  const items = collectFiles(resolvedDir).sort((a, b) => a.rel.localeCompare(b.rel, 'zh-Hant'));
  const extractor = createFileExtractor({ concurrency, timeoutMs: 60_000, maxOutputChars: null });

  const t0 = performance.now();
  let rawResults = [];
  let workerStats = extractor.stats();
  try {
    rawResults = await Promise.all(
      items.map((item) => extractor.extract(item.full, { returnMarkdown: false, measurePostProcessEffect: true })),
    );
  } finally {
    workerStats = extractor.stats();
    await extractor.close();
  }
  const wallSec = Math.round((performance.now() - t0) / 100) / 10;

  let htmlAffectedFiles = 0;
  const files = items.map((item, idx) => {
    const r = rawResults[idx];
    if (r.ok && r.postProcessEffect?.normalizeInlineHtmlChanged) htmlAffectedFiles += 1;
    return {
      rel: item.rel,
      ext: item.ext,
      ok: r.ok,
      code: r.ok ? null : r.code,
      engine: r.engine ?? null,
      textEncoding: r.ok ? r.textEncoding : null,
      sourceBytes: r.sourceBytes ?? null,
      sourceSha256: r.sourceSha256 ?? null,
      outputSha256: r.ok ? r.outputSha256 : null,
      elapsedMs: r.elapsedMs,
      workerRssMB: r.workerRssMB ?? null,
      pages: r.pages ?? null,
      chars: r.ok ? r.quality.chars : 0,
      tableRows: r.ok ? r.quality.tableRows : 0,
      tableDataRows: r.ok ? r.quality.tableDataRows : 0,
      replacementChars: r.ok ? r.quality.replacementChars : 0,
      warnings: r.ok ? r.warnings : [],
    };
  });

  const byExt = {};
  for (const f of files) {
    if (!byExt[f.ext]) byExt[f.ext] = { total: 0, ok: 0, failed: 0, replFiles: 0, maxMs: 0 };
    const b = byExt[f.ext];
    b.total += 1;
    if (f.ok) b.ok += 1; else b.failed += 1;
    if (f.replacementChars > 0) b.replFiles += 1;
    if (f.elapsedMs > b.maxMs) b.maxMs = f.elapsedMs;
  }

  const times = files.filter((f) => f.ok).map((f) => f.elapsedMs).sort((a, b) => a - b);
  const rssValues = files.map((f) => f.workerRssMB).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const succeeded = files.filter((f) => f.ok).length;
  const failed = files.length - succeeded;

  const snapshot = {
    schemaVersion: 2,
    recordedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: `${process.platform}-${os.arch()}`,
      packages: readPackageVersions(),
      mode: 'per-file',
      concurrency,
    },
    corpusDir: resolvedDir,
    totalFiles: files.length,
    succeeded,
    failed,
    wallSec,
    workerStats,
    postProcessStillNeeded: files.length > 0 && failed === 0
      ? { status: 'evaluated', normalizeInlineHtml: htmlAffectedFiles > 0, htmlAffectedFiles }
      : { status: 'insufficient_evidence', evaluatedCount: succeeded, expectedCount: files.length },
    timingMs: {
      min: times[0] ?? 0,
      median: pct(times, 0.5),
      p90: pct(times, 0.9),
      max: times[times.length - 1] ?? 0,
    },
    workerRssMB: {
      median: pct(rssValues, 0.5),
      p90: pct(rssValues, 0.9),
      max: rssValues[rssValues.length - 1] ?? 0,
    },
    byExt,
    files,
  };

  let diff = null;
  if (fs.existsSync(BASELINE_PATH)) {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    diff = compareWithBaseline(baseline, files, workerStats);
  }

  let baselineUpdated = false;
  let baselineRefusedReason = null;
  if (updateBaseline) {
    if (files.length === 0) {
      baselineRefusedReason = 'empty_corpus';
    } else if (failed > 0 && !forceBaseline) {
      baselineRefusedReason = `corpus_has_failures:${failed}`;
    } else {
      writeJsonAtomic(BASELINE_PATH, snapshot);
      baselineUpdated = true;
    }
  }

  return { snapshot, diff, baselineUpdated, baselineRefusedReason };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const updateBaseline = argv.includes('--update-baseline');
  const forceBaseline = argv.includes('--force-baseline');
  const corpusIdx = argv.indexOf('--corpus');
  const corpusDir = corpusIdx >= 0 && argv[corpusIdx + 1] ? argv[corpusIdx + 1] : undefined;

  const { snapshot, diff, baselineUpdated, baselineRefusedReason } = await runCorpus({
    corpusDir,
    updateBaseline,
    forceBaseline,
  });

  console.log(`=== CORPUS (${snapshot.succeeded}/${snapshot.totalFiles} OK in ${snapshot.wallSec}s, per-file) ===`);
  console.log('Packages:', snapshot.environment.packages);
  console.log('Timing ms:', snapshot.timingMs, '| Worker RSS MB:', snapshot.workerRssMB, '| Workers:', snapshot.workerStats);
  console.log('Post-process necessity:', snapshot.postProcessStillNeeded);
  for (const [ext, info] of Object.entries(snapshot.byExt)) {
    console.log(`  .${ext.padEnd(4)}: ${info.ok}/${info.total} OK | replFiles=${info.replFiles} | maxMs=${info.maxMs}`);
  }
  if (diff) {
    console.log(`Diff vs baseline (${diff.baselineRecordedAt}): regressions=${diff.regressions.length}, improvements=${diff.improvements.length}, newFiles=${diff.newFilesCount}`);
    for (const r of diff.regressions) console.log(`  [REGRESSION] ${r.type}: ${r.rel} (${r.detail})`);
  }
  if (baselineUpdated) console.log(`Baseline updated: ${BASELINE_PATH}`);
  else if (baselineRefusedReason) {
    console.error(`Baseline update refused: ${baselineRefusedReason}`);
    process.exit(1);
  }
  if (snapshot.totalFiles === 0 || snapshot.failed > 0 || (!updateBaseline && diff && diff.regressions.length > 0)) {
    process.exit(1);
  }
}
