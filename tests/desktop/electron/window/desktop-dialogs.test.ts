// Broken, a native dialog starts in the wrong folder, replaces an export without asking, or reveals the wrong file.
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, Dialog, IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TransferStatus } from '../../../../src/shared/vault/vault-types.js';
import { registerDesktopDialogs } from '../../../../src/desktop/electron/window/desktop-dialogs.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'xr-dialogs-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function dialogs(options: { status?: TransferStatus; save?: string | null; open?: string | null } = {}) {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const shown: { kind: 'open' | 'save'; owner: unknown; options: Record<string, unknown> }[] = [];
  const revealed: string[] = [];
  const owner = {} as BrowserWindow;
  const record = (kind: 'open' | 'save', args: unknown[]) => {
    const [first, second] = args;
    shown.push(second ? { kind, owner: first, options: second as Record<string, unknown> } : { kind, owner: null, options: first as Record<string, unknown> });
  };
  const dialog = {
    showOpenDialog: async (...args: unknown[]) => {
      record('open', args);
      return options.open ? { canceled: false, filePaths: [options.open] } : { canceled: true, filePaths: [] };
    },
    showSaveDialog: async (...args: unknown[]) => {
      record('save', args);
      return options.save ? { canceled: false, filePath: options.save } : { canceled: true, filePath: '' };
    },
  } as unknown as Pick<Dialog, 'showOpenDialog' | 'showSaveDialog'>;
  registerDesktopDialogs({
    ipc: { handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } } as never,
    dialog,
    windowOf: () => owner,
    showItemInFolder: (file) => { revealed.push(file); },
    documents: path.join(root, 'Documents'),
    exports: path.join(root, 'Documents', 'XR Collector 匯出'),
    vaultStatus: () => options.status,
  });
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: {} } as IpcMainInvokeEvent, ...args);
  return { handlers, shown, revealed, owner, invoke };
}

describe('desktop dialogs', () => {
  it('registers every dialog channel the preload exposes', () => {
    expect([...dialogs().handlers.keys()].sort()).toEqual([
      'xrCollector:desktop:chooseExportFile', 'xrCollector:desktop:chooseExtensionFolder', 'xrCollector:desktop:chooseImportFile', 'xrCollector:desktop:chooseVault',
      'xrCollector:desktop:chooseVaultLocation', 'xrCollector:desktop:revealTransferFile', 'xrCollector:desktop:revealVault',
    ]);
  });

  it('starts a folder picker at the nearest existing folder, or Documents for a relative start', async () => {
    const existing = path.join(root, 'Vaults');
    await mkdir(existing);
    const subject = dialogs({ open: existing });
    expect(await subject.invoke('xrCollector:desktop:chooseVault', path.join(existing, 'missing', 'deeper'))).toBe(existing);
    expect(subject.shown[0]).toMatchObject({ kind: 'open', owner: subject.owner, options: { defaultPath: existing, properties: ['openDirectory'] } });

    await subject.invoke('xrCollector:desktop:chooseVaultLocation', 'relative/path');
    expect(subject.shown[1]!.options).toMatchObject({ defaultPath: root, properties: ['openDirectory', 'createDirectory'] });
  });

  it('opens the Extension folder picker inside the offered folder, creating it so choosing it takes one click', async () => {
    const offered = path.join(root, 'Documents', 'XR Collector Extension');
    const subject = dialogs({ open: offered });
    expect(await subject.invoke('xrCollector:desktop:chooseExtensionFolder', offered)).toBe(offered);
    expect(subject.shown[0]!.options).toMatchObject({ defaultPath: offered, properties: ['openDirectory', 'createDirectory'] });
  });

  it('leaves no offered Extension folder behind when the picker is cancelled or another folder is chosen', async () => {
    const offered = path.join(root, 'Documents', 'XR Collector Extension');
    expect(await dialogs().invoke('xrCollector:desktop:chooseExtensionFolder', offered)).toBeNull();
    expect(await dialogs({ open: root }).invoke('xrCollector:desktop:chooseExtensionFolder', offered)).toBe(root);
    await expect(stat(offered)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('adds .zip to an export name and asks before replacing it, but keeps a name the dialog confirmed', async () => {
    const plain = dialogs({ save: path.join(root, 'backup') });
    expect(await plain.invoke('xrCollector:desktop:chooseExportFile')).toEqual({ path: path.join(root, 'backup.zip'), overwriteConfirmed: false });
    const zipped = dialogs({ save: path.join(root, 'backup.ZIP') });
    expect(await zipped.invoke('xrCollector:desktop:chooseExportFile')).toEqual({ path: path.join(root, 'backup.ZIP'), overwriteConfirmed: true });
    expect(await dialogs().invoke('xrCollector:desktop:chooseExportFile')).toBeNull();
    expect(await dialogs().invoke('xrCollector:desktop:chooseImportFile')).toBeNull();
  });

  it('reveals only the Vault, the finished export and the backup of a partial import the runtime reports', async () => {
    const exported = { vaultPath: '/vault', operation: 'export', state: 'completed', result: { exportPath: '/exports/a.zip' } } as unknown as TransferStatus;
    const subject = dialogs({ status: exported });
    await subject.invoke('xrCollector:desktop:revealVault', '/somewhere/else');
    await subject.invoke('xrCollector:desktop:revealTransferFile', '/somewhere/else.zip');
    expect(subject.revealed).toEqual(['/vault', '/exports/a.zip']);

    const running = dialogs({ status: { ...exported, state: 'exporting' } as TransferStatus });
    await running.invoke('xrCollector:desktop:revealTransferFile');
    expect(running.revealed).toEqual([]);
    const closed = dialogs();
    await closed.invoke('xrCollector:desktop:revealVault');
    expect(closed.revealed).toEqual([]);

    const imported = { vaultPath: '/vault', operation: 'import', state: 'error', result: { backupPath: '/backups/b.zip' } } as unknown as TransferStatus;
    const unchanged = dialogs({ status: imported });
    await unchanged.invoke('xrCollector:desktop:revealTransferFile');
    expect(unchanged.revealed).toEqual([]);
    const partial = dialogs({ status: { ...imported, result: { backupPath: '/backups/b.zip', partiallyApplied: true } } as TransferStatus });
    await partial.invoke('xrCollector:desktop:revealTransferFile');
    expect(partial.revealed).toEqual(['/backups/b.zip']);
  });
});
