// Guards the developer, not the user: a lint rule that silently stops matching lets the next agent copy the
// pattern it was meant to stop.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { isPublicFile } from '../../tooling/eslint/comment-policy.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const publicTreeRoot = path.join(repoRoot, 'tests', 'tooling', 'fixtures', 'lint', 'public-tree');

// External: @typescript-eslint/typescript-estree (v8.73.0) infers singleRun=true when CI=true and reads project files from disk instead of the text passed to ESLint.lintText().
const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfig: [
    {
      files: ['**/*.{ts,tsx,cts}'],
      languageOptions: {
        parserOptions: {
          disallowAutomaticSingleRunInference: true,
        },
      },
    },
  ],
});

interface Finding {
  rule: string | null;
  line: number;
  message: string;
}

async function lintSnippet(code: string, lintedAs: string): Promise<Finding[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, lintedAs) });
  return (result?.messages ?? []).map((message) => ({ rule: message.ruleId, line: message.line, message: message.message }));
}

const located = (findings: Finding[]): string[] => findings.map((finding) => `${finding.rule}:${finding.line}`);
const COMMENT_RULE = 'xr-collector/comment-policy';
const TIMERS = 'xr-collector/no-timers';
const EFFECTS = 'xr-collector/no-effect-hooks';
const DEFINITE_ASSIGNMENT = 'xr-collector/no-definite-assignment';
const RAW_OBJECT_GUARD = 'xr-collector/no-raw-object-guard';
const UNNECESSARY_TYPE_ASSERTION = '@typescript-eslint/no-unnecessary-type-assertion';
const UNSAFE_TYPE_ASSERTION = '@typescript-eslint/no-unsafe-type-assertion';
const UNVERIFIED_UNION_LIST = 'xr-collector/no-unverified-union-list';

describe('timer rules', () => {
  it('report timer globals, modules, AbortSignal.timeout and waitForTimeout while allowing typeof queries', async () => {
    const code = [
      "import { setTimeout as delay } from 'node:timers/promises';",
      'export type TimerHandle = ReturnType<typeof setTimeout>;',
      'export async function run(page: { waitForTimeout(ms: number): Promise<void> }) {',
      '  setTimeout(() => {}, 10);',
      '  globalThis.setInterval(() => {}, 10);',
      '  AbortSignal.timeout(10);',
      '  await page.waitForTimeout(10);',
      '  await delay(10);',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([
      `${TIMERS}:1`,
      `${TIMERS}:4`,
      `${TIMERS}:5`,
      `${TIMERS}:6`,
      `${TIMERS}:7`,
    ]);
  });

  it('report test ticks, polling helpers and custom timeouts in tests while allowing plain test definitions', async () => {
    const bad = [
      'setImmediate(() => {});',
      'queueMicrotask(() => {});',
      'process.nextTick(() => {});',
      'vi.waitFor(() => true);',
      'vi.waitUntil(() => true);',
      'expect.poll(() => 1);',
      'it("a", { timeout: 5000 }, () => {});',
      'it("b", () => {}, 5000);',
      'describe("c", { timeout: 1000 }, () => {});',
      'it.skipIf(true)("d", () => {}, 10_000);',
    ].join('\n');
    expect(located(await lintSnippet(bad, 'tests/domain/jobs/sample.test.ts'))).toEqual([
      'no-restricted-globals:1',
      'no-restricted-globals:2',
      'no-restricted-properties:3',
      'no-restricted-properties:4',
      'no-restricted-properties:5',
      'no-restricted-properties:6',
      'no-restricted-syntax:7',
      'no-restricted-syntax:8',
      'no-restricted-syntax:9',
      'no-restricted-syntax:10',
    ]);
    expect(await lintSnippet('it("ok", () => {});\n', 'tests/domain/jobs/sample.test.ts')).toEqual([]);
  });
});

describe('module boundary and file-ops rules', () => {
  it('forbids src/domain/jobs from importing src/shared/subscriptions, DocumentCollector or source plugin contracts', async () => {
    const bad = [
      "import type { SubscriptionRecord } from '../../shared/subscriptions/subscription-types.js';",
      "import type { DocumentCollector } from '../../shared/documents/document-collector.js';",
      "import type { SourcePlugin } from '../../shared/sources/source-contract.js';",
      'export type X = [SubscriptionRecord, DocumentCollector, SourcePlugin];',
    ].join('\n');
    expect(located(await lintSnippet(bad, 'src/domain/jobs/job-runner.ts'))).toEqual([
      'no-restricted-imports:1',
      'no-restricted-imports:2',
      'no-restricted-imports:3',
    ]);
    const ok = [
      "import type { CollectionJob } from '../../shared/jobs/job-types.js';",
      "import type { FailureClass } from '../../shared/sources/source-contract.js';",
      'export type X = [CollectionJob, FailureClass];',
    ].join('\n');
    expect(await lintSnippet(ok, 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('limits src/shared/subscriptions imports under src/domain/vault to subscription-exchange inside exchange/', async () => {
    const subTypes = "import type { SubscriptionRecord } from '../../../shared/subscriptions/subscription-types.js';\nexport type X = SubscriptionRecord;\n";
    const subExchange = "import type { ExchangedSubscriptions } from '../../../shared/subscriptions/subscription-exchange.js';\nexport type X = ExchangedSubscriptions;\n";

    expect(located(await lintSnippet(subTypes, 'src/domain/vault/documents/document-service.ts'))).toEqual(['no-restricted-imports:1']);
    expect(located(await lintSnippet(subExchange, 'src/domain/vault/documents/document-service.ts'))).toEqual(['no-restricted-imports:1']);
    expect(located(await lintSnippet(subTypes, 'src/domain/vault/exchange/vault-merge.ts'))).toEqual(['no-restricted-imports:1']);
    expect(await lintSnippet(subExchange, 'src/domain/vault/exchange/vault-merge.ts')).toEqual([]);
  });

  it('keeps vault document and subscription storage directories read-only on fs and json-file while allowing vault-files and catalog-file', async () => {
    const bad = [
      "import { writeFile } from 'node:fs/promises';",
      "import { writeJsonFile } from '../../../shared/lib/json-file.js';",
      'export { writeFile, writeJsonFile };',
    ].join('\n');
    for (const lintedAs of ['src/domain/vault/documents/markdown-vault.ts', 'src/domain/subscriptions/storage/subscription-store.ts']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual(['no-restricted-imports:1', 'no-restricted-imports:2']);
    }

    const ok = [
      "import { readFile, stat } from 'node:fs/promises';",
      "import { readJsonFile } from '../../../shared/lib/json-file.js';",
      'export { readFile, stat, readJsonFile };',
    ].join('\n');
    for (const lintedAs of ['src/domain/vault/documents/markdown-vault.ts', 'src/domain/subscriptions/storage/subscription-store.ts']) {
      expect(await lintSnippet(ok, lintedAs), lintedAs).toEqual([]);
    }

    const allowedCatalog = "import { mkdir, rm } from 'node:fs/promises';\nexport { mkdir, rm };\n";
    expect(await lintSnippet(allowedCatalog, 'src/domain/vault/documents/catalog-file.ts')).toEqual([]);
    const allowedEntry = "import { writeFile } from 'node:fs/promises';\nimport { replaceFile } from '../../shared/lib/json-file.js';\nexport { writeFile, replaceFile };\n";
    expect(await lintSnippet(allowedEntry, 'src/domain/vault/vault-files.ts')).toEqual([]);
  });

  it('forbids direct rename/renameSync imports and calls outside the allowlist', async () => {
    const bad = [
      "import { rename } from 'node:fs/promises';",
      "import { renameSync } from 'node:fs';",
      'export async function move(a: string, b: string) { await rename(a, b); renameSync(a, b); }',
    ].join('\n');
    for (const lintedAs of ['src/domain/jobs/job-store.ts', 'scripts/ci/sample.mjs', 'scripts/package/mac-signing.mjs', '.claude/skills/verify/flows/sample.mjs']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual([
        'no-restricted-imports:1',
        'no-restricted-imports:2',
        'no-restricted-syntax:3',
        'no-restricted-syntax:3',
      ]);
    }

    const ok = "export async function move(a: string, b: string, replaceFile: (x: string, y: string) => Promise<void>) { await replaceFile(a, b); }\n";
    expect(await lintSnippet(ok, 'src/domain/jobs/job-store.ts')).toEqual([]);

    for (const allowed of ['src/shared/lib/json-file.ts', 'scripts/lib/file-ops.mjs', '.claude/skills/verify/tests/sample.test.ts']) {
      expect(await lintSnippet(bad, allowed), allowed).toEqual([]);
    }
  });
});

describe('core rules and configuration', () => {
  it('report useEffect and useLayoutEffect as named imports and as properties', async () => {
    const code = [
      "import React, { useEffect, useLayoutEffect } from 'react';",
      'export function View() {',
      '  useEffect(() => {}, []);',
      '  useLayoutEffect(() => {}, []);',
      '  React.useEffect(() => {}, []);',
      '  React.useLayoutEffect(() => {}, []);',
      '  return null;',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/transport/web/App.tsx'))).toEqual([
      `${EFFECTS}:1`,
      `${EFFECTS}:1`,
      `${EFFECTS}:5`,
      `${EFFECTS}:6`,
    ]);
  });

  it('report definite assignment assertions in src', async () => {
    const code = [
      'export class Box {',
      '  private field!: number;',
      '  read(): string {',
      '    let local!: string;',
      '    return local + String(this.field);',
      '  }',
      '}',
    ].join('\n');
    const findings = (await lintSnippet(code, 'src/app/runtime/bearer-auth.ts'))
      .filter((finding) => finding.rule === DEFINITE_ASSIGNMENT);
    expect(located(findings)).toEqual([`${DEFINITE_ASSIGNMENT}:2`, `${DEFINITE_ASSIGNMENT}:4`]);
  });

  it('ignore inline eslint-disable directives so the disabled rule still reports', async () => {
    const code = [
      '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
      'export const value: any = 1;',
    ].join('\n');
    const findings = (await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))
      .filter((finding) => finding.rule !== null);
    expect(located(findings)).toEqual([
      `${COMMENT_RULE}:1`,
      '@typescript-eslint/no-explicit-any:2',
    ]);
  });

  it('report @ts-nocheck, @ts-expect-error with descriptions and @ts-ignore in tests', async () => {
    const code = [
      '// @ts-nocheck',
      'const value = 1;',
      '// @ts-expect-error: reason',
      'const text: string = value;',
      '// @ts-ignore',
      'export const out = text;',
    ].join('\n');
    const findings = (await lintSnippet(code, 'tests/domain/jobs/sample.test.ts'))
      .filter((finding) => finding.rule === '@typescript-eslint/ban-ts-comment');
    expect(located(findings)).toEqual([
      '@typescript-eslint/ban-ts-comment:1',
      '@typescript-eslint/ban-ts-comment:3',
      '@typescript-eslint/ban-ts-comment:5',
    ]);
  });

  it('report console and global console references in src outside the log module', async () => {
    const code = [
      'console.log(1);',
      'globalThis.console.warn(1);',
      'window.console.error(1);',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([
      'no-restricted-globals:1',
      'no-restricted-properties:2',
      'no-restricted-properties:3',
    ]);
  });
});

describe('comment rule', () => {
  it('reports explaining comments and accepts External: comments with continuation lines', async () => {
    const code = [
      '// Retries three times.',
      'export const RETRIES = 3;',
      '/* Default page size. */',
      'export const PAGE_SIZE = 50;',
      '// External: YouTube video ids are 11 URL-safe chars.',
      '// Continuation stays part of the External block.',
      'export const ID_PATTERN = /^[A-Za-z0-9_-]+$/u;',
      '',
      '// A line after a gap starts a new comment.',
      'export const SEPARATOR = "-"; // External: trailing fact.',
      '// A line after code starts a new comment.',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([
      `${COMMENT_RULE}:1`,
      `${COMMENT_RULE}:3`,
      `${COMMENT_RULE}:9`,
      `${COMMENT_RULE}:11`,
    ]);
  });

  it('accepts license headers, triple-slash references, External: comments and prettier-ignore', async () => {
    const code = [
      '/* SPDX-License-Identifier: MIT */',
      '/// <reference types="node" />',
      '// External: Windows reserves device names.',
      'export const RESERVED = ["con"];',
      '// prettier-ignore',
      'export const MATRIX = [1,0, 0,1];',
    ].join('\n');
    expect(await lintSnippet(code, 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('accepts doc comments on or inside top-level exports of a public file, outside function bodies', async () => {
    const code = [
      '/** A page of results. */',
      'export interface Page {',
      '  /** The items on this page. */',
      '  items: string[];',
      '}',
      '/** Default limits. */',
      'export const LIMITS = {',
      '  /** Maximum pages. */',
      '  pages: 10,',
      '} as const;',
      '/** Not exported. */',
      'function helper(): number {',
      '  return 1;',
      '}',
      '/** Collects pages. */',
      'export function collect(): number {',
      '  /** Inside function body. */',
      '  return helper();',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/shared/jobs/job-role.ts'))).toEqual([
      `${COMMENT_RULE}:11`,
      `${COMMENT_RULE}:17`,
    ]);
  });

  it('reports every doc comment in a non-public file', async () => {
    const code = [
      '/** Not public. */',
      'export interface Hidden {',
      '  /** Also rejected. */',
      '  id: string;',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-board.ts'))).toEqual([
      `${COMMENT_RULE}:1`,
      `${COMMENT_RULE}:3`,
    ]);
  });

  it('allows test header comments everywhere in tests, and export doc comments only in tests/support', async () => {
    const code = [
      '// Guards the user.',
      '/** Shared test constant. */',
      'export const QUEUED = 3;',
      'export function run() {',
      '  // Body comment.',
      '  return QUEUED; // External: insertion order.',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'tests/domain/jobs/queue.test.ts'))).toEqual([
      `${COMMENT_RULE}:2`,
      `${COMMENT_RULE}:5`,
    ]);
    expect(located(await lintSnippet(code, 'tests/support/queue.ts'))).toEqual([
      `${COMMENT_RULE}:5`,
    ]);
  });
});

describe('public files', () => {
  const file = (relative: string) => path.join(publicTreeRoot, relative);

  it('are the files under src/shared, the module entries and what they re-export, followed through further re-exports', () => {
    expect(isPublicFile(publicTreeRoot, file('src/shared/things/contract.ts'))).toBe(true);
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/index.ts'))).toBe(true);
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/thing.ts'))).toBe(true);
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/nested/index.ts'))).toBe(true);
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/deeper.ts'))).toBe(true);
  });

  it('exclude a file only a folder below a module re-exports, and files outside src', () => {
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/internal.ts'))).toBe(false);
    expect(isPublicFile(publicTreeRoot, file('src/domain/things/deep/index.ts'))).toBe(false);
    expect(isPublicFile(publicTreeRoot, file('tests/domain/things/index.ts'))).toBe(false);
  });
});

describe('raw object guard and type-aware rules', () => {
  it('rejects hand-written typeof x === "object" checks in src', async () => {
    const code = [
      'export function check(value: unknown): boolean {',
      '  return typeof value === "object" && value !== null;',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([`${RAW_OBJECT_GUARD}:2`]);
  });

  it('enables type-aware assertion rules under both Node and Web tsconfigs, leaving tests alone', async () => {
    const bad = [
      'export function read(name: string, raw: unknown): string {',
      '  const redundant = name as string;',
      '  const unsafe = (raw as { code: string }).code;',
      '  return redundant + unsafe;',
      '}',
    ].join('\n');
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual([
        `${UNNECESSARY_TYPE_ASSERTION}:2`,
        `${UNSAFE_TYPE_ASSERTION}:3`,
      ]);
    }
    expect(await lintSnippet(bad, 'tests/domain/jobs/sample.test.ts')).toEqual([]);
  });

  it('rejects hand-written complete closed string union arrays at declaration while allowing single-source derivations and proper subsets', async () => {
    const code = [
      'export const PHASES = ["resolve", "discover", "capture"] as const;',
      'export type Phase = (typeof PHASES)[number];',
      'const TABLE: { readonly [K in Phase]: K } = { resolve: "resolve", discover: "discover", capture: "capture" };',
      'export const FROM_TABLE: readonly Phase[] = Object.values(TABLE);',
      'export const SUBSET: readonly Phase[] = ["resolve", "discover"];',
      'export const FULL_READONLY: readonly Phase[] = ["resolve", "discover", "capture"];',
      'export const FULL_MUTABLE: Phase[] = ["resolve", "discover", "capture"];',
      'export const FULL_GENERIC: ReadonlyArray<Phase> = ["resolve", "discover", "capture"];',
      'export const FULL_SATISFIES = ["resolve", "discover", "capture"] as const satisfies readonly Phase[];',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([
      `${UNVERIFIED_UNION_LIST}:6`,
      `${UNVERIFIED_UNION_LIST}:7`,
      `${UNVERIFIED_UNION_LIST}:8`,
      `${UNVERIFIED_UNION_LIST}:9`,
    ]);
  });
});
