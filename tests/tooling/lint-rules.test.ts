// Guards the developer, not the user: a lint rule that silently stops matching lets the next agent copy the
// pattern it was meant to stop.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const SWITCH_EXHAUSTIVE = '@typescript-eslint/switch-exhaustiveness-check';
const UNNECESSARY_CONDITION = '@typescript-eslint/no-unnecessary-condition';
const UNSAFE_TYPE_ASSERTION = '@typescript-eslint/no-unsafe-type-assertion';
const UNNECESSARY_TYPE_ASSERTION = '@typescript-eslint/no-unnecessary-type-assertion';
const NON_NULL_ASSERTION = '@typescript-eslint/no-non-null-assertion';

async function lintSnippet(code: string, lintedAs: string): Promise<Finding[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, lintedAs) });
  return (result?.messages ?? []).map((message) => ({ rule: message.ruleId, line: message.line, message: message.message }));
}

describe('timer rules', () => {
  it('report timer globals, timers reached through global objects and the timers modules, pointing at state waits', async () => {
    const findings = await lintFixture('timers.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${TIMERS}:1`, `${TIMERS}:2`, `${TIMERS}:4`, `${TIMERS}:5`, `${TIMERS}:6`, `${TIMERS}:7`]);
    expect(findings.every((finding) => finding.message.includes('Wait on a state, not on time'))).toBe(true);
    expect(findings[0]?.message).toContain('takes `Timers` from its caller');
    expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 時間與非同步'))).toBe(true);
  });

  it('report AbortSignal.timeout, also through globalThis, pointing at deadline, and Playwright waitForTimeout', async () => {
    const findings = await lintFixture('deadlines.ts', 'tests/transport/web/flow.test.ts');
    expect(located(findings)).toEqual([`${TIMERS}:3`, `${TIMERS}:4`, `${TIMERS}:5`]);
    expect(findings[0]?.message).toContain('`deadline`');
    expect(findings[1]?.message).toContain('`deadline`');
    expect(findings[2]?.message).toContain('Wait on a state, not on time');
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

  it('report timers and sleeps hidden in test strings and child-process commands, pointing at the idle-process helper', async () => {
    for (const lintedAs of ['tests/scripts/lib/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('string-timers.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${STRING_TIMERS}:4`, `${STRING_TIMERS}:5`, `${STRING_TIMERS}:6`,
        `${STRING_TIMERS}:7`, `${STRING_TIMERS}:8`, `${STRING_TIMERS}:9`,
        `${STRING_TIMERS}:10`, `${STRING_TIMERS}:11`,
      ]);
      expect(findings.every((finding) => finding.message.includes('IDLE_CHILD_SOURCE')), lintedAs).toBe(true);
      expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 時間與非同步')), lintedAs).toBe(true);
      expect(await lintFixture('string-timers-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
  });

  it('report setImmediate, queueMicrotask and process.nextTick in tests, leaving only tests/support/wait.ts alone', async () => {
    for (const lintedAs of ['tests/domain/jobs/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('test-ticks.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${TEST_TICKS}:1`, `${TEST_TICKS}:3`, `${TEST_TICKS}:4`, `${TEST_TICKS}:5`, `${TEST_TICKS}:6`,
      ]);
      expect(findings.every((finding) => finding.message.includes('flushMicrotasks')), lintedAs).toBe(true);
      expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 時間與非同步')), lintedAs).toBe(true);
      expect(await lintFixture('test-ticks-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
    expect(await lintFixture('test-ticks.ts', 'tests/support/wait.ts')).toEqual([]);
  });

  it('report elapsed-time assertions using Date.now() or performance.now() differences, pointing at injected timers', async () => {
    for (const lintedAs of ['tests/transport/server/sample.test.ts', '.claude/skills/verify/tests/sample.test.ts']) {
      const findings = await lintFixture('elapsed-time.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        `${ELAPSED_TIME}:8`, `${ELAPSED_TIME}:11`, `${ELAPSED_TIME}:14`, `${ELAPSED_TIME}:17`,
      ]);
      expect(findings.every((finding) => finding.message.includes('Inject `Timers`')), lintedAs).toBe(true);
      expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 時間與非同步')), lintedAs).toBe(true);
      expect(await lintFixture('elapsed-time-ok.ts', lintedAs), lintedAs).toEqual([]);
    }
  });
});

describe('effect hook rules', () => {
  it('report useEffect and useLayoutEffect as named imports and as properties, pointing at useSyncExternalStore', async () => {
    const findings = await lintFixture('use-effect.tsx', 'src/transport/web/App.tsx');
    expect(located(findings)).toEqual([`${EFFECTS}:1`, `${EFFECTS}:1`, `${EFFECTS}:6`, `${EFFECTS}:7`]);
    expect(findings.every((finding) => finding.message.includes('useSyncExternalStore'))).toBe(true);
    expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section React'))).toBe(true);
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
  it('reports console, also through global objects, everywhere in src but the log module, pointing at LogWriter', async () => {
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx', 'src/desktop/electron/main.ts']) {
      const findings = await lintFixture('console.ts', lintedAs);
      expect(located(findings), lintedAs).toEqual([
        'no-restricted-globals:1', 'no-restricted-properties:2', 'no-restricted-properties:3', 'no-restricted-globals:4',
      ]);
      expect(findings.every((finding) => finding.message.includes('`LogWriter`')), lintedAs).toBe(true);
      expect(findings[0]?.message).toContain('docs/code-guidelines.md, section Log');
    }
  });

  it('leaves the log module, tests and scripts alone', async () => {
    for (const lintedAs of ['src/domain/log/collector-log.ts', 'tests/domain/jobs/report.test.ts', 'scripts/report.mjs']) {
      expect(await lintFixture('console.ts', lintedAs), lintedAs).toEqual([]);
    }
  });
});

describe('type rules', () => {
  it('report any everywhere, pointing at unknown', async () => {
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'tests/domain/jobs/parse.test.ts', 'vite.config.ts']) {
      const findings = (await lintFixture('any.ts', lintedAs)).filter((finding) => finding.rule === 'no-restricted-syntax');
      expect(located(findings), lintedAs).toEqual(['no-restricted-syntax:1', 'no-restricted-syntax:1']);
      expect(findings[0]?.message).toContain('Use `unknown`');
    }
  });

  it('report @ts-nocheck, @ts-ignore and @ts-expect-error, pointing at fixing the type', async () => {
    const findings = await lintFixture('ts-directives.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:1`, `${COMMENT_RULE}:3`, `${COMMENT_RULE}:5`]);
    expect(findings.every((finding) => finding.message.includes('Fix the type instead'))).toBe(true);
    expect(findings[0]?.message).toContain('docs/code-guidelines.md, section 型別');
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
    expect(findings.every((finding) => finding.message.includes('type guard or parser function'))).toBe(true);
    expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 型別'))).toBe(true);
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
    expect(findings.every((finding) => finding.message.includes('Initialize the value'))).toBe(true);
    expect(findings.every((finding) => finding.message.includes('docs/code-guidelines.md, section 模組與依賴'))).toBe(true);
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
    expect(findings.find((finding) => finding.rule === COMMENT_RULE)?.message).toContain('add it to eslint.config.ts');
  });
});

describe('comment rule', () => {
  it('reports explaining comments, and accepts an External: comment with its continuation lines', async () => {
    const findings = await lintFixture('comments.ts', 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${COMMENT_RULE}:1`, `${COMMENT_RULE}:3`, `${COMMENT_RULE}:10`, `${COMMENT_RULE}:12`]);
    expect(findings[0]?.message).toContain('renaming, extracting a function, adding a type or writing a test');
    expect(findings[0]?.message).toContain('`// External:`');
    expect(findings[0]?.message).toContain('docs/code-guidelines.md, section Comment');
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
    expect(findings[0]?.message).toContain('only on an exported declaration of a public file');
    expect(findings[0]?.message).toContain('docs/code-guidelines.md, section Comment');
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
    expect(findings[1]?.message).toContain('in its `it` name');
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
  it('rejects casting errors to NodeJS.ErrnoException (including unions and generic wrappers) in src and points to errorCode', async () => {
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
    expect(findings.every((finding) => finding.message.includes('errorCode(error)'))).toBe(true);
  });

  it('rejects hand-written typeof x === "object" checks in src outside the allowlist and points to isRecord', async () => {
    const code = [
      'export function check(value: unknown): boolean {',
      '  return typeof value === "object" && value !== null;',
      '}',
    ].join('\n');
    const findings = await lintSnippet(code, 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([`${RAW_OBJECT_GUARD}:2`]);
    expect(findings[0]?.message).toContain('isRecord(value)');

    const allowed = await lintSnippet(code, 'src/shared/lib/records.ts');
    expect(allowed.filter((finding) => finding.rule === RAW_OBJECT_GUARD)).toEqual([]);

    const extensionAllowed = await lintSnippet(code, 'src/transport/extension/connection.ts');
    expect(extensionAllowed.filter((finding) => finding.rule === RAW_OBJECT_GUARD)).toEqual([]);
  });
});

describe('type-aware rules', () => {
  it('rejects non-exhaustive switches on union types (including default catch-alls) and accepts exhaustive switches', async () => {
    const bad = [
      'type Phase = "idle" | "running" | "done";',
      'export function label(phase: Phase): string {',
      '  switch (phase) {',
      '    case "idle": return "idle";',
      '    default: return "other";',
      '  }',
      '}',
    ].join('\n');
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx']) {
      expect(located(await lintSnippet(bad, lintedAs)), lintedAs).toEqual([`${SWITCH_EXHAUSTIVE}:3`]);
    }

    const ok = [
      'type Phase = "idle" | "running" | "done";',
      'export function label(phase: Phase): string {',
      '  switch (phase) {',
      '    case "idle": return "idle";',
      '    case "running": return "running";',
      '    case "done": return "done";',
      '  }',
      '}',
    ].join('\n');
    for (const lintedAs of ['src/domain/jobs/job-runner.ts', 'src/transport/web/App.tsx']) {
      expect(await lintSnippet(ok, lintedAs), lintedAs).toEqual([]);
    }
  });

  it('rejects unnecessary conditionals and optional chains, and accepts narrowing checks', async () => {
    const bad = [
      'export function read(value: { name: string }): string {',
      '  if (value) return value?.name ?? "fallback";',
      '  return "";',
      '}',
    ].join('\n');
    const findings = await lintSnippet(bad, 'src/domain/jobs/job-runner.ts');
    expect(located(findings)).toEqual([
      `${UNNECESSARY_CONDITION}:2`,
      `${UNNECESSARY_CONDITION}:2`,
      `${UNNECESSARY_CONDITION}:2`,
    ]);

    const ok = [
      'export function read(value: { name?: string } | null): string {',
      '  if (!value) return "";',
      '  return value.name ?? "fallback";',
      '}',
    ].join('\n');
    expect(await lintSnippet(ok, 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('rejects unsafe type assertions across JSON.parse, yaml.parse, response.json and workerData boundaries, and accepts guarded parsing', async () => {
    const bad = [
      'import { parse as parseYaml } from "yaml";',
      'import { workerData } from "node:worker_threads";',
      'interface Payload { id: string }',
      'export function fromJson(raw: string): Payload { return JSON.parse(raw) as Payload; }',
      'export function fromYaml(raw: string): Payload { return parseYaml(raw) as Payload; }',
      'export async function fromResponse(response: Response): Promise<Payload> { return await response.json() as Payload; }',
      'export function fromWorker(): Payload { return workerData as Payload; }',
      'export function fromUnknown(value: unknown): Payload { return value as Payload; }',
    ].join('\n');
    expect(located(await lintSnippet(bad, 'src/domain/jobs/job-runner.ts'))).toEqual([
      `${UNSAFE_TYPE_ASSERTION}:4`,
      `${UNSAFE_TYPE_ASSERTION}:5`,
      `${UNSAFE_TYPE_ASSERTION}:6`,
      `${UNSAFE_TYPE_ASSERTION}:7`,
      `${UNSAFE_TYPE_ASSERTION}:8`,
    ]);

    const ok = [
      'import { isRecord } from "../../shared/lib/records.js";',
      'interface Payload { id: string }',
      'export function parsePayload(raw: string): Payload | null {',
      '  const value: unknown = JSON.parse(raw);',
      '  if (!isRecord(value) || typeof value.id !== "string") return null;',
      '  return { id: value.id };',
      '}',
      'export const MODES = ["a", "b"] as const;',
    ].join('\n');
    expect(await lintSnippet(ok, 'src/domain/jobs/job-runner.ts')).toEqual([]);
  });

  it('rejects unnecessary type assertions and non-null assertions in both Node and Web src, leaving tests alone', async () => {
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
    const UNVERIFIED_UNION_LIST = 'xr-collector/no-unverified-union-list';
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
    expect(findings[0]?.message).toContain('as const');
    expect(findings[0]?.message).toContain('docs/code-guidelines.md, section 型別');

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
