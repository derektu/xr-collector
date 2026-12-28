import { defineConfig } from 'vitest/config';

export const ISOLATED_TESTS = [
  'tests/app/runtime/agent-connection.test.ts',
  'tests/app/runtime/extension-connection.test.ts',
  'tests/desktop/electron/notifications/system-notifications.test.ts',
  'tests/desktop/electron/tray/tray.test.ts',
  'tests/desktop/electron/updates/app-updater.test.ts',
  'tests/domain/content/article.test.ts',
  'tests/domain/jobs/job-store.retry.test.ts',
  'tests/domain/log/log-files.retry.test.ts',
  'tests/domain/search/sqlite-search-backend.test.ts',
  'tests/domain/updates/build-info.test.ts',
  'tests/domain/vault/exchange/vault-import.test.ts',
  'tests/domain/vault/vault-files.retry.test.ts',
  'tests/scripts/lib/file-ops.test.ts',
  'tests/scripts/lib/owned-directory-lock.race.test.ts',
  'tests/shared/lib/json-file.retry.test.ts',
] as const;

const VITEST_SETUP_FILES = ['./tests/support/vitest-setup.ts'] as const;

export default defineConfig({
  test: {
    // A test fails on a missing state through its own wait (tests/support/wait.ts) before this bound.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    unstubEnvs: true,
    unstubGlobals: true,
    restoreMocks: true,
    projects: [
      {
        test: {
          name: 'shared',
          include: ['tests/**/*.test.ts'],
          exclude: [...ISOLATED_TESTS],
          setupFiles: [...VITEST_SETUP_FILES],
          isolate: false,
        },
      },
      {
        test: {
          name: 'isolated',
          include: [...ISOLATED_TESTS],
          setupFiles: [...VITEST_SETUP_FILES],
          isolate: true,
        },
      },
    ],
  },
});
