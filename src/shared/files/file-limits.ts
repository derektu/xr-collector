import { sanitizeTitle } from '../documents/document-text.js';

/** Largest raw file accepted for local file import (50 MiB). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Largest extracted Markdown body accepted, in UTF-16 code units (2,000,000). */
export const MAX_OUTPUT_CHARS = 2_000_000;

/** Largest PDF page count accepted without truncation. */
export const MAX_PDF_PAGES = 1_000;

/** Lowercase file extensions accepted by local file import, without a leading dot. */
export const SUPPORTED_FILE_EXTENSIONS = [
  'pdf',
  'docx',
  'doc',
  'xlsx',
  'xls',
  'pptx',
  'ppt',
  'csv',
  'html',
  'htm',
  'md',
  'markdown',
  'txt',
] as const;

/** A lowercase extension accepted by local file import. */
export type SupportedFileExtension = (typeof SUPPORTED_FILE_EXTENSIONS)[number];

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_FILE_EXTENSIONS);

/** Lowercase extension of a file name or path without the leading dot; empty when absent. */
export function fileExtensionOf(fileName: string): string {
  const slash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
  const base = slash >= 0 ? fileName.slice(slash + 1) : fileName;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** Whether `extension` (without leading dot, case-insensitive) is supported for local file import. */
export function isSupportedFileExtension(extension: string): extension is SupportedFileExtension {
  return SUPPORTED_SET.has(extension.toLowerCase());
}

/** Base file name without its trailing extension, used as the default document title. */
export function titleFromFileName(fileName: string): string {
  const slash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
  const base = (slash >= 0 ? fileName.slice(slash + 1) : fileName).trim();
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return sanitizeTitle(stem, Number.POSITIVE_INFINITY) ?? '未命名檔案';
}

/** Compact human-readable byte size (B / KB / MB). */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
