// Guards the developer against silent drift: plugins augmenting core types with `declare module`,
// duplicate helpers shadowing `src/shared/lib/` exports, direct `rename`/`renameSync` bypassing
// Windows transient lock retry across src/scripts/verify, PowerShell `.ps1` scripts sneaking into
// the repository, and undocumented files in `src/shared/lib/`.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { codeLines, filesUnder } from '../support/source-files.js';

const SHARED_LIB_DIR = 'src/shared/lib';
const EXTENSION_PREFIX = 'src/transport/extension/';
const RENAME_ALLOWLIST = new Set([
  'src/shared/lib/json-file.ts',
  'scripts/lib/file-ops.mjs',
  'scripts/package/mac-signing.mjs',
]);

const CODE_FILE_EXTENSION = /\.(?:ts|tsx|cts|mts|js|jsx|cjs|mjs)$/u;
const EXPORTED_FUNCTION = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/u;
const SHADOW_FUNCTION_DECL = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/u;
const SHADOW_CONST_FN_DECL = /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|function\b)/u;
const DECLARE_MODULE = /\bdeclare\s+module\b/u;
const DIRECT_RENAME_CALL = /\b(?:rename|renameSync)\s*\(/u;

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

function findDirectRenameCalls(text: string): number[] {
  return codeLines(text).filter(({ code }) => DIRECT_RENAME_CALL.test(code)).map(({ number }) => number);
}

function renameGuidanceFor(file: string): string {
  if (file.startsWith('src/')) {
    return 'use replaceFile/writeTextFile/writeJsonFile from src/shared/lib/json-file.ts (see docs/code-guidelines.md)';
  }
  if (file.startsWith('scripts/')) {
    return 'use renameRetry/writeJsonAtomic from scripts/lib/file-ops.mjs (see docs/code-guidelines.md)';
  }
  return 'use renameRetry from .claude/skills/verify/scripts/lib/platform.mjs (re-exported from scripts/lib/file-ops.mjs; see docs/code-guidelines.md)';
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
const scriptFiles = filesUnder('scripts').filter((file) => CODE_FILE_EXTENSION.test(file));
const verifyFiles = filesUnder('.claude/skills/verify')
  .filter((file) => CODE_FILE_EXTENSION.test(file) && !file.startsWith('.claude/skills/verify/tests/'));
const renameCheckedFiles = [...sourceFiles, ...scriptFiles, ...verifyFiles];
const pluginFiles = sourceFiles.filter((file) => file.startsWith('src/domain/sources/'));
const sharedNames = sharedLibFunctionNames();

describe('code hygiene structural guards', () => {
  it('reads shared/lib public helper names dynamically', () => {
    expect(sharedNames.has('isOneOf')).toBe(true);
    expect(sharedNames.has('assertNever')).toBe(true);
    expect(sharedNames.has('isRecord')).toBe(true);
    expect(sharedNames.has('errorCode')).toBe(true);
    expect(sharedNames.has('errorText')).toBe(true);
    expect(sharedNames.has('writeTextFile')).toBe(true);
    expect(sharedNames.has('resolveUrl')).toBe(true);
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

  it('limits direct `rename(` and `renameSync(` calls in src, scripts and verify to the approved allowlist', () => {
    const violations = renameCheckedFiles
      .filter((file) => !RENAME_ALLOWLIST.has(file))
      .flatMap((file) => findDirectRenameCalls(readFileSync(file, 'utf8'))
        .map((line) => `${file}:${line} calls \`rename\` directly; ${renameGuidanceFor(file)}`));
    expect(violations).toEqual([]);
    const missingAllowlist = [...RENAME_ALLOWLIST].filter((file) => !existsSync(file));
    expect(missingAllowlist).toEqual([]);
    expect(findDirectRenameCalls('await rename(tmp, target);')).toEqual([1]);
    expect(findDirectRenameCalls('renameSync(tmp, target);')).toEqual([1]);
    expect(findDirectRenameCalls('fs.renameSync(tmp, target);')).toEqual([1]);
    expect(findDirectRenameCalls('await replaceFile(tmp, target);')).toEqual([]);
    expect(findDirectRenameCalls('await renameRetry(tmp, target);')).toEqual([]);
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
