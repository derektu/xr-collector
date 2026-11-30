import type { DocumentStatus } from '../../../shared/documents/document-types.js';

export type EditSituation =
  | { kind: 'new-note' }
  | { kind: 'document'; status: DocumentStatus; dirty: boolean };

export interface SaveButton {
  id: 'save' | 'publish';
  status: DocumentStatus;
  label: string;
  runningLabel: string;
  primary: boolean;
}

export interface ReaderSaveButtons {
  discard: string | null;
  saves: SaveButton[];
}

export interface LeaveButtons {
  discard: string;
  save: SaveButton;
}

const SAVE_DRAFT: SaveButton = { id: 'save', status: 'draft', label: '存成草稿', runningLabel: '儲存中…', primary: false };
const PUBLISH: SaveButton = { id: 'publish', status: 'published', label: '發布', runningLabel: '發布中…', primary: true };
const SAVE_PUBLISHED: SaveButton = { id: 'save', status: 'published', label: '儲存', runningLabel: '儲存中…', primary: true };
const DISCARD_CHANGES = '捨棄修改';

export function readerSaveButtons(situation: EditSituation): ReaderSaveButtons | null {
  if (situation.kind === 'new-note') return { discard: null, saves: [SAVE_DRAFT, PUBLISH] };
  if (!situation.dirty) return null;
  return situation.status === 'draft'
    ? { discard: DISCARD_CHANGES, saves: [SAVE_DRAFT, PUBLISH] }
    : { discard: DISCARD_CHANGES, saves: [SAVE_PUBLISHED] };
}

export function leaveButtons(situation: EditSituation): LeaveButtons {
  if (situation.kind === 'new-note') return { discard: '捨棄', save: SAVE_DRAFT };
  return { discard: DISCARD_CHANGES, save: situation.status === 'draft' ? SAVE_DRAFT : SAVE_PUBLISHED };
}
