// A core file that names a source type has to change whenever a source type is added, changed or removed.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOURCE_DECLARATIONS } from '../../src/app/plugins/declarations.js';
import { NOTE_SOURCE_TYPE } from '../../src/shared/documents/note.js';
import { filesUnder } from '../support/source-files.js';

const CORE_DIRECTORIES = [
  'src/shared', 'src/domain/jobs', 'src/domain/subscriptions', 'src/domain/pacing', 'src/domain/vault', 'src/domain/search',
  'src/domain/activity', 'src/transport/server', 'src/domain/sources', 'src/app/runtime', 'src/transport/web',
];
const CONTRACT = 'src/shared/sources/source-contract.ts';
const PLUGIN_FILE = /^src\/domain\/sources\/[^/]+\//u;
const ASSEMBLY = new Set([
  'src/transport/web/plugins.tsx', 'src/transport/web/plugins.css', 'src/domain/sources/declarations.ts', 'src/domain/sources/server-entries.ts',
]);
const GENERIC_WORD_IDS: ReadonlySet<string> = new Set([NOTE_SOURCE_TYPE, 'file', 'web']);
const EXTERNAL_TOOL_PATTERNS = ['yt-?dlp'] as const;
const CHANNEL_ID = /channelId/iu;
const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/gu;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildSourceNamePattern(sourceIds: readonly string[]): RegExp {
  const parts = [
    ...sourceIds
      .filter((id) => !GENERIC_WORD_IDS.has(id))
      .map((id) => (id.length >= 3 ? escapeRegExp(id) : `['"]${escapeRegExp(id)}['"]`)),
    ...EXTERNAL_TOOL_PATTERNS,
  ];
  return new RegExp(parts.join('|'), 'iu');
}

function buildSourceTypeCheckPattern(sourceIds: readonly string[]): RegExp {
  const quoted = `['"](?:${sourceIds.filter((id) => id !== NOTE_SOURCE_TYPE).map(escapeRegExp).join('|')})['"]`;
  const field = '(?:\\w+\\.)*(?:sourceType|source\\.type)';
  return new RegExp(`(?:${field}\\s*[!=]==?\\s*${quoted}|${quoted}\\s*[!=]==?\\s*${field}|\\bcase\\s+${quoted}\\s*:)`, 'u');
}

const DECLARED_SOURCE_IDS = SOURCE_DECLARATIONS.map((declaration) => declaration.id);
const SOURCE_NAME = buildSourceNamePattern(DECLARED_SOURCE_IDS);
const SOURCE_TYPE_CHECK = buildSourceTypeCheckPattern(DECLARED_SOURCE_IDS);

const coreFiles = CORE_DIRECTORIES.flatMap(filesUnder)
  .filter((file) => /\.(?:ts|tsx|css)$/u.test(file) && !ASSEMBLY.has(file) && !PLUGIN_FILE.test(file));

describe('a core that names no source type (P-T3)', () => {
  it('reads the core files and registered source declarations dynamically', () => {
    expect(coreFiles.length).toBeGreaterThan(50);
    expect(coreFiles).toEqual(expect.arrayContaining([
      'src/domain/jobs/job-manager.ts', 'src/transport/server/app.ts', 'src/transport/web/App.tsx', 'src/domain/sources/source-types.ts',
      'src/domain/sources/index.ts', CONTRACT,
    ]));
    expect(DECLARED_SOURCE_IDS).toEqual(expect.arrayContaining(['youtube', 'rss', 'web', 'file', NOTE_SOURCE_TYPE]));
  });

  it('leaves every non-generic declared source type and its external tools out of every core file', () => {
    const naming = coreFiles.flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => SOURCE_NAME.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
      .filter((line): line is string => line !== null));
    expect(naming).toEqual([]);

    const withFutureSource = buildSourceNamePattern([...DECLARED_SOURCE_IDS, 'substack', 'x']);
    expect(withFutureSource.test('const url = "https://youtube.com";')).toBe(true);
    expect(withFutureSource.test('exec("yt-dlp")')).toBe(true);
    expect(withFutureSource.test('parseRssFeed()')).toBe(true);
    expect(withFutureSource.test('handleSubstack()')).toBe(true);
    expect(withFutureSource.test("const id = 'x';")).toBe(true);
    expect(withFutureSource.test('overflow-x: auto;')).toBe(false);
    expect(withFutureSource.test('https://nodejs.org/docs/latest-v22.x/')).toBe(false);
    expect(withFutureSource.test('readFile(webRoot)')).toBe(false);
    expect(withFutureSource.test('note.title')).toBe(false);
  });

  it('never compares or switches on any non-builtin declared source ID in core files', () => {
    const comparisons = coreFiles.flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => SOURCE_TYPE_CHECK.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
      .filter((line): line is string => line !== null));
    expect(comparisons).toEqual([]);

    expect(SOURCE_TYPE_CHECK.test("if (doc.sourceType === 'web')")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("if ('web' === doc.sourceType)")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("if (job.source.type !== 'file')")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("if ('file' !== job.source.type)")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("if (doc.sourceType === 'youtube')")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("case 'web': return true;")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("case 'rss': return true;")).toBe(true);
    expect(SOURCE_TYPE_CHECK.test("if (doc.sourceType === 'note')")).toBe(false);
    expect(SOURCE_TYPE_CHECK.test("case 'note': return true;")).toBe(false);
  });

  it('names a subscription subscriptionId, never channelId, in every core file', () => {
    const naming = coreFiles.flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => CHANNEL_ID.test(line) ? `${file}:${index + 1}: ${line.trim()}` : null)
      .filter((line): line is string => line !== null));
    expect(naming).toEqual([]);
  });

  it('imports no source type\'s plugin from the core', () => {
    const imports = coreFiles.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(IMPORT)]
      .map((match) => match[1]!)
      .filter((specifier) => specifier.startsWith('.'))
      .map((specifier) => path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)))
      .filter((target) => PLUGIN_FILE.test(target))
      .map((target) => `${file} -> ${target}`));
    expect(imports).toEqual([]);
  });
});
