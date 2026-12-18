import type { JobError } from '../jobs/job-types.js';

export type LoginStartupState = 'enabled' | 'disabled' | 'requires_approval' | 'unavailable';

export interface LoginStartupStatus {
  supported: boolean;
  enabled: boolean;
  state: LoginStartupState;
  message: string;
}

export type DesktopPlatform = 'darwin' | 'win32' | 'other';

export type ConnectivityState = 'online' | 'offline';

export interface ConnectivityStatus {
  state: ConnectivityState;
  /** The last confirmation of the device's network; null before the first one. */
  checkedAt: string | null;
}

export type CollectorRuntimeState = 'ready' | 'not_ready' | 'stopping' | 'stopped' | 'unavailable';

export interface CollectorRuntimeStatus {
  state: CollectorRuntimeState;
  instanceId: string;
  profilePath: string;
  vaultPath: string | null;
  message: string;
}

export type NotificationAvailability = 'available' | 'unavailable' | 'failed';

export interface AutoPauseNotification {
  id: string; vaultId: string; sourceType: string; subscriptionId: string; title: string;
  failureCount: number; error: JobError; autoPausedAt: string;
}

export interface NotificationState {
  enabled: boolean; availability: NotificationAvailability; availabilityMessage: string | null;
  active: AutoPauseNotification[];
}

/** How the Agent listener picks its port: the first free one of the preferred range, else any free port; or one fixed port. */
export type AgentPortSetting = { mode: 'auto' } | { mode: 'fixed'; port: number };

export interface AgentConnection { url: string; token: string }

interface AgentConnectionStatusBase {
  configured: AgentPortSetting;
  restartRequired: boolean;
  message: string;
}

export type AgentConnectionStatus =
  | (AgentConnectionStatusBase & { state: 'available'; activeUrl: string; activePort: number })
  | (AgentConnectionStatusBase & { state: 'unavailable' });

/** The start of every Extension key, so the extension can tell it from an Agent key. */
export type ExtensionKeyPrefix = 'xr-extension-';

/** What the browser extension connects with: the Agent listener's address and the Extension key. */
export interface ExtensionConnection { url: string; token: `${ExtensionKeyPrefix}${string}` }

/**
 * `available` while the Agent listener runs and the Extension key is saved. `folder` is where the App keeps
 * the unpacked extension for browsers to load, null when it could not put it there.
 */
export interface ExtensionStatus {
  state: 'available' | 'unavailable'; message: string; folder: string | null;
}

/** The answer the extension reads to learn that its connection works and whether a Vault is ready. */
export type ExtensionCheck =
  | { appVersion: string; vaultReady: true }
  | { appVersion: string; vaultReady: false; vaultMessage: string };

export interface NotificationAccess {
  read(): Promise<NotificationState>;
  update(enabled: boolean): Promise<NotificationState>;
}
