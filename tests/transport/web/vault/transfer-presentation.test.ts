// Broken, export and import show wrong sizes, progress or results, or the wrong operations switch the Vault.
import { describe, expect, it } from 'vitest';
import { isTransferRunning } from '../../../../src/shared/vault/transfer-status.js';
import {
  changes, exportTime, fileManager, fileName, fileProgress, hasChanges, importApplyOutcome, relocationOutcome, sizeLabel, switchesVault,
} from '../../../../src/transport/web/vault/transfer-presentation.js';

const counts = (documents: Partial<Record<'added' | 'updated' | 'removed', number>>, subscriptions: Partial<Record<'added' | 'updated' | 'removed', number>> = {}) => ({
  documents: { added: 0, updated: 0, removed: 0, ...documents }, subscriptions: { added: 0, updated: 0, removed: 0, ...subscriptions },
});

describe('export and import presentation', () => {
  it('names sizes', () => {
    expect(sizeLabel(512)).toBe('512 B');
    expect(sizeLabel(2048)).toBe('2.0 KB');
    expect(sizeLabel(5.5 * 1024 * 1024)).toBe('5.5 MB');
    expect(sizeLabel(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('reports progress while a transfer runs, counting files only while an import writes them', () => {
    expect(isTransferRunning({ state: 'waiting', operation: 'import', message: '', completedFiles: 0, totalFiles: 0 })).toBe(true);
    expect(isTransferRunning({ state: 'completed', operation: 'preview', message: '' })).toBe(false);
    expect(fileProgress({ state: 'extracting', operation: 'import', message: '', completedFiles: 3, totalFiles: 9 })).toEqual({ completed: 3, total: 9 });
    expect(fileProgress({ state: 'extracting', operation: 'import', message: '', completedFiles: 0, totalFiles: 0 })).toBeNull();
    expect(fileProgress({ state: 'exporting', operation: 'export', message: '', completedFiles: 3, totalFiles: 9 })).toBeNull();
  });

  it('counts what an import changes by kind, leaving out what it does not touch', () => {
    expect(changes(counts({ added: 5, updated: 2, removed: 1 }, { added: 1 }))).toEqual({
      added: [{ kind: 'documents', count: 5 }, { kind: 'subscriptions', count: 1 }],
      updated: [{ kind: 'documents', count: 2 }],
      removed: [{ kind: 'documents', count: 1 }],
    });
    expect(changes(counts({}, { removed: 2 }))).toEqual({ added: [], updated: [], removed: [{ kind: 'subscriptions', count: 2 }] });
    expect(changes(counts({}))).toEqual({ added: [], updated: [], removed: [] });
    expect(hasChanges(counts({}))).toBe(false);
    expect(hasChanges(counts({}, { updated: 1 }))).toBe(true);
    expect(exportTime({ exportedAt: new Date(2026, 9, 19, 9, 5).toISOString() })).toBe('2026-10-19 09:05');
    expect(exportTime({ exportedAt: null })).toBeNull();
  });

  it('names the file manager and the operations that switch Vaults', () => {
    expect(fileManager('darwin')).toBe('finder');
    expect(fileManager('win32')).toBe('explorer');
    expect(fileManager('other')).toBe('other');
    expect(switchesVault({ state: 'indexing', operation: 'open', message: '', completedFiles: 0, totalFiles: 0 })).toBe(true);
    expect(switchesVault({ state: 'indexing', operation: 'create', message: '', completedFiles: 0, totalFiles: 0 })).toBe(true);
    expect(switchesVault({ state: 'extracting', operation: 'import', message: '', completedFiles: 0, totalFiles: 0 })).toBe(false);
    expect(switchesVault({ state: 'idle', message: '' })).toBe(false);
  });

  it('tells an import that left the Vault unchanged from one that stopped after putting some files in place, which the backup or importing again settles', () => {
    const result = { importMode: 'merge' as const, imported: counts({ added: 1 }), writtenFiles: 1, backupPath: '/backups/b.zip' };
    expect(importApplyOutcome({ state: 'completed', operation: 'import', message: '', result })).toEqual({ kind: 'imported', result });
    const reason = '找不到檔案。';
    expect(importApplyOutcome({ state: 'error', operation: 'import', message: reason, errorCode: null, partialImport: null }))
      .toEqual({ kind: 'unchanged', reason });
    expect(importApplyOutcome({
      state: 'error', operation: 'import', message: '', errorCode: null,
      partialImport: { importMode: 'merge', backupPath: '/backups/b.zip' },
    })).toEqual({ kind: 'partial', backupPath: '/backups/b.zip' });
  });

  it('shows a switch as done only when it completed', () => {
    const context = { vaultPath: '/vaults/next', relocationUnavailable: null };
    const result = { previousVaultPath: '/vaults/prev', interruptedJobs: 0, resumedJobs: 1 };
    expect(relocationOutcome({ ...context, state: 'error', operation: 'open', message: 'failed', errorCode: null, partialImport: null }))
      .toEqual({ phase: 'failed', message: 'failed' });
    expect(relocationOutcome({ ...context, state: 'completed', operation: 'open', message: '', result }))
      .toEqual({ phase: 'done', vaultPath: '/vaults/next', result });
  });

  it('names a folder by its last segment even with a trailing separator, so a typed folder path still shows its name', () => {
    expect(fileName('/Users/me/Vaults/Research/')).toBe('Research');
    expect(fileName('C:\\Vaults\\Research')).toBe('Research');
  });
});
