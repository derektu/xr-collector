import { titleFromFileName } from '../../../shared/files/file-limits.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isRecord } from '../../../shared/lib/records.js';
import type {
  FileImportingPlugin,
  PluginRuntime,
  ProvidedFile,
  SourceDefinition,
} from '../../../shared/sources/source-contract.js';
import { createFileExtractor, type FileExtractionErrorCode, type FileExtractor } from '../../file-extraction/index.js';
import { fileDeclaration, fileDetails, fileImportDeclaration, type FileDocumentMetadata } from './shared.js';

const MAX_TITLE_LENGTH = 300;

interface StoredFileMetadata {
  file_name: string;
  original_format: string;
  size_bytes: number;
}

const FILE_ERROR_STATUS: Readonly<Record<FileExtractionErrorCode, number>> = {
  unsupported_format: 422,
  file_too_large: 413,
  too_many_pages: 422,
  output_too_large: 422,
  encrypted_file: 422,
  no_extractable_text: 422,
  malformed_file: 422,
  unsupported_encoding: 422,
  extraction_timeout: 504,
  extraction_failed: 500,
};

function sanitizeTitle(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_TITLE_LENGTH ? cleaned.slice(0, MAX_TITLE_LENGTH).trim() : cleaned;
}

export const fileDefinition = {
  ...fileDeclaration,
  errorStatus: FILE_ERROR_STATUS,
  frontmatter: {
    write(details) {
      if (details === null) return {};
      const file = fileDetails(details);
      if (!file) throw new Error('Invalid file document metadata');
      const stored: StoredFileMetadata = {
        file_name: file.fileName,
        original_format: file.originalFormat,
        size_bytes: file.sizeBytes,
      };
      return { file: stored };
    },
    read(collector) {
      const raw = Object.hasOwn(collector, 'file') ? collector.file : undefined;
      if (raw === undefined || raw === null) return null;
      if (!isRecord(raw)) throw new Error('Invalid file document metadata');
      const fileName = Object.hasOwn(raw, 'file_name') ? raw.file_name : undefined;
      const originalFormat = Object.hasOwn(raw, 'original_format') ? raw.original_format : undefined;
      const sizeBytes = Object.hasOwn(raw, 'size_bytes') ? raw.size_bytes : undefined;
      const details = fileDetails({ fileName, originalFormat, sizeBytes });
      if (!details) throw new Error('Invalid file document metadata');
      return details;
    },
  },
} satisfies SourceDefinition;

export function filePlugin(extractor: FileExtractor): FileImportingPlugin {
  return {
    ...fileDefinition,
    fileImport: {
      ...fileImportDeclaration,
      async captureFile(file: ProvidedFile, signal?: AbortSignal) {
        const result = await extractor.extract(file.filePath, {
          fileName: file.fileName,
          ...(signal ? { signal } : {}),
        });
        if (!result.ok) {
          throw new CollectorError(
            result.code,
            result.message,
            result.stderr ? { detail: result.stderr } : undefined,
          );
        }
        const details: FileDocumentMetadata = {
          fileName: file.fileName,
          originalFormat: result.detected.ext,
          sizeBytes: result.sourceBytes,
        };
        const title = sanitizeTitle(result.extractedTitle) ?? titleFromFileName(file.fileName);
        return {
          key: result.sourceSha256.slice(0, 16),
          title,
          bodyMarkdown: result.markdown,
          details,
          warnings: result.warnings,
        };
      },
      close: () => extractor.close(),
    },
  };
}

export function createFilePlugin(runtime: PluginRuntime): FileImportingPlugin {
  const extractor = createFileExtractor(runtime.spawnWorker ? { spawnWorker: runtime.spawnWorker } : {});
  return filePlugin(extractor);
}
