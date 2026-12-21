import type { DesktopPlatform } from './device-types.js';
import type { THEME_PREFERENCES } from './theme-preference.js';

/** User-selected appearance theme persisted by the desktop shell or browser storage. */
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** File path chosen in the native export save dialog and whether overwrite was already confirmed there. */
export interface ExportFileChoice {
  path: string;
  overwriteConfirmed: boolean;
}

/** Destination pushed from the desktop shell to the web renderer over IPC. */
export type DesktopNavigationTarget =
  | 'jobs'
  | 'activity'
  | 'settings'
  | 'update'
  | { kind: 'source'; type: string; id: string }
  | { kind: 'document'; id: string }
  | { kind: 'message'; message: string };

/** Preload bridge exposing desktop theme preference persistence to the renderer. */
export interface ElectronThemeBridge {
  read(): Promise<unknown>;
  write(preference: ThemePreference): Promise<void>;
}

/** Preload bridge exposing native dialogs, folder reveal and shell navigation to the renderer. */
export interface DesktopBridge {
  chooseVaultLocation(start?: string): Promise<string | null>;
  chooseVault(start?: string): Promise<string | null>;
  chooseExportFile(): Promise<ExportFileChoice | null>;
  chooseImportFile(): Promise<string | null>;
  revealVault(): Promise<void>;
  revealTransferFile(): Promise<void>;
  platform: DesktopPlatform;
  navigationReady(): void;
  onNavigate(listener: (target: DesktopNavigationTarget) => void): void;
}
