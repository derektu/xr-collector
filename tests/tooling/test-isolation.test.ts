// Guards the developer, not the user: a test that mocks or resets modules in the shared
// isolate:false worker leaks its mock into later test files.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ISOLATED_TESTS } from '../../vitest.config.js';
import { filesUnder, withoutComments } from '../support/source-files.js';

const MODULE_MOCK = /\bvi\.(?:mock|doMock|resetModules)\s*\(/u;

const testFiles = filesUnder('tests')
  .filter((file) => file.endsWith('.test.ts') && !file.startsWith('tests/tooling/fixtures/'))
  .sort();

describe('test worker isolation', () => {
  it('lists every test that mocks or resets modules in ISOLATED_TESTS', () => {
    const isolated = new Set<string>(ISOLATED_TESTS);
    const mocking = testFiles.filter((file) => MODULE_MOCK.test(withoutComments(readFileSync(file, 'utf8'))));
    expect(mocking.length).toBeGreaterThan(0);
    const missing = mocking.filter((file) => !isolated.has(file));
    expect(
      missing,
      'Add these test files to ISOLATED_TESTS in vitest.config.ts so their module mocks stay isolated. See tests/README.md, section 執行與隔離.',
    ).toEqual([]);
  });

  it('keeps ISOLATED_TESTS free of missing or duplicate entries', () => {
    expect(ISOLATED_TESTS.filter((file) => !existsSync(file))).toEqual([]);
    expect(new Set(ISOLATED_TESTS).size).toBe(ISOLATED_TESTS.length);
  });
});
