import type { NewDocument } from '../../shared/documents/document-vault.js';
import type { ProvidedFile, SourcePlugin } from '../../shared/sources/source-contract.js';
import { importsFiles } from '../../shared/sources/source-registry.js';

/** Captures a document from a local file using the registered file-importing plugin. */
export interface ProvidedFileCapturer {
  capture(file: ProvidedFile, signal?: AbortSignal): Promise<{ document: NewDocument; warnings: string[] }>;
  close(): Promise<void>;
}

/** The local-file capturer of `plugins`, or null when no plugin declares `fileImport`. */
export function providedFileCapturer(plugins: readonly SourcePlugin[]): ProvidedFileCapturer | null {
  const plugin = plugins.find(importsFiles);
  if (!plugin) return null;
  return {
    async capture(file, signal) {
      const captured = await plugin.fileImport.captureFile(file, signal);
      return {
        document: {
          sourceType: plugin.id,
          key: captured.key,
          sourceUrl: null,
          title: captured.title,
          publisher: null,
          publishedAt: null,
          bodyMarkdown: captured.bodyMarkdown,
          contentExtent: 'full',
          details: captured.details,
        },
        warnings: captured.warnings,
      };
    },
    async close() {
      await plugin.fileImport.close?.();
    },
  };
}
