import type { MouseEvent } from 'react';
import { isRecord } from '../../../shared/lib/records.js';

export interface AppHistoryState { returnable?: boolean; from?: 'source' | 'trash' }

export type BackTarget = { kind: 'history' } | { kind: 'go'; path: string; replace: boolean };

export function openInApp(event: MouseEvent, action: () => void): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  action();
}

export function isAppHistoryState(value: unknown): value is AppHistoryState {
  if (!isRecord(value)) return false;
  const returnable = value.returnable;
  const from = value.from;
  return (returnable === undefined || typeof returnable === 'boolean') && (from === undefined || from === 'source' || from === 'trash');
}

export function readAppHistoryState(value: unknown): AppHistoryState {
  return isAppHistoryState(value) ? value : {};
}

export function backTarget(state: AppHistoryState, fallback: string, replace = false): BackTarget {
  return state.returnable ? { kind: 'history' } : { kind: 'go', path: fallback, replace };
}

export function openedFromSource(state: AppHistoryState): boolean {
  return state.returnable === true && state.from === 'source';
}

export type ReaderOrigin = 'documents' | 'source' | 'trash';

export function readerOrigin(state: AppHistoryState, trashed: boolean): ReaderOrigin {
  if (trashed || (state.returnable === true && state.from === 'trash')) return 'trash';
  return openedFromSource(state) ? 'source' : 'documents';
}

export function trashBackTarget(state: AppHistoryState, trashPath: string, replace = false): BackTarget {
  return state.returnable === true && state.from === 'trash' ? { kind: 'history' } : { kind: 'go', path: trashPath, replace };
}
