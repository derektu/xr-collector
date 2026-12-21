import type { CollectorErrorCode } from '../lib/collector-error.js';

export type VaultInspection =
  | { kind: 'empty'; path: string; exists: boolean }
  | { kind: 'existing'; path: string; documentCount: number }
  | { kind: 'invalid'; path: string; reason: string };

export type VaultSetupRequest =
  | { action: 'create'; location: string; name: string }
  | { action: 'open'; path: string }
  | { action: 'import'; location: string; name: string; packagePath: string };

export interface NewVaultCheck {
  /** `<location>/<name>`; null when the location or name names no folder. */
  path: string | null;
  problem: string | null;
}

export interface PackageDescription {
  path: string;
  fileName: string;
  exportedAt: string | null;
  documents: number;
  subscriptions: number;
  folderName: string;
}

export interface ReadyVaultSetupStatus {
  state: 'ready';
  vaultPath: string;
  /** The folder a new Vault goes in and the name it starts with, unless the person picks others. */
  newVault: { location: string; name: string };
}

export interface NotReadyVaultSetupStatus {
  state: 'not_ready';
  /** The folder a new Vault goes in and the name it starts with, unless the person picks others. */
  newVault: { location: string; name: string };
  failure: { path: string; reason: string } | null;
}

export type VaultSetupStatus = ReadyVaultSetupStatus | NotReadyVaultSetupStatus;

export interface VaultSetupResult {
  vault: ReadyVaultSetupStatus;
  documentCount: number;
}

export type TransferOperation = 'export' | 'import' | 'preview' | 'open' | 'create';

export type TransferRunningState = 'waiting' | 'exporting' | 'validating' | 'extracting' | 'indexing';

export interface ExportResult {
  exportPath: string;
  exportBytes: number;
}

export interface ImportResult {
  importMode: ImportMode;
  imported: ChangeCounts;
  writtenFiles: number;
  backupPath: string;
}

export interface RelocationResult {
  previousVaultPath: string;
  interruptedJobs: number;
  resumedJobs: number;
}

export interface PartialImportFailure {
  importMode: ImportMode;
  backupPath: string;
}

export type TransferOperationCompleted =
  | { state: 'completed'; operation: 'export'; message: string; result: ExportResult }
  | { state: 'completed'; operation: 'import'; message: string; result: ImportResult }
  | { state: 'completed'; operation: 'open' | 'create'; message: string; result: RelocationResult }
  | { state: 'completed'; operation: 'preview'; message: string };

export type TransferOperationStatus =
  | { state: 'idle'; message: string }
  | { state: TransferRunningState; operation: TransferOperation; message: string; completedFiles: number; totalFiles: number }
  | TransferOperationCompleted
  | { state: 'error'; operation: TransferOperation; message: string; errorCode: CollectorErrorCode | null; partialImport: PartialImportFailure | null };

export interface TransferStatusContext {
  vaultPath: string;
  relocationUnavailable: { code: CollectorErrorCode; message: string } | null;
}

type WithTransferContext<S> = S extends unknown ? S & TransferStatusContext : never;

export type TransferStatus = WithTransferContext<TransferOperationStatus>;

export type ExportCompletedStatus = Extract<TransferStatus, { state: 'completed'; operation: 'export' }>;

export interface ExportSuggestion {
  folder: string;
  path: string;
}

export type ImportMode = 'merge' | 'replace';

export interface ItemCounts { added: number; updated: number; removed: number }

export interface ChangeCounts { documents: ItemCounts; subscriptions: ItemCounts }

export interface ImportPreview {
  id: string;
  package: { fileName: string; exportedAt: string | null; machine: string | null };
  merge: ChangeCounts;
  replace: ChangeCounts;
  localNewer: number;
}

export interface VaultSetup {
  status(): VaultSetupStatus;
  inspect(path: string): Promise<VaultInspection>;
  checkNew(location: unknown, name: unknown): Promise<NewVaultCheck>;
  describePackage(file: unknown): Promise<PackageDescription>;
  setup(request: VaultSetupRequest): Promise<VaultSetupResult>;
}
