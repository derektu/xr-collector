// Guards the developer against silent drift: plugins augmenting core types with `declare module`,
// duplicate helpers shadowing `src/shared/lib/` exports, PowerShell `.ps1` scripts sneaking into
// the repository, and undocumented files in `src/shared/lib/`.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { codeLines, filesUnder } from '../support/source-files.js';

const SHARED_LIB_DIR = 'src/shared/lib';
const EXTENSION_PREFIX = 'src/transport/extension/';

const EXPORTED_FUNCTION = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/u;
const SHADOW_FUNCTION_DECL = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/u;
const SHADOW_CONST_FN_DECL = /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|function\b)/u;
const DECLARE_MODULE = /\bdeclare\s+module\b/u;

function sharedLibFiles(): string[] {
  return readdirSync(SHARED_LIB_DIR)
    .filter((entry) => entry.endsWith('.ts'))
    .sort()
    .map((entry) => `${SHARED_LIB_DIR}/${entry}`);
}

function sharedLibFunctionNames(): Set<string> {
  const names = new Set<string>();
  for (const file of sharedLibFiles()) {
    const text = readFileSync(file, 'utf8');
    for (const { code } of codeLines(text)) {
      const match = EXPORTED_FUNCTION.exec(code);
      if (match?.[1]) names.add(match[1]);
    }
  }
  return names;
}

function findDeclareModule(text: string): number[] {
  return codeLines(text).filter(({ code }) => DECLARE_MODULE.test(code)).map(({ number }) => number);
}

function findShadowedHelpers(text: string, sharedNames: ReadonlySet<string>): Array<{ line: number; name: string }> {
  const hits: Array<{ line: number; name: string }> = [];
  for (const { number, code } of codeLines(text)) {
    const match = SHADOW_FUNCTION_DECL.exec(code) ?? SHADOW_CONST_FN_DECL.exec(code);
    if (match?.[1] && sharedNames.has(match[1])) {
      hits.push({ line: number, name: match[1] });
    }
  }
  return hits;
}

function findPowerShellFiles(files: readonly string[]): string[] {
  return [...new Set(files)]
    .filter((file) => file.toLowerCase().endsWith('.ps1'))
    .sort();
}

function gitNonIgnoredRepoFiles(): string[] {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
  return output.split('\0').filter(Boolean);
}

const sourceFiles = filesUnder('src').filter((file) => /\.(?:ts|tsx|cts)$/u.test(file));
const pluginFiles = sourceFiles.filter((file) => file.startsWith('src/domain/sources/'));
const sharedNames = sharedLibFunctionNames();

describe('code hygiene structural guards', () => {
  it('reads shared/lib public helper names dynamically', () => {
    expect(sharedNames.size).toBeGreaterThan(0);
  });

  it('lists every file in src/shared/lib in the docs/code-guidelines.md helper index', () => {
    const guidelines = readFileSync('docs/code-guidelines.md', 'utf8');
    const missing = sharedLibFiles().filter((file) => !guidelines.includes(`\`${file}\``));
    expect(missing).toEqual([]);
  });

  it('forbids `declare module` inside src/domain/sources', () => {
    const violations = pluginFiles.flatMap((file) => findDeclareModule(readFileSync(file, 'utf8')).map((line) => `${file}:${line}`));
    expect(violations).toEqual([]);
    expect(findDeclareModule("declare module '../../../shared/documents/document-types.js' {}")).toEqual([1]);
  });

  it('forbids redeclaring src/shared/lib helper functions (private, exported, or arrow const) elsewhere in src', () => {
    const checked = sourceFiles.filter((file) => !file.startsWith(`${SHARED_LIB_DIR}/`) && !file.startsWith(EXTENSION_PREFIX));
    const violations = checked.flatMap((file) => findShadowedHelpers(readFileSync(file, 'utf8'), sharedNames)
      .map(({ line, name }) => `${file}:${line} redeclares \`${name}\`; import it from ${SHARED_LIB_DIR}/ instead`));
    expect(violations).toEqual([]);
    expect(findShadowedHelpers('function isRecord(v: unknown): boolean { return Boolean(v); }', sharedNames))
      .toEqual([{ line: 1, name: 'isRecord' }]);
    expect(findShadowedHelpers('export function errorCode(e: unknown): string | undefined { return undefined; }', sharedNames))
      .toEqual([{ line: 1, name: 'errorCode' }]);
    expect(findShadowedHelpers('export const errorText = (e: unknown, f: string) => f;', sharedNames))
      .toEqual([{ line: 1, name: 'errorText' }]);
    expect(findShadowedHelpers("export { errorCode } from '../../shared/lib/errors.js';", sharedNames))
      .toEqual([]);
  });

  it('forbids tracked or non-ignored PowerShell .ps1 files in the repository so automation stays in cross-platform Node .mjs', () => {
    const violations = findPowerShellFiles(gitNonIgnoredRepoFiles())
      .map((file) => `${file} is a PowerShell script; rewrite it in cross-platform Node .mjs instead (see docs/code-guidelines.md)`);
    expect(violations).toEqual([]);
    expect(findPowerShellFiles(['scripts/run.ps1', 'scripts/Setup.PS1', 'scripts/run.mjs', 'docs/notes.md']))
      .toEqual(['scripts/Setup.PS1', 'scripts/run.ps1']);
    expect(findPowerShellFiles(['scripts/ci/run-local-nightly.mjs', 'docs/code-guidelines.md']))
      .toEqual([]);
  });
});
