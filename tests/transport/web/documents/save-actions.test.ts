// Broken, the save buttons let a user mistake a draft for a published document, turn a published document
// back into a draft by saving it, or leave a new note without a way to keep it.
import { describe, expect, it } from 'vitest';
import { leaveButtons, readerSaveButtons, type EditSituation } from '../../../../src/transport/web/documents/save-actions.js';

const NEW_NOTE: EditSituation = { kind: 'new-note' };
const CLEAN_DRAFT: EditSituation = { kind: 'document', status: 'draft', dirty: false };
const CLEAN_PUBLISHED: EditSituation = { kind: 'document', status: 'published', dirty: false };
const EDITED_DRAFT: EditSituation = { kind: 'document', status: 'draft', dirty: true };
const EDITED_PUBLISHED: EditSituation = { kind: 'document', status: 'published', dirty: true };

const bar = (situation: EditSituation) => {
  const buttons = readerSaveButtons(situation);
  return buttons && { discard: buttons.discard !== null, saves: buttons.saves.map((button) => [button.id, button.status, button.primary]) };
};

describe('save buttons', () => {
  it.each([
    ['a new note saves as a draft or publishes, with nothing to discard', NEW_NOTE,
      { discard: false, saves: [['save', 'draft', false], ['publish', 'published', true]] }],
    ['an edited draft discards, saves as a draft or publishes', EDITED_DRAFT,
      { discard: true, saves: [['save', 'draft', false], ['publish', 'published', true]] }],
    ['an edited published document discards or saves and stays published', EDITED_PUBLISHED,
      { discard: true, saves: [['save', 'published', true]] }],
    ['a draft without edits keeps the document\'s own actions', CLEAN_DRAFT, null],
    ['a published document without edits keeps the document\'s own actions', CLEAN_PUBLISHED, null],
  ])('%s', (_rule, situation, expected) => {
    expect(bar(situation)).toEqual(expected);
  });

  it.each([
    ['leaving a new note discards the whole note or keeps it as a draft', NEW_NOTE, { discard: '捨棄', status: 'draft' }],
    ['leaving an edited draft discards the edits or saves it as a draft', EDITED_DRAFT, { discard: '捨棄修改', status: 'draft' }],
    ['leaving an edited published document discards the edits or saves it and it stays published', EDITED_PUBLISHED, { discard: '捨棄修改', status: 'published' }],
  ])('%s', (_rule, situation, expected) => {
    const choices = leaveButtons(situation);
    expect({ discard: choices.discard, status: choices.save.status }).toEqual(expected);
  });
});
