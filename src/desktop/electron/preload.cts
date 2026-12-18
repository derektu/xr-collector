import type { DesktopBridge, DesktopNavigationTarget, ElectronThemeBridge, ThemePreference } from '../../shared/api/desktop-types.js';
const { contextBridge, ipcRenderer } = require('electron');
let navigationListener: ((_event: unknown, target: DesktopNavigationTarget) => void) | undefined;

contextBridge.exposeInMainWorld('xrCollectorTheme', {
  read: () => ipcRenderer.invoke('xrCollector:theme:read'),
  write: (theme: ThemePreference) => ipcRenderer.invoke('xrCollector:theme:write', theme),
} satisfies ElectronThemeBridge);

contextBridge.exposeInMainWorld('xrCollectorDesktop', {
  chooseVaultLocation: (start?: string) => ipcRenderer.invoke('xrCollector:desktop:chooseVaultLocation', start),
  chooseVault: (start?: string) => ipcRenderer.invoke('xrCollector:desktop:chooseVault', start),
  chooseExportFile: () => ipcRenderer.invoke('xrCollector:desktop:chooseExportFile'),
  chooseImportFile: () => ipcRenderer.invoke('xrCollector:desktop:chooseImportFile'),
  revealVault: () => ipcRenderer.invoke('xrCollector:desktop:revealVault'),
  revealTransferFile: () => ipcRenderer.invoke('xrCollector:desktop:revealTransferFile'),
  platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'other',
  navigationReady: () => ipcRenderer.send('xrCollector:navigation:ready'),
  onNavigate: (listener: (target: DesktopNavigationTarget) => void) => {
    if (navigationListener) ipcRenderer.removeListener('xrCollector:navigate', navigationListener);
    navigationListener = (_event: unknown, target: DesktopNavigationTarget) => listener(target);
    ipcRenderer.on('xrCollector:navigate', navigationListener);
  },
} satisfies DesktopBridge);
