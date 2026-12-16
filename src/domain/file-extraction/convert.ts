import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { MAX_FILE_BYTES, MAX_OUTPUT_CHARS, MAX_PDF_PAGES } from '../../shared/files/file-limits.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { htmlToMarkdown, htmlToText, readArticle, readPageInfo } from '../content/index.js';
import { analyzeMarkdown, normalizeMarkdown } from './post-process.js';
import { sniffKind } from './sniff.js';
import { decodeTextBytes } from './text-decode.js';
import type {
  FileExtractionErrorCode,
  FileExtractionOptions,
  FileExtractionPages,
  FileExtractionResult,
  PostProcessEffect,
} from './types.js';

const LOCAL_HTML_BASE = 'about:blank';

const requireFromHere = createRequire(import.meta.url);

type AnyDocModule = typeof import('@firecrawl/anydoc-wasm');
type LiteParseCtor = (typeof import('@llamaindex/liteparse'))['LiteParse'];

let liteParseCtor: LiteParseCtor | null = null;
let anydocModule: AnyDocModule | null = null;

async function getLiteParse(maxPages: number, keepHeadersFooters: boolean) {
  if (!liteParseCtor) {
    const mod = await import('@llamaindex/liteparse');
    liteParseCtor = mod.LiteParse;
  }
  return new liteParseCtor({
    ocrEnabled: false,
    outputFormat: 'markdown',
    imageMode: 'off',
    continueOnPageError: true,
    maxPages,
    keepHeadersFooters,
    quiet: true,
  });
}

async function ensureAnydocWasm(): Promise<AnyDocModule> {
  if (anydocModule) return anydocModule;
  const mod = await import('@firecrawl/anydoc-wasm');
  const wasmPath = requireFromHere.resolve('@firecrawl/anydoc-wasm/anydoc_wasm_bg.wasm');
  await mod.default({ module_or_path: fs.readFileSync(wasmPath) });
  anydocModule = mod;
  return mod;
}

type BoundedReadResult =
  | { ok: true; bytes: Buffer; sizeBytes: number }
  | { ok: false; code: FileExtractionErrorCode; message: string; sizeBytes?: number };

function readFileBounded(filePath: string, maxFileBytes: number): BoundedReadResult {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: 'extraction_failed', message: '指定路徑不是一般檔案。' };
    }
    if (stat.size > maxFileBytes) {
      return {
        ok: false,
        code: 'file_too_large',
        message: `檔案大小超過上限（${stat.size} > ${maxFileBytes} bytes）。`,
        sizeBytes: stat.size,
      };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkSize = 256 * 1024;
    for (;;) {
      const toRead = Math.min(chunkSize, maxFileBytes + 1 - totalRead);
      if (toRead <= 0) break;
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > maxFileBytes) {
        return {
          ok: false,
          code: 'file_too_large',
          message: `檔案讀取時超過大小上限（>${maxFileBytes} bytes）。`,
          sizeBytes: totalRead,
        };
      }
      chunks.push(n === toRead ? buf : buf.subarray(0, n));
    }
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    return { ok: true, bytes, sizeBytes: totalRead };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'extraction_failed', message: `無法讀取檔案（${detail}）。` };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { }
    }
  }
}

function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function elapsedSince(t0: number): number {
  return Math.round((performance.now() - t0) * 10) / 10;
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return null;
}

function classifyError(error: unknown): { code: FileExtractionErrorCode; message: string } {
  if (error instanceof CollectorError && error.code === 'no_content') {
    return { code: 'no_extractable_text', message: '這份 HTML 檔案沒有可擷取的正文內容。' };
  }
  const rawCode = errorCodeOf(error);
  const msg = error instanceof Error ? error.message : String(error);
  if (rawCode === 'encrypted' || /password\s+required|encrypted|incorrect\s+password/iu.test(msg)) {
    return { code: 'encrypted_file', message: msg };
  }
  if (rawCode === 'unsupported') {
    return { code: 'unsupported_format', message: msg };
  }
  if (rawCode === 'resourceLimit' || /max_entry_bytes|max_xml_nodes|resource\s*limit/iu.test(msg)) {
    return { code: 'output_too_large', message: msg };
  }
  if (rawCode === 'malformed' || /corrupt|invalid\s+pdf|malformed|cannot\s+open|failed\s+to\s+load/iu.test(msg)) {
    return { code: 'malformed_file', message: msg };
  }
  return { code: 'extraction_failed', message: msg };
}

function stripLeadingTitle(markdown: string, title: string | null): string {
  if (!title) return markdown;
  const [first, ...rest] = markdown.split('\n\n');
  const heading = first?.match(/^#{1,6}\s+(.+)$/u)?.[1]?.trim();
  return heading === title ? rest.join('\n\n') : markdown;
}

function fallbackHtmlTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]{0,500}?)<\/title>/iu.exec(html);
  if (!match?.[1]) return null;
  const text = htmlToText(match[1]).replace(/\s+/gu, ' ').trim();
  return text || null;
}

async function extractLocalHtml(html: string): Promise<{ title: string | null; markdown: string }> {
  try {
    const article = await readArticle(html, LOCAL_HTML_BASE);
    return { title: article.title, markdown: article.markdown };
  } catch (error) {
    if (!(error instanceof CollectorError) || error.code !== 'no_content') throw error;
  }

  let title: string | null = null;
  try {
    title = (await readPageInfo(html, LOCAL_HTML_BASE)).title;
  } catch (error) {
    if (!(error instanceof CollectorError) || error.code !== 'no_content') throw error;
  }
  title ??= fallbackHtmlTitle(html);

  const withoutHead = html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/giu, '');
  const converted = await htmlToMarkdown(withoutHead, LOCAL_HTML_BASE);
  return { title, markdown: stripLeadingTitle(converted, title) };
}

export async function convertDocument(filePath: string, options: FileExtractionOptions = {}): Promise<FileExtractionResult> {
  const t0 = performance.now();
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxOutputChars = options.maxOutputChars === undefined ? MAX_OUTPUT_CHARS : options.maxOutputChars;
  const maxPdfPages = options.maxPdfPages ?? MAX_PDF_PAGES;
  const keepHeadersFooters = Boolean(options.keepHeadersFooters);
  const returnMarkdown = options.returnMarkdown !== false;
  const measurePostProcessEffect = Boolean(options.measurePostProcessEffect);
  const displayName = options.fileName ?? filePath;

  const read = readFileBounded(filePath, maxFileBytes);
  if (!read.ok) {
    return {
      ok: false,
      code: read.code,
      message: read.message,
      engine: null,
      ...(read.sizeBytes !== undefined ? { sourceBytes: read.sizeBytes } : {}),
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  const { bytes, sizeBytes } = read;
  const sourceSha256 = sha256Hex(bytes);
  const detected = sniffKind(bytes, displayName);

  if (detected.kind === 'encrypted_office') {
    return {
      ok: false,
      code: 'encrypted_file',
      message: '這份 Office 檔案已加密（需要開啟密碼）。',
      engine: 'anydoc-wasm',
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  if (detected.kind === 'unsupported') {
    return {
      ok: false,
      code: 'unsupported_format',
      message: `不支援的檔案格式（.${detected.ext || '無副檔名'}）。`,
      engine: null,
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  if (detected.kind === 'pdf' && detected.sniffed === 'pdf-invalid-header') {
    return {
      ok: false,
      code: 'malformed_file',
      message: '這份 PDF 檔頭無效或檔案已損毀。',
      engine: 'liteparse',
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  const warnings: string[] = [];
  let rawMarkdown = '';
  let engineUsed = '';
  let pages: FileExtractionPages | null = null;
  let textEncoding: string | null = null;
  let extractedTitle: string | null = null;

  try {
    if (detected.kind === 'pdf') {
      engineUsed = 'liteparse';
      const parser = await getLiteParse(maxPdfPages, keepHeadersFooters);
      const res = await parser.parse(bytes);
      const parsedPages = Array.isArray(res.pages) ? res.pages : [];
      const totalPages = typeof res.totalPages === 'number' ? res.totalPages : parsedPages.length;
      const pageErrors = Array.isArray(res.pageErrors) ? res.pageErrors : [];
      const truncated = totalPages > maxPdfPages;
      let fallbackTextPages = 0;
      const pageTexts = parsedPages.map((page) => {
        const md = (page.markdown || '').trim();
        if (md.length > 0) return md;
        const txt = (page.text || '').trim();
        if (txt.length > 0) fallbackTextPages += 1;
        return txt;
      });
      const nonEmptyPages = pageTexts.filter((s) => s.length > 0).length;
      pages = {
        total: totalPages,
        parsed: parsedPages.length,
        nonEmpty: nonEmptyPages,
        pageErrors: pageErrors.length,
        fallbackTextPages,
        truncated,
      };
      if (truncated) {
        return {
          ok: false,
          code: 'too_many_pages',
          message: `這份 PDF 超過 ${maxPdfPages} 頁上限（共 ${totalPages} 頁）。`,
          engine: engineUsed,
          detected,
          sourceBytes: sizeBytes,
          sourceSha256,
          pages,
          elapsedMs: elapsedSince(t0),
          workerRssMB: null,
        };
      }
      rawMarkdown = pageTexts.filter((s) => s.length > 0).join('\n\n');
      if (!rawMarkdown) {
        return {
          ok: false,
          code: 'no_extractable_text',
          message: '這份 PDF 沒有可擷取的文字層（可能是掃描檔）。',
          engine: engineUsed,
          detected,
          sourceBytes: sizeBytes,
          sourceSha256,
          pages,
          elapsedMs: elapsedSince(t0),
          workerRssMB: null,
        };
      }
      if (pageErrors.length > 0) {
        warnings.push(`page_errors:${pageErrors.length}`);
      }
      if (totalPages >= 5 && nonEmptyPages / totalPages < 0.7) {
        warnings.push(`partial_text_pages:${nonEmptyPages}/${totalPages}`);
      }
    } else if (detected.kind === 'office') {
      engineUsed = 'anydoc-wasm';
      const mod = await ensureAnydocWasm();
      rawMarkdown = mod.toMarkdownBytes(bytes, null);
    } else if (detected.kind === 'csv') {
      engineUsed = 'anydoc-wasm';
      const decoded = decodeTextBytes(bytes);
      if (!decoded.ok) {
        return {
          ok: false,
          code: decoded.code,
          message: decoded.message,
          engine: engineUsed,
          detected,
          sourceBytes: sizeBytes,
          sourceSha256,
          elapsedMs: elapsedSince(t0),
          workerRssMB: null,
        };
      }
      textEncoding = decoded.encoding;
      if (textEncoding === 'big5') warnings.push('decoded_as_big5');
      const mod = await ensureAnydocWasm();
      rawMarkdown = mod.toMarkdownBytes(Buffer.from(decoded.text, 'utf8'), 'csv');
    } else if (detected.kind === 'html') {
      engineUsed = 'readability';
      const decoded = decodeTextBytes(bytes);
      if (!decoded.ok) {
        return {
          ok: false,
          code: decoded.code,
          message: decoded.message,
          engine: engineUsed,
          detected,
          sourceBytes: sizeBytes,
          sourceSha256,
          elapsedMs: elapsedSince(t0),
          workerRssMB: null,
        };
      }
      textEncoding = decoded.encoding;
      if (textEncoding === 'big5') warnings.push('decoded_as_big5');
      const extracted = await extractLocalHtml(decoded.text);
      extractedTitle = extracted.title;
      rawMarkdown = extracted.markdown;
    } else if (detected.kind === 'text') {
      engineUsed = 'plain-text';
      const decoded = decodeTextBytes(bytes);
      if (!decoded.ok) {
        return {
          ok: false,
          code: decoded.code,
          message: decoded.message,
          engine: engineUsed,
          detected,
          sourceBytes: sizeBytes,
          sourceSha256,
          elapsedMs: elapsedSince(t0),
          workerRssMB: null,
        };
      }
      textEncoding = decoded.encoding;
      if (textEncoding === 'big5') warnings.push('decoded_as_big5');
      rawMarkdown = decoded.text;
    }
  } catch (error) {
    const classified = classifyError(error);
    return {
      ok: false,
      code: classified.code,
      message: classified.message,
      engine: engineUsed || null,
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  const applyPostProcess = detected.kind === 'pdf' || detected.kind === 'office';
  const markdown = applyPostProcess ? normalizeMarkdown(rawMarkdown) : rawMarkdown;

  if (!markdown.trim()) {
    return {
      ok: false,
      code: 'no_extractable_text',
      message: '這份檔案沒有可擷取的文字內容。',
      engine: engineUsed || null,
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      pages,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  if (maxOutputChars !== null && markdown.length > maxOutputChars) {
    return {
      ok: false,
      code: 'output_too_large',
      message: `內容超過 ${maxOutputChars.toLocaleString('en-US')} 字元上限（${markdown.length.toLocaleString('en-US')} 字元）。`,
      engine: engineUsed || null,
      detected,
      sourceBytes: sizeBytes,
      sourceSha256,
      outputChars: markdown.length,
      pages,
      elapsedMs: elapsedSince(t0),
      workerRssMB: null,
    };
  }

  let postProcessEffect: PostProcessEffect | null = null;
  if (measurePostProcessEffect && applyPostProcess) {
    const rawTrimmed = rawMarkdown.replace(/\n{3,}/gu, '\n\n').trim();
    postProcessEffect = {
      normalizeInlineHtmlChanged: markdown !== rawTrimmed,
    };
  }

  const quality = analyzeMarkdown(markdown);
  const outputSha256 = sha256Hex(markdown);

  if (quality.replacementChars > 0) {
    const ratio = quality.chars > 0 ? quality.replacementChars / quality.chars : 0;
    if (ratio >= 0.01) {
      warnings.push(`high_replacement_chars:${quality.replacementChars}/${quality.chars}`);
    }
  }

  return {
    ok: true,
    engine: engineUsed,
    detected,
    textEncoding,
    extractedTitle,
    sourceBytes: sizeBytes,
    sourceSha256,
    outputSha256,
    pages,
    warnings,
    markdown: returnMarkdown ? markdown : null,
    postProcessEffect,
    quality,
    elapsedMs: elapsedSince(t0),
    workerRssMB: null,
  };
}
