import { NOTE_SOURCE_TYPE } from '../../../shared/documents/note.js';
import type { SourcePluginDeclaration } from '../../../shared/sources/source-contract.js';

export const NOTE_KEY_PATTERN = /^[0-9a-f]{16}$/u;

export const noteDeclaration = {
  id: NOTE_SOURCE_TYPE,
  label: '筆記',
  icon: NOTE_SOURCE_TYPE,
  item: {
    noun: '筆記',
    measureWord: '份',
    keyPattern: NOTE_KEY_PATTERN,
    documentType: 'Note',
  },
} satisfies SourcePluginDeclaration;
