import type { FileExtractionErrorCode, FileExtractionFailure } from './types.js';

export type FailureOverrides = Partial<Omit<FileExtractionFailure, 'ok' | 'code' | 'message'>>;

export function extractionFailure(
  code: FileExtractionErrorCode,
  message: string,
  fields: FailureOverrides = {},
): FileExtractionFailure {
  return {
    ok: false,
    code,
    message,
    engine: fields.engine ?? null,
    detected: fields.detected ?? null,
    sourceBytes: fields.sourceBytes ?? null,
    sourceSha256: fields.sourceSha256 ?? null,
    outputChars: fields.outputChars ?? null,
    pages: fields.pages ?? null,
    exitCode: fields.exitCode ?? null,
    signal: fields.signal ?? null,
    stderr: fields.stderr ?? null,
    elapsedMs: fields.elapsedMs ?? 0,
    workerRssMB: fields.workerRssMB ?? null,
  };
}
