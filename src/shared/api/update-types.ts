export interface BuildInfo {
  schemaVersion: 1;
  kind: 'development' | 'packaged';
  version: string;
  builtAt: string;
  commit: string | null;
  buildId: string;
  target: string;
  sourceDirty: boolean | null;
}

export interface UpdateSelection { version: string }

export interface UpdateOffer { version: string }

export interface UpdateError {
  code: string;
  detail: string;
}

export interface UpdateProgress {
  transferred: number;
  total: number;
  percent: number;
}

export type UpdateInstallResult =
  | { version: string; outcome: 'installed'; message: string }
  | { version: string; outcome: 'incomplete'; message: string; detail: string | null };

export interface DeviceUpdateStatusBase {
  currentVersion: string;
  target: string;
  installerAvailable: boolean;
  lastAttempt: UpdateInstallResult | null;
  lastCheckAttemptAt: string | null;
  checkedAt: string | null;
  message: string;
}

export type DeviceUpdateStatus =
  | (DeviceUpdateStatusBase & { phase: 'idle' | 'up_to_date' })
  | (DeviceUpdateStatusBase & { phase: 'checking'; offer: UpdateOffer | null })
  | (DeviceUpdateStatusBase & { phase: 'available'; offer: UpdateOffer })
  | (DeviceUpdateStatusBase & { phase: 'downloading'; offer: UpdateOffer; progress: UpdateProgress })
  | (DeviceUpdateStatusBase & { phase: 'ready'; ready: UpdateOffer; offer: UpdateOffer | null; checkError: UpdateError | null })
  | (DeviceUpdateStatusBase & { phase: 'installing'; ready: UpdateOffer })
  | (DeviceUpdateStatusBase & { phase: 'error'; error: UpdateError; offer: UpdateOffer | null });
