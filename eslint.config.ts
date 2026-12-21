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
      'no-restricted-syntax': ['error', { selector: 'TSAnyKeyword', message: ANY_MESSAGE }],
    },
  },
  {
    files: TIMER_FILES,
    ignores: TIMER_EXCEPTIONS,
    rules: { 'xr-collector/no-timers': 'error' },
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
