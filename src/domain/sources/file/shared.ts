import { formatFileSize, MAX_FILE_BYTES, SUPPORTED_FILE_EXTENSIONS } from '../../../shared/files/file-limits.js';
import type { FileImportDeclaration, SourcePluginDeclaration } from '../../../shared/sources/source-contract.js';

export const FILE_KEY_PATTERN = /^[0-9a-f]{16}$/u;

export interface FileDocumentMetadata {
  fileName: string;
  originalFormat: string;
  sizeBytes: number;
}

declare module '../../../shared/documents/document-types.js' {
  interface DocumentDetails {
    file?: FileDocumentMetadata;
  }
}

export function fileDetailLine(details: FileDocumentMetadata | undefined): string | null {
  if (!details) return null;
  return `${details.fileName}・${formatFileSize(details.sizeBytes)}`;
}

export const fileImportDeclaration: FileImportDeclaration = {
  extensions: SUPPORTED_FILE_EXTENSIONS,
  maxFileBytes: MAX_FILE_BYTES,
};

export const fileDeclaration = {
  id: 'file',
  label: '檔案',
  icon: 'file',
  item: {
    noun: '檔案',
    measureWord: '份',
    keyPattern: FILE_KEY_PATTERN,
    documentType: 'File',
  },
  documentDetailLine: (document) => fileDetailLine(document.file),
  failureLabels: {
    unsupported_format: '不支援',
    file_too_large: '超過上限',
    too_many_pages: '超過上限',
    output_too_large: '超過上限',
    encrypted_file: '需要密碼',
    no_extractable_text: '無可擷取文字',
    malformed_file: '檔案損毀',
    unsupported_encoding: '無法解碼',
    extraction_timeout: '轉換逾時',
    extraction_failed: '擷取失敗',
  },
  fileImport: fileImportDeclaration,
} satisfies SourcePluginDeclaration;
