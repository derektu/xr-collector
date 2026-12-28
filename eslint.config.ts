import path from 'node:path';
import { fileURLToPath } from 'node:url';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { commentPolicy } from './tooling/eslint/comment-policy.js';
import { noDefiniteAssignment } from './tooling/eslint/no-definite-assignment.js';
import { noDoubleAssertion } from './tooling/eslint/no-double-assertion.js';
import { noEffectHooks } from './tooling/eslint/no-effect-hooks.js';
import { noErrnoAssertion } from './tooling/eslint/no-errno-assertion.js';
import { noRawObjectGuard } from './tooling/eslint/no-raw-object-guard.js';
import { noElapsedTimeAssertions, noStringTimers, noTestTicks } from './tooling/eslint/no-test-time-bets.js';
import { noTimers } from './tooling/eslint/no-timers.js';
import { noUnverifiedUnionList } from './tooling/eslint/no-unverified-union-list.js';

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));
const NODE_TYPE_AWARE_FILES = [
  'src/shared/**/*.ts',
  'src/domain/**/*.ts',
  'src/app/**/*.ts',
  'src/transport/server/**/*.ts',
  'src/desktop/**/*.{ts,cts}',
];
const WEB_TYPE_AWARE_FILES = [
  'src/transport/web/**/*.{ts,tsx}',
  'src/transport/extension/**/*.ts',
];
const TYPE_AWARE_RULES = {
  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/no-unsafe-type-assertion': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  'xr-collector/no-unverified-union-list': 'error',
} as const;
const ANY_MESSAGE =
  '`any` turns type checking off. Use `unknown` and narrow it with a type guard, or write the actual type. See docs/code-guidelines.md, section 型別.';
const ANY_SELECTOR = { selector: 'TSAnyKeyword', message: ANY_MESSAGE };

const TIMER_FILES = ['src/**', 'tests/**', 'scripts/**', '.claude/skills/verify/**'];
const TIMER_EXCEPTIONS = ['src/shared/lib/time.ts', 'src/transport/web/infra/**', 'src/transport/extension/deadline.ts', 'tests/support/held-captures.ts', 'scripts/lib/wait.mjs', '.claude/skills/verify/scripts/lib/wait.mjs', '.claude/skills/verify/scripts/lib/simulated-latency.mjs'];
const TEST_TIME_FILES = ['tests/**', '.claude/skills/verify/tests/**'];
const UI_INFRA_FILES = ['src/transport/web/infra/**'];
const LOG_MODULE_FILES = ['src/domain/log/**'];
const RAW_OBJECT_GUARD_EXCEPTIONS = [
  'src/shared/lib/records.ts',
  'src/shared/lib/errors.ts',
  'src/shared/lib/canonical-json.ts',
  'src/shared/lib/time.ts',
  'src/transport/extension/**',
];
const RENAME_FILES = ['src/**', 'scripts/**', '.claude/skills/verify/**'];
const RENAME_EXCEPTIONS = [
  '.claude/skills/verify/tests/**',
  'src/shared/lib/json-file.ts',
  'scripts/lib/file-ops.mjs',
  'scripts/package/mac-signing.mjs',
];
const RENAME_MESSAGE =
  'Do not call fs rename/renameSync directly; Windows transient locks need retry handling. Use replaceFile/writeTextFile/writeJsonFile (src/shared/lib/json-file.ts) in src/, renameRetry/writeJsonAtomic (scripts/lib/file-ops.mjs) in scripts/, or renameRetry (.claude/skills/verify/scripts/lib/platform.mjs) in verify skill. See docs/code-guidelines.md, section 型別.';
const RENAME_IMPORT_PATHS = [
  { name: 'node:fs', importNames: ['rename', 'renameSync'], message: RENAME_MESSAGE },
  { name: 'fs', importNames: ['rename', 'renameSync'], message: RENAME_MESSAGE },
  { name: 'node:fs/promises', importNames: ['rename'], message: RENAME_MESSAGE },
  { name: 'fs/promises', importNames: ['rename'], message: RENAME_MESSAGE },
];
const RENAME_CALL_SELECTORS = [
  { selector: 'CallExpression[callee.type="Identifier"][callee.name=/^(?:rename|renameSync)$/]', message: RENAME_MESSAGE },
  { selector: 'CallExpression[callee.type="MemberExpression"][callee.property.name=/^(?:rename|renameSync)$/]', message: RENAME_MESSAGE },
];
const JOBS_BOUNDARY_PATTERNS = [
  {
    regex: 'shared/subscriptions/',
    message:
      'src/domain/jobs/ must not import from src/shared/subscriptions/. Move job-owned shared types to src/shared/jobs/ instead (docs/architecture.md#執行與業務邊界). See docs/code-guidelines.md, section 模組與依賴.',
  },
  {
    regex: 'shared/documents/document-collector(?:\\.js)?$',
    importNames: ['DocumentCollector'],
    message:
      'src/domain/jobs/ must not depend on DocumentCollector; keep item collection behind JobExecutor (docs/architecture.md#執行與業務邊界). See docs/code-guidelines.md, section 模組與依賴.',
  },
  {
    regex: 'shared/sources/source-contract(?:\\.js)?$',
    importNames: ['SourcePlugin', 'UrlCollectingPlugin', 'SubscriptionPlugin'],
    message:
      'src/domain/jobs/ must not depend on source plugins; keep source-specific work behind JobExecutor (docs/architecture.md#執行與業務邊界). See docs/code-guidelines.md, section 模組與依賴.',
  },
];
const VAULT_SUBSCRIPTIONS_PATTERN = {
  regex: 'shared/subscriptions/',
  message:
    'src/domain/vault/ must not import from src/shared/subscriptions/ (only src/domain/vault/exchange/ may import subscription-exchange.ts). Keep cross-source subscription aggregation in src/domain/sources/ (docs/architecture.md#執行與業務邊界). See docs/code-guidelines.md, section 模組與依賴.',
};
const VAULT_EXCHANGE_SUBSCRIPTIONS_PATTERN = {
  regex: 'shared/subscriptions/(?!subscription-exchange(?:\\.js)?$)',
  message:
    'Only subscription-exchange.ts may be imported from src/shared/subscriptions/ inside src/domain/vault/exchange/ (docs/architecture.md#執行與業務邊界). See docs/code-guidelines.md, section 模組與依賴.',
};
const VAULT_FILES_ENTRY_MESSAGE =
  'Vault file stores must write only through VaultFiles (src/domain/vault/vault-files.ts), not directly via fs or json-file writers. See docs/code-guidelines.md, section 模組與依賴.';
const VAULT_FILES_ENTRY_PATTERNS = [
  {
    regex: '^(?:node:)?fs(?:/promises)?$',
    allowImportNames: ['access', 'accessSync', 'existsSync', 'lstat', 'lstatSync', 'readdir', 'readdirSync', 'readFile', 'readFileSync', 'realpath', 'realpathSync', 'stat', 'statSync'],
    message: VAULT_FILES_ENTRY_MESSAGE,
  },
  {
    regex: '(?:^|/)json-file(?:\\.js)?$',
    allowImportNames: ['readJsonFile'],
    message: VAULT_FILES_ENTRY_MESSAGE,
  },
];
const TEST_WAIT_MESSAGE =
  'Wait for test state through `eventually` in tests/support/wait.ts (shared 10s bound) instead of vi.waitFor, vi.waitUntil or expect.poll. See docs/code-guidelines.md, section 時間與非同步.';
const TEST_TIMEOUT_MESSAGE =
  'Do not give individual tests or suites a custom timeout; use the shared 30s Vitest timeout. See docs/code-guidelines.md, section 時間與非同步.';
const TEST_WAIT_PROPERTIES = [
  { object: 'vi', property: 'waitFor', message: TEST_WAIT_MESSAGE },
  { object: 'vi', property: 'waitUntil', message: TEST_WAIT_MESSAGE },
  { object: 'expect', property: 'poll', message: TEST_WAIT_MESSAGE },
];
const TEST_CALL =
  ':matches(CallExpression[callee.name=/^(?:it|test|describe)$/], CallExpression[callee.object.name=/^(?:it|test|describe)$/], CallExpression[callee.callee.object.name=/^(?:it|test|describe)$/])';
const TEST_TIMEOUT_SELECTORS = [
  { selector: `${TEST_CALL} > ObjectExpression.arguments > Property[key.name="timeout"]`, message: TEST_TIMEOUT_MESSAGE },
  { selector: `${TEST_CALL}[arguments.length=3] > :matches(Literal[raw=/^\\d/], BinaryExpression).arguments:last-child`, message: TEST_TIMEOUT_MESSAGE },
];
const CONSOLE_MESSAGE =
  'Write through the log, not the console: take a `LogWriter` (src/shared/log/log-types.ts) from the caller and call `write`. The log module (src/domain/log) prints every record to the console and keeps it in <profile>/logs; the web UI writes through `logPageProblem` (src/transport/web/api/page-log.ts). See docs/code-guidelines.md, section Log.';
const CONSOLE_PROPERTIES = ['globalThis', 'window', 'global', 'self'].map((object) => ({ object, property: 'console', message: CONSOLE_MESSAGE }));

export default [
  {
    ignores: ['dist/**', 'release/**', 'node_modules/**', '.local/**', '.data/**', '.claude/worktrees/**', 'tests/tooling/fixtures/**'],
  },
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: {
      'xr-collector': {
        rules: {
          'comment-policy': commentPolicy,
          'no-definite-assignment': noDefiniteAssignment,
          'no-double-assertion': noDoubleAssertion,
          'no-effect-hooks': noEffectHooks,
          'no-errno-assertion': noErrnoAssertion,
          'no-raw-object-guard': noRawObjectGuard,
          'no-timers': noTimers,
          'no-string-timers': noStringTimers,
          'no-test-ticks': noTestTicks,
          'no-elapsed-time-assertions': noElapsedTimeAssertions,
          'no-unverified-union-list': noUnverifiedUnionList,
        },
      },
    },
    rules: {
      'xr-collector/no-effect-hooks': 'error',
      'no-restricted-syntax': ['error', ANY_SELECTOR],
    },
  },
  {
    files: TIMER_FILES,
    ignores: TIMER_EXCEPTIONS,
    rules: { 'xr-collector/no-timers': 'error' },
  },
  {
    files: RENAME_FILES,
    ignores: RENAME_EXCEPTIONS,
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS }],
      'no-restricted-syntax': ['error', ANY_SELECTOR, ...RENAME_CALL_SELECTORS],
    },
  },
  {
    files: ['src/domain/jobs/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS, patterns: JOBS_BOUNDARY_PATTERNS }],
    },
  },
  {
    files: ['src/domain/vault/**'],
    ignores: ['src/domain/vault/exchange/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS, patterns: [VAULT_SUBSCRIPTIONS_PATTERN] }],
    },
  },
  {
    files: ['src/domain/vault/exchange/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS, patterns: [VAULT_EXCHANGE_SUBSCRIPTIONS_PATTERN] }],
    },
  },
  {
    files: ['src/domain/vault/documents/**'],
    ignores: ['src/domain/vault/documents/catalog-file.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS, patterns: [VAULT_SUBSCRIPTIONS_PATTERN, ...VAULT_FILES_ENTRY_PATTERNS] }],
    },
  },
  {
    files: ['src/domain/subscriptions/storage/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: RENAME_IMPORT_PATHS, patterns: VAULT_FILES_ENTRY_PATTERNS }],
    },
  },
  {
    files: TEST_TIME_FILES,
    rules: {
      'xr-collector/no-string-timers': 'error',
      'xr-collector/no-elapsed-time-assertions': 'error',
    },
  },
  {
    files: TEST_TIME_FILES,
    ignores: ['tests/support/wait.ts'],
    rules: {
      'xr-collector/no-test-ticks': 'error',
      'no-restricted-properties': ['error', ...TEST_WAIT_PROPERTIES],
      'no-restricted-syntax': ['error', ANY_SELECTOR, ...TEST_TIMEOUT_SELECTORS],
    },
  },
  {
    files: ['src/**', 'tests/**'],
    rules: { 'xr-collector/comment-policy': 'error' },
  },
  {
    files: ['src/**'],
    rules: {
      'xr-collector/no-double-assertion': 'error',
      'xr-collector/no-definite-assignment': 'error',
      'xr-collector/no-errno-assertion': 'error',
    },
  },
  {
    files: ['src/**'],
    ignores: RAW_OBJECT_GUARD_EXCEPTIONS,
    rules: {
      'xr-collector/no-raw-object-guard': 'error',
    },
  },
  {
    files: ['src/**'],
    ignores: LOG_MODULE_FILES,
    rules: {
      'no-restricted-globals': ['error', { name: 'console', message: CONSOLE_MESSAGE }],
      'no-restricted-properties': ['error', ...CONSOLE_PROPERTIES],
    },
  },
  {
    files: NODE_TYPE_AWARE_FILES,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.node.json',
        tsconfigRootDir: REPO_ROOT,
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: TYPE_AWARE_RULES,
  },
  {
    files: WEB_TYPE_AWARE_FILES,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.web.json',
        tsconfigRootDir: REPO_ROOT,
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: TYPE_AWARE_RULES,
  },
  {
    files: UI_INFRA_FILES,
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'xr-collector/no-effect-hooks': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
];
