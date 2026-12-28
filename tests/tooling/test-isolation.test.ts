// Guards the developer, not the user: a test that mocks or resets modules in the shared
// isolate:false worker leaks its mock into later test files, and stubbing globalThis.Event before
// Node loads bundled undici permanently binds MessageEvent to the stubbed Event.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import vitestConfig, { ISOLATED_TESTS } from '../../vitest.config.js';
import { filesUnder, withoutComments } from '../support/source-files.js';

const MODULE_MOCK = /\bvi\.(?:mock|doMock|resetModules)\s*\(/u;
const SETUP_FILE = './tests/support/vitest-setup.ts';

const testFiles = filesUnder('tests')
  .filter((file) => file.endsWith('.test.ts') && !file.startsWith('tests/tooling/fixtures/'))
  .sort();

const PROBE_MESSAGE_EVENT_AFTER_EVENT_STUB = `
const origEvent = globalThis.Event;
globalThis.Event = class FakeEvent {};
const MaterializedMessageEvent = globalThis.MessageEvent;
globalThis.Event = origEvent;
try {
  new EventTarget().dispatchEvent(new MaterializedMessageEvent('change', { data: 'ok' }));
  process.stdout.write('OK');
} catch (error) {
  process.stdout.write(String(error && error.code ? error.code : error));
}
`;

function projectSetupFiles(project: unknown): string[] {
  if (!project || typeof project !== 'object') return [];
  const test = (project as { test?: { setupFiles?: string | string[] } }).test;
  const setupFiles = test?.setupFiles;
  if (typeof setupFiles === 'string') return [setupFiles];
  return Array.isArray(setupFiles) ? setupFiles : [];
}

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

  it('wires vitest-setup.ts into every Vitest project so MessageEvent stays bound to native Event', () => {
    const projects = vitestConfig.test?.projects ?? [];
    expect(projects.length).toBeGreaterThan(0);
    for (const project of projects) {
      expect(
        projectSetupFiles(project),
        `Add ${SETUP_FILE} to setupFiles in every project of vitest.config.ts so bundled undici loads before any test stubs globalThis.Event.`,
      ).toContain(SETUP_FILE);
    }

    const withoutSetup = execFileSync(process.execPath, ['-e', PROBE_MESSAGE_EVENT_AFTER_EVENT_STUB], {
      encoding: 'utf8',
    });
    expect(withoutSetup).toBe('ERR_INVALID_ARG_TYPE');

    const tsxLoader = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href;
    const setupModule = pathToFileURL(path.resolve(SETUP_FILE)).href;
    const withSetup = execFileSync(
      process.execPath,
      ['--import', tsxLoader, '--import', setupModule, '-e', PROBE_MESSAGE_EVENT_AFTER_EVENT_STUB],
      { encoding: 'utf8' },
    );
    expect(withSetup).toBe('OK');
  });
});
