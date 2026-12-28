// Guards the developer against silent drift: plugins augmenting core types with `declare module`,
// duplicate helpers shadowing `src/shared/lib/` exports, direct `rename`/`renameSync` bypassing
// `replaceFile`'s Windows transient lock retry, and undocumented files in `src/shared/lib/`.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codeLines, filesUnder } from '../support/source-files.js';

const SHARED_LIB_DIR = 'src/shared/lib';
const EXTENSION_PREFIX = 'src/transport/extension/';
const RENAME_ALLOWLIST = new Set([
  'src/shared/lib/json-file.ts',
  'src/domain/jobs/job-store.ts',
  'src/domain/log/log-files.ts',
  'src/domain/vault/exchange/vault-import.ts',
  'src/domain/vault/vault-files.ts',
]);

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

const sourceFiles = filesUnder('src').filter((file) => /\.(?:ts|tsx|cts)$/u.test(file));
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

  it('limits direct `rename(` and `renameSync(` calls in src to the approved allowlist so atomic overwrites use replaceFile', () => {
    const violations = sourceFiles
      .filter((file) => !RENAME_ALLOWLIST.has(file))
      .flatMap((file) => findDirectRenameCalls(readFileSync(file, 'utf8'))
        .map((line) => `${file}:${line} calls \`rename\` directly; use replaceFile/writeTextFile/writeJsonFile from src/shared/lib/json-file.ts`));
    expect(violations).toEqual([]);
    expect(findDirectRenameCalls('await rename(tmp, target);')).toEqual([1]);
    expect(findDirectRenameCalls('renameSync(tmp, target);')).toEqual([1]);
  });
});
