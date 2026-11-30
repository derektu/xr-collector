import type { SourceDefinition, SourcePlugin } from '../../../shared/sources/source-contract.js';
import { noteDeclaration } from './shared.js';

export const noteDefinition = {
  ...noteDeclaration,
  frontmatter: {
    write: () => ({}),
    read: () => null,
  },
} satisfies SourceDefinition;

export function createNotePlugin(): SourcePlugin {
  return noteDefinition;
}
