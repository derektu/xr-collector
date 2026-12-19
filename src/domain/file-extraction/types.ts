import type { Timers } from '../../shared/lib/time.js';
import type { WorkerSpawner } from '../../shared/lib/worker-process-types.js';

/** Machine-readable failure codes returned by file extraction. */
export type FileExtractionErrorCode =
  | 'unsupported_format'
  | 'file_too_large'
  | 'too_many_pages'
  | 'output_too_large'
  | 'encrypted_file'
  | 'no_extractable_text'
  | 'malformed_file'
  | 'unsupported_encoding'
  | 'extraction_timeout'
  | 'extraction_failed';

/** Detected file kind and container sniff result. */
export interface DetectedFileKind {
  kind: 'pdf' | 'office' | 'encrypted_office' | 'csv' | 'html' | 'text' | 'unsupported';
  ext: string;
  sniffed: string | null;
}

/** Page-level summary for PDF extraction. */
export interface FileExtractionPages {
  total: number;
  parsed: number;
  nonEmpty: number;
  pageErrors: number;
  fallbackTextPages: number;
  truncated: boolean;
}

/** Structural quality metrics computed from extracted Markdown. */
export interface FileExtractionQuality {
  chars: number;
  lines: number;
  headings: number;
  tableRows: number;
  tableDataRows: number;
  images: number;
  internalImages: number;
  replacementChars: number;
  cjkChars: number;
  rawHtmlTags: Record<string, number>;
  targetHtmlTags: Record<string, number>;
}

/** Whether post-processing altered the extracted output. */
export interface PostProcessEffect {
  normalizeInlineHtmlChanged: boolean;
}

/** Options controlling a single file conversion. */
export interface FileExtractionOptions {
  fileName?: string;
  maxFileBytes?: number;
  maxOutputChars?: number | null;
  maxPdfPages?: number;
  keepHeadersFooters?: boolean;
  timeoutMs?: number;
  returnMarkdown?: boolean;
  measurePostProcessEffect?: boolean;
  signal?: AbortSignal;
}

/** Shared fields of a successful file extraction, before choosing whether Markdown is included. */
export interface FileExtractionSummarySuccess {
  ok: true;
  engine: string;
  detected: DetectedFileKind;
  textEncoding: string | null;
  extractedTitle: string | null;
  sourceBytes: number;
  sourceSha256: string;
  outputSha256: string;
  pages: FileExtractionPages | null;
  warnings: string[];
  postProcessEffect: PostProcessEffect | null;
  quality: FileExtractionQuality;
  elapsedMs: number;
  workerRssMB: number | null;
}

/** Successful file extraction outcome carrying the extracted Markdown body. */
export interface FileExtractionSuccess extends FileExtractionSummarySuccess {
  markdown: string;
}

/** Successful file extraction outcome requested with `returnMarkdown: false` for corpus metrics. */
export interface FileExtractionMetricsOnly extends FileExtractionSummarySuccess {
  markdown: null;
}

/** Failed file extraction outcome. */
export interface FileExtractionFailure {
  ok: false;
  code: FileExtractionErrorCode;
  message: string;
  engine: string | null;
  detected: DetectedFileKind | null;
  sourceBytes: number | null;
  sourceSha256: string | null;
  outputChars: number | null;
  pages: FileExtractionPages | null;
  exitCode: number | null;
  signal: string | null;
  stderr: string | null;
  elapsedMs: number;
  workerRssMB: number | null;
}

/** Outcome of extracting one file with its Markdown body. */
export type FileExtractionResult = FileExtractionSuccess | FileExtractionFailure;

/** Outcome of extracting one file, including the metrics-only mode (`returnMarkdown: false`). */
export type FileExtractionOutcome = FileExtractionSuccess | FileExtractionMetricsOnly | FileExtractionFailure;

/** Runtime counters of a `FileExtractor`. */
export interface FileExtractorStats {
  concurrency: number;
  queued: number;
  spawns: number;
  crashes: number;
  timeouts: number;
}

/** Options for creating an isolated per-file extractor. */
export interface FileExtractorOptions {
  concurrency?: number;
  timeoutMs?: number;
  maxFileBytes?: number;
  maxOutputChars?: number | null;
  maxPdfPages?: number;
  spawnWorker?: WorkerSpawner;
  timers?: Timers;
}

/** Extracts local files in isolated per-file child processes. */
export interface FileExtractor {
  extract(filePath: string, options: FileExtractionOptions & { returnMarkdown: false }): Promise<FileExtractionMetricsOnly | FileExtractionFailure>;
  extract(filePath: string, options?: FileExtractionOptions & { returnMarkdown?: true }): Promise<FileExtractionResult>;
  stats(): FileExtractorStats;
  close(): Promise<void>;
}
