import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { NewJobEvent } from '../../shared/activity/activity-types.js';
import type { EventType } from '../../shared/activity/event-catalog.js';
import type { NoteChange } from '../../shared/api/changes.js';
import type { TranscriptSearch } from '../../shared/api/search-types.js';
import { CollectorError } from '../../shared/lib/collector-error.js';
import { errorCode } from '../../shared/lib/errors.js';
import { placeNewFile, replaceFile } from '../../shared/lib/json-file.js';
import { waitUntil } from '../../shared/lib/time.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import type {
  ChangeCounts, ExportCompletedStatus, ExportResult, ExportSuggestion, ImportMode, ImportPreview, ImportResult, PartialImportFailure,
  RelocationResult, TransferStatus, TransferStatusContext,
} from '../../shared/vault/vault-types.js';
import { documentIdFromPath } from './documents/document-paths.js';
import { createNewVault, newVaultFolder } from './new-vault.js';
import type { OpenedVault } from './opened-vault.js';
import {
  VaultOperationLock, type OperationFailure, type OperationReporter,
} from './operation-lock.js';
import { backupFileName, checkExportFile, checkPackageFile, exportFileName, isSameFolder } from './exchange/transfer-files.js';
import { inspectVaultDirectory, notAVault } from './vault-directory.js';
import { stageImport } from './exchange/vault-import.js';
import { chosenKeys, compareItems, itemStates, planChanges, type Comparison } from './exchange/vault-merge.js';
import {
  checkPackageContent, machineName, openPackage, registeredFiles, registeredSource, vaultFiles, writePackage, type PackageReader,
} from './exchange/vault-package.js';
import type { VaultSelection } from './vault-selection.js';
import type { LogWriter } from '../../shared/log/log-types.js';

export interface PreparedVault {
  activate(): ReplacedVault;
  discard(): Promise<void>;
}

export interface ReplacedVault {
  readonly root: string;
  settle(reason: string): Promise<{ interruptedJobs: number; resumedJobs: number }>;
}

export interface OperationsHost {
  current(): { vault: OpenedVault; search: TranscriptSearch };
  hold(): Promise<() => void>;
  idle(): Promise<void>;
  suspend(value: boolean): void;
  event(entry: NewJobEvent): void;
  flushJobs(): Promise<void>;
  reloadSchedule(): Promise<void>;
  prepare(root: string): Promise<PreparedVault>;
}

export interface VaultOperationsOptions {
  sources: SourceRegistry;
  selection: VaultSelection;
  exportFolder: string;
  backupFolder: string;
  createdBy: string;
  fixedLocation?: boolean;
  noteChange: NoteChange;
  log: LogWriter;
}

interface Preview { value: ImportPreview; comparison: Comparison; file: string; digest: string }

class PartialImport extends Error {
  constructor(readonly mode: ImportMode, readonly backupPath: string, cause: unknown) {
    super('An import stopped while it put files in place', { cause });
  }
}

export class VaultOperations {
  private readonly lock: VaultOperationLock;
  private preview: Preview | null = null;

  constructor(private readonly options: VaultOperationsOptions, private readonly host: OperationsHost) {
    this.lock = new VaultOperationLock({
      hold: () => host.hold(),
      idle: () => host.idle(),
      suspend: (value) => host.suspend(value),
      changed: () => {
        const status = this.lock.status();
        options.noteChange({ kind: 'vault', scope: 'transfer' });
        const changedContents = status.state === 'completed'
          ? status.operation !== 'export' && status.operation !== 'preview'
          : status.state === 'error' && status.partialImport !== null;
        if (changedContents) options.noteChange({ kind: 'vault', scope: 'contents' });
      },
    });
  }

  status(): TransferStatus {
    return { ...this.lock.status(), ...this.statusContext() };
  }

  private statusContext(): TransferStatusContext {
    const problem = this.relocationProblem();
    return {
      vaultPath: this.host.current().vault.root,
      relocationUnavailable: problem ? { code: problem.code, message: problem.message } : null,
    };
  }

  private relocationProblem(): CollectorError | null {
    if (this.options.fixedLocation) {
      return new CollectorError('vault_location_fixed', '這次啟動指定了固定的知識庫位置，無法建立或開啟其他知識庫。');
    }
    return null;
  }

  /** Throws `vault_busy` while an operation runs; otherwise the request holds a write lease until it calls the returned release. */
  enterWrite(): () => void { return this.lock.enterWrite(); }

  /** Resolves once the operation under way has published its final state and the job records it changed are written. */
  async finished(): Promise<void> {
    await this.lock.finished();
    await this.host.flushJobs();
  }

  exportSuggestion(): ExportSuggestion {
    const folder = this.options.exportFolder;
    return { folder, path: path.join(folder, exportFileName(new Date())) };
  }

  async exportTo(file?: unknown, overwrite = false): Promise<ExportCompletedStatus> {
    const requested = file ?? this.exportSuggestion().path;
    const intoExportFolder = typeof requested === 'string' && path.isAbsolute(requested)
      && path.dirname(path.resolve(requested)) === path.resolve(this.options.exportFolder);
    if (intoExportFolder) {
      await mkdir(this.options.exportFolder, { recursive: true });
    }
    const target = await checkExportFile(requested, overwrite);
    const completed = await this.lock.start({
      operation: 'export',
      body: async (reporter) => {
        const temporary = `${target}.${randomUUID()}.tmp`;
        try {
          await this.pack(temporary, new Date(), reporter);
          if (overwrite) {
            await replaceFile(temporary, target);
          } else {
            try {
              await placeNewFile(temporary, target);
            } catch (error) {
              if (errorCode(error) === 'EEXIST') {
                throw new CollectorError('file_exists', `「${path.basename(target)}」已經存在。要取代它，請確認覆寫。`);
              }
              throw error;
            }
          }
        } finally {
          await removeTemporary(temporary, this.options.log);
        }
        const result: ExportResult = { exportPath: target, exportBytes: (await stat(target)).size };
        const message = `已匯出：${target}`;
        this.record('info', 'vault.exported', `已匯出知識庫：${target}`);
        return { value: { message, result }, message, result };
      },
      failed: (error) => this.failure(error, '匯出'),
    });
    return { state: 'completed', operation: 'export', ...completed, ...this.statusContext() };
  }

  private async pack(file: string, exportedAt: Date, reporter: OperationReporter): Promise<void> {
    reporter.progress('exporting', '正在匯出…');
    const { vault } = this.host.current();
    return writePackage(vault.root, this.options.sources, file, {
      createdBy: this.options.createdBy, exportedAt, source: { vaultId: vault.vaultId, machine: machineName(), folderName: path.basename(vault.root) },
    });
  }

  async previewImport(file: unknown): Promise<ImportPreview> {
    const source = await checkPackageFile(file);
    return this.lock.start({
      operation: 'preview',
      body: async (reporter) => {
        this.dropPreview();
        reporter.progress('validating', '正在檢查匯出檔…');
        const reader = await openPackage(source, this.options.sources);
        try {
          await checkPackageContent(reader, this.options.sources);
          reporter.progress('validating', '正在比對…');
          const comparison = await this.compare(reader);
          const { exportedAt, source: from } = reader.manifest;
          const value: ImportPreview = {
            id: randomUUID(),
            package: { fileName: path.basename(source), exportedAt: exportedAt ?? null, machine: from?.machine ?? null },
            merge: comparison.merge, replace: comparison.replace, localNewer: comparison.localNewer,
          };
          this.preview = { value, comparison, file: source, digest: reader.digest };
          return { value, message: '比對完成。' };
        } finally {
          reader.close();
        }
      },
      failed: (error) => this.failure(error, '匯入'),
    });
  }

  private async compare(reader: PackageReader): Promise<Comparison> {
    const sources = this.options.sources;
    const local = registeredSource(await registeredFiles(this.host.current().vault.root, sources));
    return compareItems(await itemStates(sources, local), await itemStates(sources, reader));
  }

  dropPreview(): void {
    this.preview = null;
  }

  cancelImport(id: string): void {
    if (this.lock.isLocked()) throw new CollectorError('vault_busy', '正在套用匯入，請等待結果。');
    if (!this.preview || this.preview.value.id !== id) throw new CollectorError('invalid_request', '比對已失效，請重新選擇匯入檔。');
    this.dropPreview();
    this.lock.setIdle('已取消匯入，資料未變更。');
  }

  applyImport(id: string, mode: unknown): TransferStatus {
    if (!this.preview || this.preview.value.id !== id) throw new CollectorError('invalid_request', '比對已失效，請重新選擇匯入檔。');
    if (mode !== 'merge' && mode !== 'replace') throw new CollectorError('invalid_request', 'mode 必須是 merge 或 replace。');
    const preview = this.preview;
    if (mode === 'merge' && !preview.comparison.mergeKeys.length) throw new CollectorError('invalid_request', '沒有需要匯入的內容。');
    if (mode === 'replace' && !preview.comparison.replaceKeys.length) throw new CollectorError('invalid_request', '本機內容已與匯入檔相同。');
    void this.lock.start({
      operation: 'import',
      body: (reporter) => this.importOnce(preview, mode, reporter),
      failed: (error) => this.failure(error, '匯入'),
    }).catch(() => undefined);
    this.dropPreview();
    return this.status();
  }

  private async backUp(reporter: OperationReporter): Promise<string> {
    const folder = this.options.backupFolder;
    await mkdir(folder, { recursive: true });
    const now = new Date();
    const name = backupFileName(now);
    const temporary = `${path.join(folder, name)}.${randomUUID()}.tmp`;
    try {
      await this.pack(temporary, now, reporter);
      return await placeUniqueFile(temporary, folder, name);
    } finally {
      await removeTemporary(temporary, this.options.log);
    }
  }

  private async importOnce(preview: Preview, mode: ImportMode, reporter: OperationReporter): Promise<{ value: void; message: string; result: ImportResult }> {
    const root = this.host.current().vault.root;
    reporter.progress('validating', '正在檢查本機資料…');
    let reader: PackageReader;
    try {
      reader = await openPackage(preview.file, this.options.sources);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'EISDIR') {
        throw new CollectorError('invalid_request', '匯出檔在比對後已變更，請重新選擇匯入檔。');
      }
      throw error;
    }
    try {
      if (reader.digest !== preview.digest) {
        throw new CollectorError('invalid_request', '匯出檔在比對後已變更，請重新選擇匯入檔。');
      }
      await checkPackageContent(reader, this.options.sources);
      const comparison = await this.compare(reader);
      const changes = await planChanges(this.options.sources, vaultFiles(root), reader, chosenKeys(comparison, mode), new Date().toISOString());
      const counts = mode === 'replace' ? comparison.replace : comparison.merge;
      reporter.progress('exporting', '正在匯出目前的內容…');
      const backup = await this.backUp(reporter);
      reporter.progress('extracting', '正在套用匯入的內容…', { completed: 0, total: changes.size });
      const staged = await stageImport(root, this.options.sources, reader, changes, this.options.log);
      try {
        await staged.place((done, total) => reporter.files(done, total));
      } catch (error) {
        await this.rescanDocuments();
        await this.host.reloadSchedule().catch((again: unknown) => this.options.log.write({ level: 'error', source: 'vault', message: 'Reloading the schedule after a partial import failed', error: again }));
        throw new PartialImport(mode, backup, error);
      }
      await this.rescanDocuments();
      reporter.progress('indexing', '正在更新搜尋索引…');
      try {
        await this.indexChanged(changes);
      } catch (error) {
        this.options.log.write({ level: 'error', source: 'vault', message: 'Updating the search index after an import failed', error });
      }
      try {
        await this.host.reloadSchedule();
      } catch (error) {
        this.options.log.write({ level: 'error', source: 'vault', message: 'Reloading the schedule after an import failed', error });
      }
      const summary = changeSummary(counts);
      const how = mode === 'replace' ? '已完全以匯入內容取代' : '匯入完成';
      const { fileName, machine } = preview.value.package;
      const file = machine ? `${fileName}，來自 ${machine}` : fileName;
      this.record('info', 'vault.imported', `${how}（${file}）：${summary}。匯入前的內容已備份到 ${backup}`);
      return {
        value: undefined, message: `${how}：${summary}。匯入前的內容已備份到 ${backup}`,
        result: { importMode: mode, imported: counts, writtenFiles: changes.size, backupPath: backup },
      };
    } finally {
      reader.close();
    }
  }

  private async rescanDocuments(): Promise<void> {
    await this.host.current().vault.documents.rescan().catch((error: unknown) => {
      this.options.log.write({ level: 'error', source: 'vault', message: 'Rescanning the documents after an import failed', error });
    });
  }

  private async indexChanged(changes: ReadonlyMap<string, unknown>): Promise<void> {
    const { vault: { documents: vault }, search } = this.host.current();
    for (const relative of changes.keys()) {
      const id = documentIdFromPath(this.options.sources, relative);
      if (!id) continue;
      const document = await vault.read(id).catch(() => null);
      if (document) await search.index(document);
      else await search.remove(id);
    }
  }

  async openOther(value: unknown): Promise<TransferStatus> {
    const problem = this.relocationProblem();
    if (problem) throw problem;
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) {
      throw new CollectorError('invalid_request', '請提供知識庫資料夾的完整路徑。');
    }
    const root = path.resolve(value);
    if (await isSameFolder(root, this.host.current().vault.root)) throw new CollectorError('invalid_request', '這就是目前使用中的知識庫。');
    const inspection = await inspectVaultDirectory(root, this.options.sources);
    if (inspection.kind !== 'existing') throw new CollectorError('vault_invalid', notAVault(inspection));
    this.dropPreview();
    void this.lock.start({
      operation: 'open',
      body: (reporter) => this.openOnce(inspection.path, reporter),
      failed: (error) => this.failure(error, '開啟其他知識庫'),
    }).catch(() => undefined);
    return this.status();
  }

  async createNew(location: unknown, name: unknown): Promise<TransferStatus> {
    const problem = this.relocationProblem();
    if (problem) throw problem;
    const folders = { vaultRoot: this.host.current().vault.root, profilePath: this.options.selection.profilePath };
    await newVaultFolder(location, name, folders);
    this.dropPreview();
    void this.lock.start({
      operation: 'create',
      body: async (reporter) => {
        const root = await createNewVault(location, name, this.options.createdBy, folders);
        try {
          return await this.openOnce(root, reporter, 'created');
        } catch (error) {
          if (this.host.current().vault.root !== root) {
            await rm(root, { recursive: true, force: true }).catch((cleanup: unknown) => this.options.log.write({ level: 'error', source: 'vault', message: 'Removing the new Vault failed', error: cleanup }));
          }
          throw error;
        }
      },
      failed: (error) => this.failure(error, '建立知識庫'),
    }).catch(() => undefined);
    return this.status();
  }

  private async openOnce(root: string, reporter: OperationReporter, how: 'opened' | 'created' = 'opened'): Promise<{ value: void; message: string; result: RelocationResult }> {
    let candidate: PreparedVault | null = null;
    let previous: ReplacedVault;
    try {
      reporter.progress('indexing', '正在開啟知識庫並建立搜尋索引…');
      candidate = await this.host.prepare(root);
      await this.options.selection.write(root);
      previous = candidate.activate();
      candidate = null;
    } catch (error) {
      if (!(error instanceof CollectorError)) this.options.log.write({ level: 'error', source: 'vault', message: 'Opening another Vault failed', error });
      const failure = error instanceof CollectorError ? error
        : new CollectorError('vault_invalid', `無法開啟 ${root}，請確認資料夾與搜尋服務後重試。目前的知識庫不變。`);
      if (candidate) await candidate.discard();
      throw failure;
    }
    const { interruptedJobs, resumedJobs } = await previous.settle('切換到其他知識庫時工作尚未完成；回到這個知識庫時接續。');
    const paused = interruptedJobs ? `它的 ${interruptedJobs} 個收集工作已暫停，回到原知識庫時接續。` : '';
    const resumed = resumedJobs ? `這個知識庫有 ${resumedJobs} 個收集工作接續。` : '';
    const message = `已${how === 'created' ? '建立並開啟' : '開啟'}知識庫 ${root}。原知識庫保留在 ${previous.root}。${paused}${resumed}`;
    const result: RelocationResult = { previousVaultPath: previous.root, interruptedJobs, resumedJobs };
    this.record('info', how === 'created' ? 'vault.created' : 'vault.opened', message, null);
    return { value: undefined, message, result };
  }

  private failure(error: unknown, operation: string): OperationFailure {
    const partial = error instanceof PartialImport ? error : null;
    const problem = partial ? partial.cause : error;
    const reason = problem instanceof CollectorError ? problem.message : '操作失敗，請確認匯出檔、磁碟空間與搜尋服務後重試。';
    const errorCode = problem instanceof CollectorError ? problem.code : null;
    const message = partial
      ? `匯入未完成，部分內容已更新：${reason}用匯入前的備份 ${partial.backupPath} 以「完全取代」匯入即可還原。`
      : reason;
    this.record('error', 'vault.transfer_failed', partial ? message : `${operation}失敗：${message}`, undefined, errorCode ?? undefined);
    const partialImport: PartialImportFailure | null = partial ? { importMode: partial.mode, backupPath: partial.backupPath } : null;
    return { message, errorCode, partialImport };
  }

  private record(severity: 'info' | 'warning' | 'error', eventType: EventType, message: string, vaultPath?: string | null, errorCode?: string): void {
    const own = vaultPath === undefined;
    const { root, vaultId } = this.host.current().vault;
    this.host.event({
      severity, eventType, message, vaultPath: own ? root : vaultPath, jobId: null,
      ...(own && vaultId ? { vaultId } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }
}

function changeSummary(counts: ChangeCounts): string {
  const part = (label: string, kind: ChangeCounts['documents']) => {
    const items = [['新增', kind.added], ['更新', kind.updated], ['刪除', kind.removed]].filter(([, count]) => count)
      .map(([verb, count]) => `${verb} ${count}`);
    return items.length ? `${label}：${items.join('、')}` : null;
  };
  return [part('文件', counts.documents), part('訂閱', counts.subscriptions)].filter(Boolean).join('；') || '沒有變更';
}

const TEMP_CLEANUP_RETRY = { interval: 50, timeout: 1_270 };

async function removeTemporary(file: string, log: LogWriter): Promise<void> {
  try {
    await waitUntil(async () => {
      await rm(file, { force: true });
      return true;
    }, {
      ...TEMP_CLEANUP_RETRY,
      label: `${file} to be removable`,
      retryOn: (error) => {
        const code = errorCode(error);
        return code === 'EPERM' || code === 'EBUSY';
      },
    });
  } catch (error) {
    log.write({ level: 'warn', source: 'vault', message: `Removing temporary export file failed: ${file}`, error });
  }
}

async function placeUniqueFile(temporary: string, folder: string, name: string): Promise<string> {
  for (let index = 1; ; index += 1) {
    const candidate = index === 1 ? name : name.replace(/\.zip$/u, ` (${index}).zip`);
    const target = path.join(folder, candidate);
    try {
      await placeNewFile(temporary, target);
      return target;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  }
}
