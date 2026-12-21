import { assertNever } from '../lib/guards.js';
import type { TransferOperationStatus, TransferRunningState } from './vault-types.js';

function isRunningState(state: TransferOperationStatus['state']): state is TransferRunningState {
  switch (state) {
    case 'waiting':
    case 'exporting':
    case 'validating':
    case 'extracting':
    case 'indexing':
      return true;
    case 'idle':
    case 'completed':
    case 'error':
      return false;
    default:
      return assertNever(state);
  }
}

/** True while a Vault operation is still in progress. */
export function isTransferRunning<T extends TransferOperationStatus>(
  status: T | null,
): status is Extract<T, { state: TransferRunningState }> {
  return status !== null && isRunningState(status.state);
}
