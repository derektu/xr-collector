// Broken, a new terminal Vault transfer state is mistaken for a running transfer and stalls the UI or lock.
import { describe, expect, it } from 'vitest';
import { isTransferRunning } from '../../../src/shared/vault/transfer-status.js';
import type {
  ExportCompletedStatus, TransferOperationStatus, TransferRunningState, TransferStatus,
} from '../../../src/shared/vault/vault-types.js';

const RUNNING_STATES: readonly TransferRunningState[] = ['waiting', 'exporting', 'validating', 'extracting', 'indexing'];

describe('isTransferRunning and TransferStatus', () => {
  it('returns true for every running state and narrows file progress fields', () => {
    for (const state of RUNNING_STATES) {
      const status: TransferStatus = {
        state, operation: 'import', message: '進行中', completedFiles: 2, totalFiles: 5,
        vaultPath: '/vault', relocationUnavailable: null,
      };
      expect(isTransferRunning(status)).toBe(true);
      if (isTransferRunning(status)) {
        expect(status.completedFiles).toBe(2);
        expect(status.totalFiles).toBe(5);
        expect(status.vaultPath).toBe('/vault');
      }
    }
  });

  it('returns false for null and every terminal or idle state', () => {
    const nonRunning: Array<TransferOperationStatus | null> = [
      null,
      { state: 'idle', message: '' },
      { state: 'completed', operation: 'preview', message: '完成' },
      { state: 'completed', operation: 'export', message: '完成', result: { exportPath: '/tmp/out.zip', exportBytes: 42 } },
      { state: 'error', operation: 'import', message: '失敗', errorCode: null, partialImport: null },
    ];
    for (const status of nonRunning) {
      expect(isTransferRunning(status)).toBe(false);
    }
  });

  it('derives ExportCompletedStatus directly from TransferStatus with context and export result', () => {
    const completed: ExportCompletedStatus = {
      state: 'completed',
      operation: 'export',
      message: '已匯出。',
      result: { exportPath: '/exports/vault.zip', exportBytes: 1024 },
      vaultPath: '/vault',
      relocationUnavailable: null,
    };
    const asUnion: TransferStatus = completed;
    expect(isTransferRunning(asUnion)).toBe(false);
    expect(completed.result.exportPath).toBe('/exports/vault.zip');
  });
});
