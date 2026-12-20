import { fileExtensionOf, formatFileSize } from '../../../shared/files/file-limits.js';
import type { FileImportDeclaration } from '../../../shared/sources/source-contract.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';

export interface FileEntryBase {
  id: number;
  file: File;
  name: string;
  ext: string;
  sizeLabel: string;
}

export type FileEntry = FileEntryBase & (
  | { status: 'ready' | 'queued' | 'running' }
  | { status: 'invalid'; invalidLabel: string }
  | { status: 'created' | 'existing'; documentId: string }
  | { status: 'failed'; errorLabel: string; errorReason: string }
);

export type FileEntryStatus = FileEntry['status'];

export const UPLOAD_CONCURRENCY = 2;

export function fileImportConfig(declarations: SourceDeclarations): {
  extensions: ReadonlySet<string>;
  accept: string;
  maxFileBytes: number;
  failureLabels: Readonly<Record<string, string>>;
} {
  const declaration = declarations.fileImporting[0];
  const fileImport: FileImportDeclaration | undefined = declaration?.fileImport;
  const list = fileImport?.extensions ?? [];
  return {
    extensions: new Set(list.map((ext) => ext.toLowerCase())),
    accept: list.map((ext) => `.${ext}`).join(','),
    maxFileBytes: fileImport?.maxFileBytes ?? 50 * 1024 * 1024,
    failureLabels: declaration?.failureLabels ?? {},
  };
}

export function formatFileSizeLimit(maxFileBytes: number): string {
  const mib = 1024 * 1024;
  if (maxFileBytes >= mib && maxFileBytes % mib === 0) {
    return `${maxFileBytes / mib} MB`;
  }
  return formatFileSize(maxFileBytes);
}

export function createFileEntries(
  files: readonly File[],
  nextId: () => number,
  config: { extensions: ReadonlySet<string>; maxFileBytes: number },
): FileEntry[] {
  const limitLabel = `超過 ${formatFileSizeLimit(config.maxFileBytes)}`;
  return files.map((file) => {
    const ext = fileExtensionOf(file.name);
    const tooLarge = file.size > config.maxFileBytes;
    const supported = ext !== '' && config.extensions.has(ext);
    const invalidLabel = tooLarge ? limitLabel : !supported ? '不支援' : null;
    const base: FileEntryBase = {
      id: nextId(),
      file,
      name: file.name,
      ext: ext || '?',
      sizeLabel: formatFileSize(file.size),
    };
    return invalidLabel
      ? { ...base, status: 'invalid', invalidLabel }
      : { ...base, status: 'ready' };
  });
}

export function fileFailureLabel(code: string, failureLabels: Readonly<Record<string, string>>): string {
  return failureLabels[code] ?? '擷取失敗';
}

export function formatImportSummary(entries: readonly Pick<FileEntry, 'status'>[]): string {
  let created = 0;
  let existing = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.status === 'created') created += 1;
    else if (entry.status === 'existing') existing += 1;
    else if (entry.status === 'failed') failed += 1;
  }
  const parts: string[] = [];
  if (created > 0) parts.push(`已加入 ${created} 份`);
  if (existing > 0) parts.push(`已存在 ${existing} 份`);
  if (failed > 0) parts.push(`失敗 ${failed} 份`);
  return parts.join(' · ');
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const iterator = items.values();
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      if (signal?.aborted) return;
      const next = iterator.next();
      if (next.done) return;
      await worker(next.value);
    }
  });
  await Promise.all(runners);
}
