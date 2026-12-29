// Guards the developer, not the user: broken, a missing build prerequisite goes unnamed, or
// packaging starts without it.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { assertBuildEnvironment, checkBuildEnvironment } from '../../../scripts/package/build-doctor.mjs';

type Responses = Record<string, string | Error>;

const MAC_HOST = { platform: 'darwin', arch: 'arm64' };
const WINDOWS_HOST = { platform: 'win32', arch: 'x64' };
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function checkout({ nvmrc = '22.22.3', installed = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-build-doctor-test-'));
  roots.push(root);
  await writeFile(path.join(root, '.nvmrc'), `${nvmrc}\n`);
  if (installed) {
    for (const file of ['node_modules/electron/package.json', 'node_modules/electron-builder/cli.js']) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), '');
    }
  }
  return root;
}

function machine(responses: Responses) {
  return async (command: string, args: string[]) => {
    const key = [path.win32.basename(command), ...args].join(' ');
    const response = responses[key];
    if (response === undefined || response instanceof Error) throw response ?? new Error(`unexpected command ${key}`);
    return { stdout: response, stderr: '' };
  };
}

const MAC_TOOLS: Responses = {
  'git --version': 'git version 2.50.1\n',
  'xcrun --find notarytool': '/usr/bin/notarytool\n',
};
const WINDOWS_TOOLS: Responses = {
  'git --version': 'git version 2.45.0.windows.1\n',
};

async function check(target: string, options: { host?: object; tools?: Responses; nodeVersion?: string; root?: string; report?: boolean; overrides?: object } = {}) {
  const root = options.root ?? await checkout();
  return checkBuildEnvironment({ target, report: options.report ?? false }, {
    projectRoot: root,
    run: machine(options.tools ?? (target === 'win32-x64' ? WINDOWS_TOOLS : MAC_TOOLS)),
    host: options.host ?? (target === 'win32-x64' ? WINDOWS_HOST : MAC_HOST),
    nodeVersion: options.nodeVersion ?? '22.22.3',
    environment: { npm_execpath: '/usr/lib/node_modules/npm/bin/npm-cli.js', npm_config_user_agent: 'npm/10.9.4 node/v22.22.3' },
    access: async (file: string) => { if (file.endsWith('.env')) throw Object.assign(new Error('absent'), { code: 'ENOENT' }); },
    ...options.overrides,
  });
}

interface CheckResult { label: string; status: string; detail?: string; fix?: string }

const byLabel = (results: CheckResult[], prefix: string) => results.find((result) => result.label.startsWith(prefix));
const statuses = (results: CheckResult[]) => Object.fromEntries(results.map((result) => [result.label, result.status]));

it('passes a ready Mac or Windows machine with Git, without requiring notarization tools for ad-hoc builds', async () => {
  const ready = { Host: 'ok', Node: 'ok', npm: 'ok', Git: 'ok', 'npm dependencies': 'ok' };
  expect(statuses(await check('darwin-arm64', { tools: { 'git --version': 'git version 2.50.1\n' } }))).toEqual(ready);
  expect(statuses(await check('win32-x64'))).toEqual(ready);
});

it('rejects a wrong Node major, wrong architecture, or missing npm dependencies', async () => {
  expect(byLabel(await check('darwin-arm64', { nodeVersion: '24.1.0' }), 'Node')).toMatchObject({ status: 'missing' });
  expect(byLabel(await check('darwin-arm64', { host: { platform: 'darwin', arch: 'x64' } }), 'Host')).toMatchObject({ status: 'missing' });
  expect(byLabel(await check('win32-x64', { host: { platform: 'win32', arch: 'arm64' } }), 'Host')).toMatchObject({ status: 'missing' });
  expect(byLabel(await check('win32-x64', { root: await checkout({ installed: false }) }), 'npm dependencies')).toMatchObject({ status: 'missing' });
});

it('stops packaging before any work and lists only the missing items', async () => {
  const dependencies = {
    projectRoot: await checkout(),
    run: machine({ 'git --version': 'git version 2.50.1\n' }),
    host: MAC_HOST,
    nodeVersion: '24.1.0',
    environment: { npm_execpath: '/npm-cli.js' },
  };
  const message = await assertBuildEnvironment({ target: 'darwin-arm64' }, dependencies).then(() => '', (error: Error) => error.message);
  expect(message).toMatch(/cannot build darwin-arm64 packages yet/u);
  expect(message).toContain('.nvmrc pins 22.22.3');
  expect(message).not.toContain('Git');
});

it('reports Mac signing .env state in report mode', async () => {
  const absent = await check('darwin-arm64', { report: true });
  expect(byLabel(absent, 'Mac Developer ID')).toMatchObject({ status: 'note', detail: expect.stringContaining('ad-hoc') });

  const invalid = await check('darwin-arm64', {
    report: true,
    overrides: {
      access: async () => undefined,
      loadMacSigningConfiguration: async () => { throw new Error('Signing environment is missing APPLE_TEAM_ID.'); },
    },
  });
  expect(byLabel(invalid, 'Mac Developer ID')).toMatchObject({ status: 'missing', detail: 'Signing environment is missing APPLE_TEAM_ID.' });

  const configured = await check('darwin-arm64', {
    report: true,
    overrides: {
      access: async () => undefined,
      loadMacSigningConfiguration: async () => ({ teamId: 'ABCDE12345' }),
    },
  });
  expect(byLabel(configured, 'Mac Developer ID')).toMatchObject({ status: 'ok', detail: 'configured for team ABCDE12345' });
});
