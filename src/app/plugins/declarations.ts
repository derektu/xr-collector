import type { SourcePluginDeclaration } from '../../shared/sources/source-contract.js';
import { fileDeclaration, noteDeclaration, rssDeclaration, socialDeclarations, webDeclaration, youtubeDeclaration } from '../../domain/sources/declarations.js';

/** The source types this product offers, in display order. */
export const SOURCE_DECLARATIONS: readonly SourcePluginDeclaration[] = [
  youtubeDeclaration,
  noteDeclaration,
  fileDeclaration,
  ...socialDeclarations,
  webDeclaration,
  rssDeclaration,
];
