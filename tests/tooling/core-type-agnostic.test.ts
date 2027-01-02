// A core file that names a source type has to change whenever a source type is added, changed or removed.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SOURCE_DECLARATIONS } from '../../src/app/plugins/declarations.js';
import { NOTE_SOURCE_TYPE } from '../../src/shared/documents/note.js';
import { importsOf } from '../../tooling/source-structure.js';
import { filesUnder } from '../support/source-files.js';

const CORE_DIRECTORIES = [
  'src/shared', 'src/domain/jobs', 'src/domain/subscriptions', 'src/domain/pacing', 'src/domain/vault', 'src/domain/search',
  'src/domain/activity', 'src/transport/server', 'src/domain/sources', 'src/app/runtime', 'src/transport/web',
];
const PLUGIN_FILE = /^src\/domain\/sources\/[^/]+\//u;
const ASSEMBLY = new Set([
  'src/transport/web/plugins.tsx', 'src/transport/web/plugins.css', 'src/domain/sources/declarations.ts', 'src/domain/sources/server-entries.ts',
]);
const GENERIC_WORD_IDS: ReadonlySet<string> = new Set([NOTE_SOURCE_TYPE, 'file', 'web', 'x', 'threads']);
const EXTERNAL_TOOL_PATTERNS = ['yt-?dlp'] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const DECLARED_SOURCE_IDS = SOURCE_DECLARATIONS.map((declaration) => declaration.id);
const SOURCE_NAME = new RegExp([
  ...DECLARED_SOURCE_IDS.filter((id) => !GENERIC_WORD_IDS.has(id)).map(escapeRegExp),
  ...EXTERNAL_TOOL_PATTERNS,
].join('|'), 'iu');
const quotedIds = `['"](?:${DECLARED_SOURCE_IDS.filter((id) => id !== NOTE_SOURCE_TYPE).map(escapeRegExp).join('|')})['"]`;
const sourceField = '(?:\\w+\\.)*(?:sourceType|source\\.type)';
const SOURCE_TYPE_CHECK = new RegExp(`(?:${sourceField}\\s*[!=]==?\\s*${quotedIds}|${quotedIds}\\s*[!=]==?\\s*${sourceField}|\\bcase\\s+${quotedIds}\\s*:)`, 'u');

const coreFiles = CORE_DIRECTORIES.flatMap(filesUnder)
  .filter((file) => /\.(?:ts|tsx|css)$/u.test(file) && !ASSEMBLY.has(file) && !PLUGIN_FILE.test(file));

describe('a core that names no source type (P-T3)', () => {
  it('leaves every non-generic declared source type and its external tools out of every core file', () => {
    expect(coreFiles.length).toBeGreaterThan(0);
    expect(DECLARED_SOURCE_IDS.length).toBeGreaterThan(0);
    const naming = coreFiles.flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => SOURCE_NAME.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
      .filter((line): line is string => line !== null));
    expect(naming).toEqual([]);
  });

  it('never compares or switches on any non-builtin declared source ID in core files', () => {
    const comparisons = coreFiles.flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => SOURCE_TYPE_CHECK.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
      .filter((line): line is string => line !== null));
    expect(comparisons).toEqual([]);
  });

  it('imports no source type\'s plugin from the core', () => {
    const imports = coreFiles
      .filter((file) => /\.(?:ts|tsx)$/u.test(file))
      .flatMap((file) => importsOf(file))
      .filter((edge) => edge.target !== null && PLUGIN_FILE.test(edge.target))
      .map((edge) => `${edge.from} -> ${edge.target}`);
    expect(imports).toEqual([]);
  });
});
