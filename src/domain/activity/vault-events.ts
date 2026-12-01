import type { EventRecorder, VaultEventRecorder } from '../../shared/activity/activity-types.js';

/** The recorder of one Vault's events: each event goes to `log` with the Vault's path and ID and no job. */
export function vaultEventRecorder(vault: { vaultPath: string; vaultId: string }, log: EventRecorder): VaultEventRecorder {
  return (event) => log.event({ ...event, vaultPath: vault.vaultPath, vaultId: vault.vaultId, jobId: null });
}
