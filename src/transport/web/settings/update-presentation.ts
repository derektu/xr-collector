import type { DeviceUpdateStatus } from '../../../shared/api/update-types.js';
import { downloadPercent, updateStepText, type UpdateStep } from '../../../shared/api/update-step.js';

export function sidebarUpdate(status: DeviceUpdateStatus): UpdateStep | null {
  if (!status.installerAvailable) return null;
  switch (status.phase) {
    case 'available':
    case 'downloading':
    case 'ready':
    case 'installing':
      return status.phase;
    case 'idle':
    case 'checking':
    case 'up_to_date':
    case 'error':
      return null;
  }
}

export function sidebarUpdateLabel(status: DeviceUpdateStatus): string | null {
  const step = sidebarUpdate(status);
  if (!step) return null;
  return updateStepText(step, status.phase === 'downloading' ? downloadPercent(status.progress) : null);
}

export type UpdateMessageTone = 'problem' | 'offer' | 'plain';

export function updateMessageTone(status: DeviceUpdateStatus): UpdateMessageTone {
  switch (status.phase) {
    case 'error':
      return 'problem';
    case 'ready':
      return status.checkError !== null ? 'problem' : 'offer';
    case 'available':
    case 'installing':
      return 'offer';
    case 'idle':
    case 'checking':
    case 'up_to_date':
    case 'downloading':
      return 'plain';
  }
}
