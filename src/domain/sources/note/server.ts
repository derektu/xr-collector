import { defineSource } from '../../../shared/sources/define-source.js';
import type { SourceDefinition, SourcePlugin } from '../../../shared/sources/source-contract.js';
import { noteDeclaration } from './shared.js';

const note = defineSource(noteDeclaration);

export const noteDefinition: SourceDefinition = note.definition;

export function createNotePlugin(): SourcePlugin {
  return note.plugin();
}
