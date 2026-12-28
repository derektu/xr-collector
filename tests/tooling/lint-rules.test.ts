// Guards the developer, not the user: a lint rule that silently stops matching lets the next agent copy the
// pattern it was meant to stop, and a broken doc link in a lint message misleads the reader.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { isPublicFile } from '../../tooling/eslint/comment-policy.js';
import { noUnverifiedUnionList } from '../../tooling/eslint/no-unverified-union-list.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const fixtures = path.join(repoRoot, 'tests', 'tooling', 'fixtures', 'lint');
// External: @typescript-eslint/typescript-estree (v8.73.0) infers singleRun=true when CI=true and reads project files from disk instead of the text passed to ESLint.lintText().
function createTestEslint(cwd: string): ESLint {
  return new ESLint({
    cwd,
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
}

const eslint = createTestEslint(repoRoot);

interface Finding {
  rule: string | null;
  line: number;
  message: string;
}

async function lintFixture(name: string, lintedAs: string): Promise<Finding[]> {
  const code = readFileSync(path.join(fixtures, name), 'utf8');
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, lintedAs) });
  return (result?.messages ?? []).map((message) => ({ rule: message.ruleId, line: message.line, message: message.message }));
}

async function lintSnippet(code: string, lintedAs: string): Promise<Finding[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, lintedAs) });
  return (result?.messages ?? []).map((message) => ({ rule: message.ruleId, line: message.line, message: message.message }));
}

const located = (findings: Finding[]): string[] => findings.map((finding) => `${finding.rule}:${finding.line}`);
const COMMENT_RULE = 'xr-collector/comment-policy';
const TIMERS = 'xr-collector/no-timers';
const STRING_TIMERS = 'xr-collector/no-string-timers';
const TEST_TICKS = 'xr-collector/no-test-ticks';
const ELAPSED_TIME = 'xr-collector/no-elapsed-time-assertions';
const EFFECTS = 'xr-collector/no-effect-hooks';
const DOUBLE_ASSERTION = 'xr-collector/no-double-assertion';
const DEFINITE_ASSIGNMENT = 'xr-collector/no-definite-assignment';
const ERRNO_ASSERTION = 'xr-collector/no-errno-assertion';
const RAW_OBJECT_GUARD = 'xr-collector/no-raw-object-guard';
const UNNECESSARY_TYPE_ASSERTION = '@typescript-eslint/no-unnecessary-type-assertion';
const NON_NULL_ASSERTION = '@typescript-eslint/no-non-null-assertion';
const UNVERIFIED_UNION_LIST = 'xr-collector/no-unverified-union-list';

describe('guideline section links', () => {
  it('points every lint rule section reference at an existing heading in docs/code-guidelines.md', () => {
    const guidelines = readFileSync(path.join(repoRoot, 'docs/code-guidelines.md'), 'utf8');
    const headings = new Set(
      [...guidelines.matchAll(/^#{2,3}\s+(.+)$/gmu)].map((match) => match[1]!.trim()),
    );
    const ruleFiles = [
      'eslint.config.ts',
      ...readdirSync(path.join(repoRoot, 'tooling/eslint'))
        .filter((name) => name.endsWith('.ts'))
        .sort()
        .map((name) => `tooling/eslint/${name}`),
    ];
    const references = ruleFiles.flatMap((file) => {
      const text = readFileSync(path.join(repoRoot, file), 'utf8');
      return [...text.matchAll(/See docs\/code-guidelines\.md,\s*section\s+([^.\n'"`]+)/gu)]
        .map((match) => ({ file, section: match[1]!.trim() }));
    });
    expect(references.length).toBeGreaterThan(10);
    const broken = references.filter(({ section }) => !headings.has(section));
    expect(broken).toEqual([]);
  });
});

describe('timer rules', () => {
  it('report timer globals, timers reached through global objects and the timers modules', async () => {
    const findings = await lintFixture('timers.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${TIMERS}:1`, `${TIMERS}:2`, `${TIMERS}:4`, `${TIMERS}:5`, `${TIMERS}:6`, `${TIMERS}:7`]);
  });

  it('report AbortSignal.timeout, also through globalThis, and Playwright waitForTimeout', async () => {
    const findings = await lintFixture('deadlines.ts', 'tests/transport/web/flow.test.ts');
    expect(located(findings)).toEqual([`${TIMERS}:3`, `${TIMERS}:4`, `${TIMERS}:5`]);
  });

  it('cover src, tests, scripts and the verify skill', async () => {
    for (const lintedAs of ['tests/domain/jobs/poll.test.ts', 'scripts/poll.mjs', '.claude/skills/verify/scripts/lib/poll.mjs', '.claude/skills/verify/flows/poll.mjs']) {
      expect(located(await lintFixture('timers.ts', lintedAs)), lintedAs).toHaveLength(6);
    }
  });

  it('leave a timer type named through typeof alone', async () => {
    expect(await lintFixture('timer-type.ts', 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('leave the time module, the UI infra folder, held-captures, the two wait helpers and the verify skill\'s simulated latency alone', async () => {
    for (const lintedAs of ['src/shared/lib/time.ts', 'src/transport/web/infra/timing.ts', 'tests/support/held-captures.ts', 'scripts/lib/wait.mjs', '.claude/skills/verify/scripts/lib/wait.mjs', '.claude/skills/verify/scripts/lib/simulated-latency.mjs', 'vite.config.ts']) {
      expect(await lintFixture('timers.ts', lintedAs), lintedAs).toEqual([]);
      expect(await lintFixture('deadlines.ts', lintedAs), lintedAs).toEqual([]);
    }
    expect(located(await lintFixture('timers.ts', 'tests/support/synthetic-feeds.ts'))).toHaveLength(6);
  });

  it('report timers and sleeps hidden in test strings and child-process commands', async () => {
    for (const lintedAs of ['tests/scripts/lib/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('string-timers.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${STRING_TIMERS}:4`, `${STRING_TIMERS}:5`, `${STRING_TIMERS}:6`,
        `${STRING_TIMERS}:7`, `${STRING_TIMERS}:8`, `${STRING_TIMERS}:9`,
        `${STRING_TIMERS}:10`, `${STRING_TIMERS}:11`,
      ]);
      expect(await lintFixture('string-timers-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
  });

  it('report setImmediate, queueMicrotask and process.nextTick in tests, leaving only tests/support/wait.ts alone', async () => {
    for (const lintedAs of ['tests/domain/jobs/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('test-ticks.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${TEST_TICKS}:1`, `${TEST_TICKS}:3`, `${TEST_TICKS}:4`, `${TEST_TICKS}:5`, `${TEST_TICKS}:6`,
      ]);
      expect(await lintFixture('test-ticks-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
    expect(await lintFixture('test-ticks.ts', 'tests/support/wait.ts')).toEqual([]);
  });

  it('report elapsed-time assertions using Date.now() or performance.now() differences', async () => {
    for (const lintedAs of ['tests/transport/server/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('elapsed-time.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${ELAPSED_TIME}:8`, `${ELAPSED_TIME}:11`, `${ELAPSED_TIME}:14`, `${ELAPSED_TIME}:17`,
      ]);
      expect(await lintFixture('elapsed-time-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
  });

  it('report vi.waitFor, vi.waitUntil, expect.poll and custom test timeouts across tests and verify tests', async () => {
    const bad = [
      'vi.waitFor(() => true);',
      'vi.waitUntil(() => true);',
      'expect.poll(() => 1);',
      'it("a", { timeout: 5000 }, () => {});',
      'it("b", () => {}, 5000);',
      'describe("c", { timeout: 1000 }, () => {});',
      'it.skipIf(true)("d", () => {}, 10_000);',
    ].join('\n');
    for (const lintedAs of ['tests/domain/jobs/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual([
        'no-restricted-properties:1',
        'no-restricted-properties:2',
        'no-restricted-properties:3',
        'no-restricted-syntax:4',
        'no-restricted-syntax:5',
        'no-restricted-syntax:6',
        'no-restricted-syntax:7',
      ]);
    }
    expect(await lintSnippet('it("ok", () => {});\n', 'tests/domain/jobs/sample.test.ts')).toEqual([]);
    expect(await lintSnippet(bad, 'tests/support/wait.ts')).toEqual([]);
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

describe('effect hook rules', () => {
  it('report useEffect and useLayoutEffect as named imports and as properties', async () => {
    const findings = await lintFixture('use-effect.tsx', 'src/transport/web/App.tsx');
    expect(located(findings)).toEqual([`${EFFECTS}:1`, `${EFFECTS}:1`, `${EFFECTS}:6`, `${EFFECTS}:7`]);
  });

  it('leave a namespace import of React and its other hooks alone', async () => {
    expect(await lintFixture('react-namespace.tsx', 'src/transport/web/App.tsx')).toEqual([]);
  });

  it('let the UI infra folder use them under the rules of hooks', async () => {
    expect(await lintFixture('use-effect.tsx', 'src/transport/web/infra/timing.ts')).toEqual([]);
    expect(located(await lintFixture('hooks-misuse.tsx', 'src/transport/web/infra/timing.ts'))).toEqual([
      'react-hooks/rules-of-hooks:4',
      'react-hooks/exhaustive-deps:4',
    ]);
  });
});

describe('console rule', () => {
  it('reports console, also through global objects, everywhere in src but the log module', async () => {
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx', 'src/desktop/electron/main.ts']) {
      const findings = await lintFixture('console.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        'no-restricted-globals:1', 'no-restricted-properties:2', 'no-restricted-properties:3', 'no-restricted-globals:4',
      ]);
    }
  });

  it('leaves the log module, tests and scripts alone', async () => {
    for (const lintedAs of ['src/domain/log/collector-log.ts', 'tests/domain/jobs/report.test.ts', 'scripts/report.mjs']) {
      expect(await lintFixture('console.ts', lintedAs), lintedAs).toEqual([]);
    }
  });
});

describe('type rules', () => {
  it('report any everywhere, including inside src, tests and scripts', async () => {
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'tests/domain/jobs/parse.test.ts', 'scripts/sample.ts', 'vite.config.ts']) {
      const findings = (await lintFixture('any.ts', lintedAs)).filter((finding) => finding.rule === 'no-restricted-syntax');
      expect(located(findings), lintedAs).toEqual(['no-restricted-syntax:1', 'no-restricted-syntax:1']);
    }
  });

  it('report @ts-nocheck, @ts-ignore and @ts-expect-error', async () => {
    const findings = await lintFixture('ts-directives.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:1`, `${COMMENT_RULE}:3`, `${COMMENT_RULE}:5`]);
  });

  it('report chained type assertions in src, leaving single assertions, as const and non-src files alone', async () => {
    const findings = (await lintFixture('double-assertion.ts', 'src/domain/jobs/job-runner.ts'))
      .filter((finding) => finding.rule === DOUBLE_ASSERTION);
    expect(located(findings)).toEqual([
      `${DOUBLE_ASSERTION}:2`,
      `${DOUBLE_ASSERTION}:3`,
      `${DOUBLE_ASSERTION}:4`,
      `${DOUBLE_ASSERTION}:5`,
      `${DOUBLE_ASSERTION}:6`,
    ]);
    expect((await lintFixture('double-assertion-ok.ts', 'src/domain/jobs/job-runner.ts')).filter((finding) => finding.rule === DOUBLE_ASSERTION)).toEqual([]);
    for (const lintedAs of ['tests/domain/jobs/values.test.ts', 'tooling/sample.ts', 'vite.config.ts']) {
      expect(await lintFixture('double-assertion.ts', lintedAs), lintedAs).toEqual([]);
    }
  });

  it('report definite assignment assertions in src, leaving normal negation, non-null access, initialized fields and non-src files alone', async () => {
    const findings = (await lintFixture('definite-assignment.ts', 'src/app/runtime/bearer-auth.ts'))
      .filter((finding) => finding.rule === DEFINITE_ASSIGNMENT);
    expect(located(findings)).toEqual([
      `${DEFINITE_ASSIGNMENT}:2`,
      `${DEFINITE_ASSIGNMENT}:8`,
      `${DEFINITE_ASSIGNMENT}:9`,
    ]);
    expect((await lintFixture('definite-assignment-ok.ts', 'src/app/runtime/bearer-auth.ts')).filter((finding) => finding.rule === DEFINITE_ASSIGNMENT)).toEqual([]);
    for (const lintedAs of ['tests/app/runtime/sample.test.ts', 'tooling/sample.ts', 'vite.config.ts']) {
      expect(await lintFixture('definite-assignment.ts', lintedAs), lintedAs).toEqual([]);
    }
  });
});

describe('inline configuration', () => {
  it('has no effect: the rules an inline directive switches off still report, and so does the directive', async () => {
    const findings = await lintFixture('lint-directives.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings.filter((finding) => finding.rule !== null))).toEqual([
      `${COMMENT_RULE}:1`,
      `${TIMERS}:2`,
      `${COMMENT_RULE}:3`,
      'no-restricted-syntax:4',
    ]);
  });
});

describe('comment rule', () => {
  it('reports explaining comments, and accepts an External: comment with its continuation lines', async () => {
    const findings = await lintFixture('comments.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:1`, `${COMMENT_RULE}:3`, `${COMMENT_RULE}:10`, `${COMMENT_RULE}:12`]);
  });

  it('takes only an SPDX-License-Identifier line before the code as a license header', async () => {
    expect(located(await lintFixture('license-mention.ts', 'src/domain/jobs/job-runner.ts'))).toEqual([`${COMMENT_RULE}:1`]);
  });

  it('accepts license headers, references, External: comments and tool directives', async () => {
    expect(await lintFixture('compliant.ts', 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('accepts doc comments on exported declarations of a public file and their public members only', async () => {
    const findings = await lintFixture('doc-comments.ts', 'src/shared/jobs/job-role.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:20`, `${COMMENT_RULE}:22`, `${COMMENT_RULE}:24`, `${COMMENT_RULE}:29`, `${COMMENT_RULE}:47`]);
  });

  it('reports every doc comment in a file no entry re-exports', async () => {
    const findings = await lintFixture('doc-comments.ts', 'src/domain/jobs/job-board.ts');
    expect(findings).toHaveLength(17);
    expect(new Set(findings.map((finding) => finding.rule))).toEqual(new Set([COMMENT_RULE]));
  });

  it('treats a file a module entry re-exports as public', async () => {
    expect(await lintFixture('doc-comments.ts', 'src/domain/jobs/job-executor.ts')).toHaveLength(5);
  });

  it('finds the public files whatever folder ESLint runs from', async () => {
    const fromSrc = createTestEslint(path.join(repoRoot, 'src'));
    const code = readFileSync(path.join(fixtures, 'doc-comments.ts'), 'utf8');
    const [result] = await fromSrc.lintText(code, { filePath: path.join(repoRoot, 'src/domain/jobs/job-executor.ts') });
    expect(result?.messages).toHaveLength(5);
  });

  it('accepts in a test file only the header before the code and External: comments', async () => {
    const findings = await lintFixture('test-comments.ts', 'tests/domain/jobs/queue.test.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:5`, `${COMMENT_RULE}:9`, `${COMMENT_RULE}:11`]);
  });

  it('accepts doc comments on the exports of tests/support, the files tests share', async () => {
    expect(located(await lintFixture('test-comments.ts', 'tests/support/queue.ts'))).toEqual([`${COMMENT_RULE}:9`, `${COMMENT_RULE}:11`]);
  });
});

describe('public files', () => {
  const root = path.join(fixtures, 'public-tree');
  const file = (relative: string) => path.join(root, relative);

  it('are the files under src/shared, the module entries and what they re-export, followed through further re-exports', () => {
    expect(isPublicFile(root, file('src/shared/things/contract.ts'))).toBe(true);
    expect(isPublicFile(root, file('src/domain/things/index.ts'))).toBe(true);
    expect(isPublicFile(root, file('src/domain/things/thing.ts'))).toBe(true);
    expect(isPublicFile(root, file('src/domain/things/nested/index.ts'))).toBe(true);
    expect(isPublicFile(root, file('src/domain/things/deeper.ts'))).toBe(true);
  });

  it('exclude a file only a folder below a module re-exports, and files outside src', () => {
    expect(isPublicFile(root, file('src/domain/things/internal.ts'))).toBe(false);
    expect(isPublicFile(root, file('src/domain/things/deep/index.ts'))).toBe(false);
    expect(isPublicFile(root, file('tests/domain/things/index.ts'))).toBe(false);
  });
});

describe('bulk suppressions', () => {
  const lintSuppressed = (counts: Record<string, Record<string, number>>) => {
    const location = path.join(mkdtempSync(path.join(os.tmpdir(), 'xr-lint-suppressions-')), 'eslint-suppressions.json');
    const suppressions = Object.fromEntries(Object.entries(counts).map(([name, rules]) => [
      `tests/tooling/fixtures/lint/${name}`, Object.fromEntries(Object.entries(rules).map(([rule, count]) => [rule, { count }])),
    ]));
    writeFileSync(location, JSON.stringify(suppressions));
    const files = Object.keys(counts).map((name) => `tests/tooling/fixtures/lint/${name}`);
    return spawnSync(process.execPath, [path.join(repoRoot, 'node_modules/eslint/bin/eslint.js'), '--no-ignore', '--max-warnings', '0', '--suppressions-location', location, ...files], { cwd: repoRoot, encoding: 'utf8' });
  };

  it('pass a file whose violations stay within its recorded count', () => {
    expect(lintSuppressed({ 'suppressed-one.ts': { [TIMERS]: 1 } }).status).toBe(0);
  });

  it('fail lint when a suppressed file gains one more violation, reporting each one', () => {
    const result = lintSuppressed({ 'suppressed-two.ts': { [TIMERS]: 1 } });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/1:1\s+error/u);
    expect(result.stdout).toMatch(/2:1\s+error/u);
  });

  it('fail lint when a file trades a recorded useEffect for a timer', () => {
    const result = lintSuppressed({ 'suppressed-one.ts': { [EFFECTS]: 1 } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain(TIMERS);
  });

  it('fail lint when a suppression no longer matches a violation, until it is pruned', () => {
    const result = lintSuppressed({ 'suppressed-one.ts': { [TIMERS]: 2 } });
    expect(result.status).toBe(2);
    expect(result.stderr + result.stdout).toContain('--prune-suppressions');
  });
});

describe('errno and raw object guard rules', () => {
  it('rejects casting errors to NodeJS.ErrnoException (including unions and generic wrappers) in src', async () => {
    const code = [
      'export function read(error: unknown): string | undefined {',
      '  const a = (error as NodeJS.ErrnoException).code;',
      '  const b = (error as NodeJS.ErrnoException | undefined)?.code;',
      '  const c = (error as Partial<NodeJS.ErrnoException>).code;',
      '  return a ?? b ?? c;',
      '}',
    ].join('\n');
    const findings = (await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))
      .filter((finding) => finding.rule === ERRNO_ASSERTION);
    expect(located(findings)).toEqual([`${ERRNO_ASSERTION}:2`, `${ERRNO_ASSERTION}:3`, `${ERRNO_ASSERTION}:4`]);
  });

  it('rejects hand-written typeof x === "object" checks in src outside the allowlist', async () => {
    const code = [
      'export function check(value: unknown): boolean {',
      '  return typeof value === "object" && value !== null;',
      '}',
    ].join('\n');
    expect(located(await lintSnippet(code, 'src/domain/jobs/job-runner.ts'))).toEqual([`${RAW_OBJECT_GUARD}:2`]);

    const allowed = await lintSnippet(code, 'src/shared/lib/records.ts');
    expect(allowed.filter((finding) => finding.rule === RAW_OBJECT_GUARD)).toEqual([]);

    const extensionAllowed = await lintSnippet(code, 'src/transport/extension/connection.ts');
    expect(extensionAllowed.filter((finding) => finding.rule === RAW_OBJECT_GUARD)).toEqual([]);
  });
});

describe('type-aware rules', () => {
  it('enables type-aware @typescript-eslint rules under both Node and Web tsconfigs, leaving tests alone', async () => {
    const bad = [
      'export function read(name: string, list: string[]): string {',
      '  const redundant = name as string;',
      '  return redundant + list[0]!;',
      '}',
    ].join('\n');
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx', 'src/transport/extension/connection.ts']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual([
        `${UNNECESSARY_TYPE_ASSERTION}:2`,
        `${NON_NULL_ASSERTION}:3`,
      ]);
    }
    expect(await lintSnippet(bad, 'tests/domain/jobs/sample.test.ts')).toEqual([]);
  });

  it('rejects hand-written readonly Union[] arrays for closed string unions and incomplete validation lists, while allowing single-source and explicit subsets', async () => {
    const bad = [
      'import { isOneOf } from "../../shared/lib/guards.js";',
      'import { sqlOneOf } from "../../shared/lib/sqlite-rows.js";',
      'type Phase = "resolve" | "discover" | "capture";',
      'const FULL: readonly Phase[] = ["resolve", "discover", "capture"];',
      'const FULL_MUTABLE: Phase[] = ["resolve", "discover", "capture"];',
      'const FULL_CONST: readonly Phase[] = ["resolve", "discover", "capture"] as const;',
      'const FULL_SATISFIES = ["resolve", "discover", "capture"] as const satisfies readonly Phase[];',
      'const PARTIAL_VALIDATED: ReadonlyArray<Phase> = ["resolve", "discover"];',
      'function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null { return isOneOf(value, allowed) ? value : null; }',
      'export function check(value: unknown, row: Record<string, unknown>): boolean {',
      '  return isOneOf(value, FULL) || isOneOf(value, FULL_MUTABLE) || isOneOf(value, FULL_CONST) || isOneOf(value, FULL_SATISFIES) || oneOf(value, PARTIAL_VALIDATED) !== null || sqlOneOf(row, "phase", PARTIAL_VALIDATED) === "resolve";',
      '}',
    ].join('\n');
    const findings = await lintSnippet(bad, 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([
      `${UNVERIFIED_UNION_LIST}:4`,
      `${UNVERIFIED_UNION_LIST}:5`,
      `${UNVERIFIED_UNION_LIST}:6`,
      `${UNVERIFIED_UNION_LIST}:7`,
      `${UNVERIFIED_UNION_LIST}:11`,
      `${UNVERIFIED_UNION_LIST}:11`,
    ]);

    const crossFileOk = [
      'import { isOneOf } from "../../../shared/lib/guards.js";',
      'import { RECORD_TYPES } from "./activity-presentation.js";',
      'export function check(value: unknown): boolean { return isOneOf(value, RECORD_TYPES); }',
    ].join('\n');
    expect(await lintSnippet(crossFileOk, 'src/transport/web/activity/Activity.tsx')).toEqual([]);

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'xr-lint-union-'));
    try {
      writeFileSync(path.join(tempDir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['./*.ts'],
      }));
      writeFileSync(path.join(tempDir, 'lists.ts'), [
        'export const PHASES = ["resolve", "discover", "capture"] as const;',
        'export type Phase = (typeof PHASES)[number];',
        'export const PARTIAL: readonly Phase[] = ["resolve", "discover"];',
        'export const EXPLICIT_SUBSET = ["resolve", "discover"] as const satisfies readonly Phase[];',
      ].join('\n'));
      writeFileSync(path.join(tempDir, 'caller.ts'), [
        'import { EXPLICIT_SUBSET, PARTIAL, PARTIAL as RENAMED_PARTIAL, PHASES } from "./lists.js";',
        'function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {',
        '  return typeof value === "string" && (allowed as readonly string[]).includes(value);',
        '}',
        'export function check(value: unknown): boolean {',
        '  return isOneOf(value, PARTIAL) || isOneOf(value, RENAMED_PARTIAL) || isOneOf(value, EXPLICIT_SUBSET) || isOneOf(value, PHASES);',
        '}',
      ].join('\n'));
      const isolatedEslint = new ESLint({
        cwd: tempDir,
        overrideConfigFile: true,
        overrideConfig: [
          {
            files: ['**/*.ts'],
            languageOptions: {
              parser: tseslint.parser,
              parserOptions: {
                project: './tsconfig.json',
                tsconfigRootDir: tempDir,
                disallowAutomaticSingleRunInference: true,
              },
            },
            plugins: { 'xr-collector': { rules: { 'no-unverified-union-list': noUnverifiedUnionList } } },
            rules: { [UNVERIFIED_UNION_LIST]: 'error' },
          },
        ],
      });
      const [callerResult] = await isolatedEslint.lintFiles([path.join(tempDir, 'caller.ts')]);
      const callerFindings = (callerResult?.messages ?? []).map((message) => ({
        rule: message.ruleId,
        line: message.line,
        message: message.message,
      }));
      expect(located(callerFindings)).toEqual([
        `${UNVERIFIED_UNION_LIST}:6`,
        `${UNVERIFIED_UNION_LIST}:6`,
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    const webBad = [
      'type Tab = "a" | "b";',
      'export const TABS: readonly Tab[] = ["a", "b"];',
    ].join('\n');
    expect(located(await lintSnippet(webBad, 'src/transport/web/App.tsx'))).toEqual([
      `${UNVERIFIED_UNION_LIST}:2`,
    ]);

    const ok = [
      'import { isOneOf } from "../../shared/lib/guards.js";',
      'import { sqlOneOf } from "../../shared/lib/sqlite-rows.js";',
      'export const PHASES = ["resolve", "discover", "capture"] as const;',
      'export type Phase = (typeof PHASES)[number];',
      'const PHASE_TABLE: { readonly [K in Phase]: K } = { resolve: "resolve", discover: "discover", capture: "capture" };',
      'export const ALL_PHASES: readonly Phase[] = Object.values(PHASE_TABLE);',
      'const ACTIVE_SET: ReadonlySet<Phase> = new Set(["resolve", "discover"]);',
      'const ACTIVE_SUBSET = ["resolve", "discover"] as const satisfies readonly Phase[];',
      'const FILTER_ONLY: readonly Phase[] = ["capture"];',
      'export function check(value: unknown, phase: Phase, row: Record<string, unknown>): boolean {',
      '  return isOneOf(value, PHASES) || isOneOf(value, ALL_PHASES) || isOneOf(value, ACTIVE_SUBSET) || sqlOneOf(row, "phase", ALL_PHASES) === phase || ACTIVE_SET.has(phase) || FILTER_ONLY.includes(phase);',
      '}',
    ].join('\n');
    expect(await lintSnippet(ok, 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });
});
