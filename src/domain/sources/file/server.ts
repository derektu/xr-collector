import { sanitizeTitle } from '../../../shared/documents/document-text.js';
import { titleFromFileName } from '../../../shared/files/file-limits.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { isRecord } from '../../../shared/lib/records.js';
import { defineSource } from '../../../shared/sources/define-source.js';
import type {
  FileImportingPlugin,
  PluginRuntime,
  ProvidedFile,
} from '../../../shared/sources/source-contract.js';
import { createFileExtractor, type FileExtractionErrorCode, type FileExtractor } from '../../file-extraction/index.js';
import { fileDeclaration, fileDetails, type FileDocumentMetadata } from './shared.js';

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

const INVALID_FILE_METADATA = 'Invalid file document metadata';

const fileSource = defineSource({
  ...fileDeclaration,
  errorStatus: FILE_ERROR_STATUS,
  details: {
    allowNull: true,
    parse: fileDetails,
    errorMessage: INVALID_FILE_METADATA,
    write(details) {
      const stored: StoredFileMetadata = {
        file_name: details.fileName,
        original_format: details.originalFormat,
        size_bytes: details.sizeBytes,
      };
      return { file: stored };
    },
    read(collector) {
      const raw = Object.hasOwn(collector, 'file') ? collector.file : undefined;
      if (raw === undefined || raw === null) return null;
      if (!isRecord(raw)) throw new Error(INVALID_FILE_METADATA);
      const fileName = Object.hasOwn(raw, 'file_name') ? raw.file_name : undefined;
      const originalFormat = Object.hasOwn(raw, 'original_format') ? raw.original_format : undefined;
      const sizeBytes = Object.hasOwn(raw, 'size_bytes') ? raw.size_bytes : undefined;
      const details = fileDetails({ fileName, originalFormat, sizeBytes });
      if (!details) throw new Error(INVALID_FILE_METADATA);
      return details;
    },
  },
});

export const fileDefinition = fileSource.definition;

export function filePlugin(extractor: FileExtractor): FileImportingPlugin {
  return fileSource.plugin({
    fileImport: {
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
  });
}

export function createFilePlugin(runtime: PluginRuntime): FileImportingPlugin {
  const extractor = createFileExtractor(runtime.spawnWorker ? { spawnWorker: runtime.spawnWorker } : {});
  return filePlugin(extractor);
}
