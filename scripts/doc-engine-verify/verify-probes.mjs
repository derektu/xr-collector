#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFileExtractor } from '../../dist/node/domain/file-extraction/index.js';

const probesFile = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'probes.json'), 'utf8'));

function resolveCorpusDir(given) {
  const dir = given || process.env.DOC_ENGINE_CORPUS_DIR;
  if (!dir) {
    throw new Error('Missing corpus directory. Set DOC_ENGINE_CORPUS_DIR or pass --corpus <dir>.');
  }
  return path.resolve(dir);
}

function parseArgs(argv) {
  const args = { corpusDir: undefined, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--corpus' && argv[i + 1]) args.corpusDir = argv[++i];
    if (argv[i] === '--json') args.json = true;
  }
  return args;
}

export async function runProbes({ corpusDir: rawCorpusDir } = {}) {
  const corpusDir = resolveCorpusDir(rawCorpusDir);
  const extractor = createFileExtractor({ concurrency: 2, timeoutMs: 60_000 });
  const results = [];
  let htmlChangedCount = 0;
  let evaluatedCount = 0;

  try {
    const tasks = probesFile.probes.map(async (probe) => {
      const fullPath = path.join(corpusDir, probe.relPath);
      if (!fs.existsSync(fullPath)) {
        return {
          id: probe.id,
          category: probe.category,
          passed: false,
          engine: null,
          elapsedMs: 0,
          workerRssMB: null,
          chars: 0,
          tableRows: 0,
          tableDataRows: 0,
          replacementChars: 0,
          reasons: [`missing_file: ${fullPath}`],
        };
      }

      const res = await extractor.extract(fullPath, {
        measurePostProcessEffect: true,
        ...(probe.keepHeadersFooters ? { keepHeadersFooters: true } : {}),
        ...(Object.hasOwn(probe, 'maxOutputChars') ? { maxOutputChars: probe.maxOutputChars } : {}),
      });

      const reasons = [];
      if (!res.ok) {
        reasons.push(`extraction_failed: ${res.code} (${res.message})`);
      } else {
        evaluatedCount += 1;
        if (res.postProcessEffect?.normalizeInlineHtmlChanged) htmlChangedCount += 1;

        const q = res.quality;
        if (probe.minChars && q.chars < probe.minChars) reasons.push(`chars ${q.chars} < ${probe.minChars}`);
        if (probe.minTableRows && q.tableRows < probe.minTableRows) reasons.push(`tableRows ${q.tableRows} < ${probe.minTableRows}`);
        if (typeof probe.maxReplacementChars === 'number' && q.replacementChars > probe.maxReplacementChars) {
          reasons.push(`replacementChars ${q.replacementChars} > ${probe.maxReplacementChars}`);
        }
        if (res.pages?.truncated) reasons.push(`truncated_pages: ${res.pages.parsed}/${res.pages.total}`);
        const md = res.markdown ?? '';
        const compact = md.replace(/\s+/gu, '');
        for (const token of probe.expectTokens ?? []) {
          if (!md.includes(token) && !compact.includes(token.replace(/\s+/gu, ''))) {
            reasons.push(`missing_token: ${token}`);
          }
        }
        for (const token of probe.forbidTokens ?? []) {
          if (md.includes(token)) reasons.push(`forbidden_token_found: ${token}`);
        }
        const remainingTargetHtml = Object.keys(q.targetHtmlTags ?? {});
        if (remainingTargetHtml.length > 0) {
          reasons.push(`uncleaned_html_tags: ${remainingTargetHtml.join(',')}`);
        }
      }

      return {
        id: probe.id,
        category: probe.category,
        passed: reasons.length === 0,
        engine: res.engine ?? null,
        elapsedMs: res.elapsedMs,
        workerRssMB: res.workerRssMB ?? null,
        chars: res.ok ? res.quality.chars : 0,
        tableRows: res.ok ? res.quality.tableRows : 0,
        tableDataRows: res.ok ? res.quality.tableDataRows : 0,
        replacementChars: res.ok ? res.quality.replacementChars : 0,
        pages: res.pages ?? null,
        postProcessEffect: res.ok ? res.postProcessEffect : null,
        reasons,
      };
    });

    results.push(...(await Promise.all(tasks)));
  } finally {
    await extractor.close();
  }

  const passedCount = results.filter((r) => r.passed).length;
  const completeEvidence = evaluatedCount === probesFile.probes.length;
  return {
    total: results.length,
    passed: passedCount,
    failed: results.length - passedCount,
    postProcessStillNeeded: completeEvidence
      ? { status: 'evaluated', normalizeInlineHtml: htmlChangedCount > 0, htmlAffectedFiles: htmlChangedCount }
      : { status: 'insufficient_evidence', evaluatedCount, expectedCount: probesFile.probes.length },
    results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const summary = await runProbes(args);
  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== PROBES (${summary.passed}/${summary.total} passed) ===`);
    for (const r of summary.results) {
      const mark = r.passed ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${r.id.padEnd(28)} ${String(r.elapsedMs).padStart(6)}ms | ${String(r.chars).padStart(7)}ch ${String(r.tableDataRows).padStart(5)}dr${r.reasons.length ? ` -> ${r.reasons.join('; ')}` : ''}`);
    }
    console.log('Post-process necessity:', summary.postProcessStillNeeded);
  }
  if (summary.failed > 0) process.exit(1);
}
