// Broken, users get an installer that fails Gatekeeper or carries the wrong build, or the App
// cannot read its update feed.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createPackage } from '@electron/asar';
import { getConfig } from 'app-builder-lib/out/util/config/config.js';
import { assertPackagedProductMetadata, capture as captureCommandOutput, packageApplication, packageChildEnvironment, parsePackageArguments, readPackagingGitIdentity, signedBuilderIdentityOverride, stageBuildInfoSidecar, validationBuildEnvironment, validationBuilderArguments, verifyMacBundleSignature, verifyPackagedApplication, verifySignedMacDmgContents, verifySignedMacZip, withPackageCheckoutLock, writeArtifactHandoff } from '../../../scripts/package/package-app.mjs';

const exec = promisify(execFile);

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function temporaryRoot(prefix: string) { const root = await mkdtemp(path.join(tmpdir(), prefix)); roots.push(root); return root; }
const isBuilderCli = (argument: string) => argument.endsWith(path.join('electron-builder', 'cli.js'));

type LockContext = { signal: AbortSignal; keychain?: string; identity?: object };
type LockedWork = (context: LockContext) => Promise<unknown>;
type StapleOptions = { stapleValidated: boolean };

function signedPackageDependencies(outputDir: string, overrides: Record<string, unknown>) {
  return {
    outputDir,
    withPackageCheckoutLock: async (_lock: string, work: LockedWork) => work({ signal: new AbortController().signal }),
    readPackagingGitIdentity: async () => ({ commit: 'a'.repeat(40) }),
    loadMacSigningConfiguration: async () => ({ teamId: 'ABCDE12345', notary: { teamId: 'ABCDE12345' } }),
    withTemporarySigningKeychain: async (_configuration: unknown, work: LockedWork, dependencies: LockContext) => work({
      keychain: '/tmp/signing.keychain-db', identity: { sha1: 'A'.repeat(40), name: 'Developer ID Application: Example (ABCDE12345)' },
      signal: dependencies.signal,
    }),
    assertBuildEnvironment: async () => [],
    probePhysicalHost: async () => ({ platform: 'darwin', processArch: 'arm64', hostArch: 'arm64', emulated: false }),
    stageBuildInfoSidecar: async () => undefined,
    clearPreviousArtifactSet: async () => undefined,
    log: () => undefined,
    ...overrides,
  };
}

async function withNpmExecPath<T>(work: () => Promise<T>): Promise<T> {
  const previousNpmExecPath = process.env.npm_execpath;
  process.env.npm_execpath = process.execPath;
  try { return await work(); } finally {
    if (previousNpmExecPath === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = previousNpmExecPath;
  }
}

it('passes electron-builder the verified certificate hash instead of a prefixed Developer ID name', () => {
  const sha1 = 'A'.repeat(40);
  expect(signedBuilderIdentityOverride({ sha1, name: 'Developer ID Application: Example Company (ABCDE12345)' }))
    .toBe(`--config.mac.identity=${sha1}`);
  expect(() => signedBuilderIdentityOverride({ sha1: 'Developer ID Application: Example', name: 'ignored' })).toThrow(/certificate SHA-1/u);
});

it('accepts only the two delivery targets', () => {
  expect(parsePackageArguments(['--target', 'darwin-arm64'])).toEqual({ target: 'darwin-arm64' });
  expect(() => parsePackageArguments(['--target', 'darwin-x64'])).toThrow(/Unsupported packaging target/u);
  expect(() => parsePackageArguments(['--target', 'win32-x64', '--verbose'])).toThrow(/Unknown packaging argument --verbose/u);
});

it('requires an explicit complete Developer ID mode only for Mac packaging', () => {
  expect(parsePackageArguments(['--target', 'darwin-arm64', '--mac-signing-mode', 'developer-id-notarized',
    '--mac-signing-env', '/protected/.env', '--mac-signing-root', '/protected'])).toMatchObject({
    macSigningMode: 'developer-id-notarized', macSigningEnv: '/protected/.env', macSigningRoot: '/protected',
  });
  expect(() => parsePackageArguments(['--target', 'darwin-arm64', '--mac-signing-mode', 'developer-id-notarized']))
    .toThrow(/requires Mac target plus/u);
  expect(() => parsePackageArguments(['--target', 'win32-x64', '--mac-signing-mode', 'developer-id-notarized',
    '--mac-signing-env', '/protected/.env', '--mac-signing-root', '/protected'])).toThrow(/requires Mac target plus/u);
});

it('notarizes the App once, gates the stapled App, builds the DMG and ZIP from it, notarizes the DMG once and checks each artifact once', async () => {
  const outputDir = await temporaryRoot('xr-signed-flow-');
  const stapledApp = { bytes: 16, sha256: 'b'.repeat(64) };
  const appReceipt = { kind: 'app', submissionId: '12345678-1234-1234-1234-123456789abc', status: 'Accepted', issues: 0, stapled: stapledApp, stapleValidated: true };
  const dmgReceipt = { kind: 'dmg', submissionId: '87654321-4321-4321-4321-cba987654321', status: 'Accepted', issues: 0, stapled: { bytes: 3, sha256: 'c'.repeat(64) }, stapleValidated: true };
  const events: string[] = [];
  const logged: string[] = [];
  const evidenceDirs: string[] = [];
  const finished = new Error('stop after the final ZIP check');
  await withNpmExecPath(() => expect(packageApplication({
    target: 'darwin-arm64', macSigningMode: 'developer-id-notarized',
    macSigningEnv: '/protected/.env', macSigningRoot: '/protected',
  }, signedPackageDependencies(outputDir, {
    run: async (_command: string, args: string[]) => {
      if (!args.some(isBuilderCli)) return;
      const targets = args.includes('--prepackaged') ? args.slice(args.indexOf('--mac') + 1, args.indexOf('--prepackaged')) : [];
      events.push(`build ${args.includes('--dir') ? 'App' : targets.join('+')}`);
      if (targets.includes('dmg')) await writeFile(path.join(outputDir, 'XR-Collector-0.1.0-mac-arm64.dmg'), 'dmg');
      if (targets.includes('zip')) await writeFile(path.join(outputDir, 'XR-Collector-0.1.0-mac-arm64.zip'), 'zip');
    },
    verifyDeveloperIdApplication: async (app: string) => { events.push(`verify App Developer ID ${path.relative(outputDir, app)}`); },
    notarizeAndStaple: async ({ kind, artifactPath, evidenceDirectory }: { kind: string; artifactPath: string; evidenceDirectory: string }) => {
      events.push(`notarize ${kind} ${path.relative(outputDir, artifactPath)}`);
      evidenceDirs.push(evidenceDirectory);
      return kind === 'app' ? appReceipt : dmgReceipt;
    },
    validateNotarizedApplication: async (_app: string, options: StapleOptions) => { events.push(`Gatekeeper App${options.stapleValidated ? ' (staple already validated)' : ''}`); },
    verifyDeveloperIdDiskImage: async (_dmg: string, _team: string, options: StapleOptions) => {
      events.push(`verify DMG Developer ID and Gatekeeper${options.stapleValidated ? ' (staple already validated)' : ''}`);
      return { signature: {}, gatekeeper: { source: 'Notarized Developer ID', output: 'XR.dmg: accepted\nsource=Notarized Developer ID' } };
    },
    verifySignedMacDmgContents: async (_dmg: string, _product: string, _team: string, options: unknown) => {
      expect(options).toMatchObject({ expectedAppIdentity: stapledApp, verifyDeveloperId: false });
      events.push('verify DMG contents');
      return { appIdentity: stapledApp };
    },
    verifySignedMacZip: async (zip: string, _product: string, _team: string, options: unknown) => {
      expect(options).toMatchObject({ expectedAppIdentity: stapledApp, verifyDeveloperId: false });
      expect((await stat(zip)).isFile()).toBe(true);
      events.push('verify ZIP contents');
      throw finished;
    },
    log: (line: string) => { logged.push(line); },
  }))).rejects.toBe(finished));
  const app = path.join('mac-arm64', 'XR Collector.app');
  expect(events).toEqual([
    'build App',
    `verify App Developer ID ${app}`,
    `notarize app ${app}`,
    `verify App Developer ID ${app}`,
    'Gatekeeper App (staple already validated)',
    'build dmg+zip',
    'notarize dmg XR-Collector-0.1.0-mac-arm64.dmg',
    'verify DMG Developer ID and Gatekeeper (staple already validated)',
    'verify DMG contents',
    'verify ZIP contents',
  ]);
  expect(evidenceDirs.every((dir) => dir.endsWith(path.join('.local', 'notary', '0.1.0')))).toBe(true);
  expect(logged).toContain('DMG Gatekeeper assessment (spctl --type open): source=Notarized Developer ID');
});

it('builds no installer when the stapled App fails its Gatekeeper gate', async () => {
  const outputDir = await temporaryRoot('xr-signed-flow-');
  const built: string[] = [];
  await withNpmExecPath(() => expect(packageApplication({
    target: 'darwin-arm64', macSigningMode: 'developer-id-notarized',
    macSigningEnv: '/protected/.env', macSigningRoot: '/protected',
  }, signedPackageDependencies(outputDir, {
    run: async (_command: string, args: string[]) => {
      if (args.some(isBuilderCli)) built.push(args.includes('--dir') ? 'App' : 'installers');
    },
    verifyDeveloperIdApplication: async () => undefined,
    notarizeAndStaple: async () => ({ stapled: { bytes: 16, sha256: 'b'.repeat(64) }, stapleValidated: true }),
    validateNotarizedApplication: async () => { throw new Error('syspolicy_check distribution failed'); },
  }))).rejects.toThrow(/syspolicy_check distribution failed/u));
  expect(built).toEqual(['App']);
});

it('requires an explicit isolated identity for validation version overrides', () => {
  const args = ['--target', 'darwin-arm64', '--validation-version', '0.1.1',
    '--validation-app-id', 'com.xrcollector.verify36', '--validation-product-name', 'XR Update Verify 36'];
  vi.stubEnv('XR_COLLECTOR_VALIDATION_BUILD', undefined);
  expect(() => parsePackageArguments(args)).toThrow(/XR_COLLECTOR_VALIDATION_BUILD/u);
  vi.stubEnv('XR_COLLECTOR_VALIDATION_BUILD', '1');
  expect(parsePackageArguments(args)).toMatchObject({ validationVersion: '0.1.1', validationAppId: 'com.xrcollector.verify36', validationUpdateRepository: 'derektu/xr-collector' });
  expect(parsePackageArguments([...args, '--validation-update-repository', 'derektu/xr-collector-test'])).toMatchObject({ validationUpdateRepository: 'derektu/xr-collector-test' });
  expect(() => parsePackageArguments([...args, '--validation-update-repository', 'https://github.com/derektu/xr-collector-test'])).toThrow(/repository/u);
  expect(() => parsePackageArguments(['--target', 'darwin-arm64', '--validation-update-repository', 'derektu/xr-collector-test'])).toThrow(/all validation options/u);
});

it('gives a validation package its own version (browser extension included), appId, product name and update repository', () => {
  vi.stubEnv('XR_COLLECTOR_VALIDATION_BUILD', '1');
  const options = parsePackageArguments(['--target', 'darwin-arm64',
    '--validation-version', '0.1.1', '--validation-app-id', 'com.xrcollector.verify.public',
    '--validation-product-name', 'XR Update Verify Public', '--validation-update-repository', 'derektu/xr-collector-test']);
  expect(validationBuilderArguments(options)).toEqual([
    '--config.extraMetadata.version=0.1.1',
    '--config.extraMetadata.productName=XR Update Verify Public',
    '--config.extraMetadata.xrCollectorAppId=com.xrcollector.verify.public',
    '--config.appId=com.xrcollector.verify.public',
    '--config.productName=XR Update Verify Public',
    '--config.publish.owner=derektu',
    '--config.publish.repo=xr-collector-test',
  ]);
  expect(validationBuilderArguments({})).toEqual([]);
  expect(validationBuildEnvironment(options)).toEqual({ XR_COLLECTOR_EXTENSION_VERSION: '0.1.1' });
  expect(validationBuildEnvironment({})).toEqual({});
});

it.each([
  ['a production package without an identity override', { name: 'xr-collector' }, 'XR Collector', undefined, true],
  ['a production package carrying a validation appId', { name: 'xr-collector', xrCollectorAppId: 'com.xrcollector.verify36' }, 'XR Collector', undefined, false],
  ['a validation package with its product name and appId', { name: 'xr-collector', productName: 'XR Update Verify 36', xrCollectorAppId: 'com.xrcollector.verify36' }, 'XR Update Verify 36', 'com.xrcollector.verify36', true],
  ['a validation package without its appId', { name: 'xr-collector', productName: 'XR Update Verify 36' }, 'XR Update Verify 36', 'com.xrcollector.verify36', false],
] as const)('accepts the packaged metadata of %s: %s', (_case, metadata, productName, appId, accepted) => {
  const check = () => assertPackagedProductMetadata(metadata, productName, appId);
  if (accepted) expect(check).not.toThrow();
  else expect(check).toThrow();
});

it('points the production updater at the GitHub releases of derektu/xr-collector', async () => {
  const config = await getConfig(process.cwd(), path.resolve('electron-builder.yml'), null);
  expect(config.publish).toEqual({ provider: 'github', owner: 'derektu', repo: 'xr-collector' });
});

it('removes Git routing and signing credentials from every packaging child environment', () => {
  expect(packageChildEnvironment({
    PATH: '/tools', GIT_DIR: '/other/.git', git_work_tree: '/other', CSC_LINK: 'secret', CSC_KEY_PASSWORD: 'secret',
    WIN_CSC_LINK: 'secret', APPLE_ID: 'secret', APPLE_API_KEY: 'secret', NOTARYTOOL_PROFILE: 'secret',
  })).toEqual({ PATH: '/tools', CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
});

it('keeps stdout written after the direct child exits but before its pipe closes', async () => {
  const descendant = `process.stdin.on('end', () => process.stdout.write('complete output')); process.stdin.resume();`;
  // External: on Windows a child keeps running after its parent exits only when spawned with `detached: true`.
  // https://nodejs.org/docs/latest-v22.x/api/child_process.html#optionsdetached
  const directChild = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['pipe', 'inherit', 'inherit'], detached: true });
    child.unref();
    process.exit(0);
  `;
  await expect(captureCommandOutput(process.execPath, ['-e', directChild])).resolves.toBe('complete output');
});

it('verifies the complete Mac bundle with strict deep codesign diagnostics', async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  await verifyMacBundleSignature('/Applications/XR Collector.app', async (command: string, args: string[]) => {
    calls.push({ command, args });
  });
  expect(calls).toEqual([{ command: '/usr/bin/codesign', args: ['--verify', '--deep', '--strict', '/Applications/XR Collector.app'] }]);
  await expect(verifyMacBundleSignature('/Applications/Broken.app', async () => {
    throw new Error('code has no resources but signature indicates they must be present');
  })).rejects.toThrow(/invalid signature.*no resources.*signature/iu);
});

it('opens both final Mac containers and checks that their only App is the stapled App', async () => {
  const stapledApp = { bytes: 16, sha256: 'b'.repeat(64) };
  const zipRun = async (_command: string, args: string[]) => { await mkdir(path.join(args[3]!, 'XR Collector.app')); };
  const dmgRun = (calls: string[]) => async (_command: string, args: string[]) => {
    if (args[0] === 'attach') { await mkdir(path.join(args[4]!, 'XR Collector.app')); calls.push('attach'); }
    if (args[0] === 'detach') calls.push('detach');
  };
  const gates = (calls: string[], appIdentity = stapledApp, notarized = true) => ({
    describeArtifact: async () => { calls.push('hash'); return appIdentity; },
    verifyDeveloperIdApplication: async (_app: string, team: string) => { calls.push(`identity:${team}`); },
    validateNotarizedApplication: async () => {
      calls.push('stapler+syspolicy+spctl');
      if (!notarized) throw new Error('stapler validate: XR Collector.app does not have a ticket stapled to it');
    },
  });

  const zipCalls: string[] = [];
  await expect(verifySignedMacZip('/candidate/update.zip', 'XR Collector', 'ABCDE12345', { run: zipRun, ...gates(zipCalls) }))
    .resolves.toEqual({ appIdentity: stapledApp });
  expect(zipCalls).toEqual(['hash', 'identity:ABCDE12345', 'stapler+syspolicy+spctl']);

  const dmgCalls: string[] = [];
  await verifySignedMacDmgContents('/candidate/installer.dmg', 'XR Collector', 'ABCDE12345', {
    run: dmgRun(dmgCalls), ...gates(dmgCalls), expectedAppIdentity: stapledApp, verifyDeveloperId: false,
  });
  expect(dmgCalls).toEqual(['attach', 'hash', 'stapler+syspolicy+spctl', 'detach']);

  const differentApp = { bytes: 10, sha256: 'a'.repeat(64) };
  const differentCalls: string[] = [];
  await expect(verifySignedMacDmgContents('/candidate/installer.dmg', 'XR Collector', 'ABCDE12345', {
    run: dmgRun(differentCalls), ...gates(differentCalls, differentApp), expectedAppIdentity: stapledApp, verifyDeveloperId: false,
  })).rejects.toThrow(/App inside the DMG differs from the stapled App/u);
  expect(differentCalls).toEqual(['attach', 'hash', 'detach']);
  await expect(verifySignedMacZip('/candidate/update.zip', 'XR Collector', 'ABCDE12345', {
    run: zipRun, ...gates([], differentApp), expectedAppIdentity: stapledApp, verifyDeveloperId: false,
  })).rejects.toThrow(/App inside the ZIP differs from the stapled App/u);

  await expect(verifySignedMacDmgContents('/candidate/installer.dmg', 'XR Collector', 'ABCDE12345', {
    run: dmgRun([]), ...gates([], stapledApp, false), expectedAppIdentity: stapledApp, verifyDeveloperId: false,
  })).rejects.toThrow(/does not have a ticket stapled/u);
});

function listOf<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

it('resolves each package resource once and leaves bundled runtime code out of the App signature', async () => {
  const config = await getConfig(process.cwd(), path.resolve('electron-builder.yml'), null);
  expect(config.mac).toMatchObject({ identity: '-', hardenedRuntime: false });
  expect(config.mac?.signIgnore).toEqual(['/Contents/Resources/bin(?:/|$)']);
  const signIgnore = listOf(config.mac?.signIgnore).map((pattern) => new RegExp(pattern));
  const macApp = '/private/tmp/XR Collector.app';
  for (const resource of listOf(config.mac?.extraResources)) {
    if (typeof resource === 'string' || !resource.to?.startsWith('bin/')) continue;
    const to = resource.to;
    expect(signIgnore.some((pattern) => pattern.test(path.posix.join(macApp, 'Contents/Resources', to))), to).toBe(true);
  }
  for (const runtimeCode of [
    'Contents/Resources/bin/deno',
    'Contents/Resources/bin/yt-dlp/_internal/Python.framework/Python',
  ]) expect(signIgnore.some((pattern) => pattern.test(path.posix.join(macApp, runtimeCode))), runtimeCode).toBe(true);
  for (const signedCode of [
    path.posix.join(macApp, 'Contents/MacOS/XR Collector'),
    path.posix.join(macApp, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'),
    path.posix.join(macApp, 'Contents/Resources/bin-adjacent/tool'),
  ]) expect(signIgnore.some((pattern) => pattern.test(signedCode)), signedCode).toBe(false);
  const resources = listOf(config.win?.extraResources);
  const keys = resources.map((entry) => typeof entry === 'string' ? entry : `${entry.from}:${entry.to}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(resources.find((entry) => typeof entry !== 'string' && entry.from === 'resources/bin/win')).toMatchObject({ to: 'bin' });
  expect(resources).toContainEqual({ from: 'resources/search', to: 'search' });
  for (const extra of [config.mac?.extraResources ?? [], config.win?.extraResources ?? []]) {
    expect(extra).toContainEqual(expect.objectContaining({ from: '.local/package-resources/build-info.json', to: 'build-info.json' }));
    expect(extra).not.toContainEqual(expect.objectContaining({ from: 'dist/node/build-info.json' }));
  }
});

it('inherits the runtime resources but switches signed Mac packages to hardened, explicit hook ownership', async () => {
  const config = await getConfig(process.cwd(), path.resolve('electron-builder.signed.yml'), null);
  expect(config).toMatchObject({ forceCodeSigning: true, afterPack: './scripts/package/mac-signing-hook.mjs' });
  expect(config.mac).toMatchObject({
    identity: null, hardenedRuntime: true, notarize: false, strictVerify: true,
    entitlements: 'build/entitlements.mac.plist', entitlementsInherit: 'build/entitlements.mac.inherit.plist',
  });
  expect(config.dmg).toMatchObject({ sign: true, writeUpdateInfo: false });
  expect(config.mac?.extraResources).toContainEqual(expect.objectContaining({ from: 'resources/bin/mac/deno', to: 'bin/deno' }));
  expect(await readFile('build/entitlements.mac.plist', 'utf8')).toContain('com.apple.security.cs.allow-jit');
  expect(await readFile('build/entitlements.mac.plist', 'utf8')).not.toMatch(/get-task-allow|allow-unsigned-executable-memory|disable-library-validation/u);
});

it('stages byte-identical BuildInfo for extraResources without consuming the ASAR source path', async () => {
  const root = await temporaryRoot('xr-package-build-info-');
  const source = path.join(root, 'dist/node/build-info.json');
  await mkdir(path.dirname(source), { recursive: true });
  const bytes = Buffer.from('{"buildId":"same-bytes"}\n');
  await writeFile(source, bytes);
  const staged = await stageBuildInfoSidecar(root);
  expect(staged.source).toBe(source);
  expect(staged.destination).toBe(path.join(root, '.local/package-resources/build-info.json'));
  expect(await readFile(staged.destination)).toEqual(bytes);
  expect(await readFile(source)).toEqual(bytes);
});

it('rejects the actual dirty checkout even when inherited Git routing points at another clean repository', async () => {
  const own = await temporaryRoot('xr-package-own-git-');
  const other = await temporaryRoot('xr-package-other-git-');
  for (const root of [own, other]) {
    await exec('git', ['init'], { cwd: root });
    await writeFile(path.join(root, 'tracked'), 'clean');
    await exec('git', ['add', '.'], { cwd: root });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture'], { cwd: root });
  }
  await writeFile(path.join(own, 'tracked'), 'dirty');
  await expect(readPackagingGitIdentity(own, { ...process.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other }))
    .rejects.toThrow(/clean Git checkout/u);
});

it('serializes checkout packaging via PID lock, recovers dead locks, and removes its lock on terminal signals', async () => {
  const root = await temporaryRoot('xr-package-lock-');
  const lock = path.join(root, 'package.lock');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const holding = new Promise<void>((resolve) => { held = resolve; });

  const first = withPackageCheckoutLock(lock, async () => { held(); await gate; }, { pid: 5001, isPidAlive: (pid: number) => pid === 5001 });
  await holding;
  await expect(withPackageCheckoutLock(lock, async () => undefined, { pid: 5002, isPidAlive: (pid: number) => pid === 5001 }))
    .rejects.toMatchObject({ code: 'PID_LOCK_BUSY', message: expect.stringMatching(/whole-checkout packaging run/u) });
  release();
  await first;

  await writeFile(lock, '41\n');
  await expect(withPackageCheckoutLock(lock, async () => 'recovered', { pid: 5003, isPidAlive: () => false })).resolves.toBe('recovered');
  await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });

  const signalTarget = new EventEmitter();
  const terminated: string[] = [];
  let announceStarted!: () => void;
  const started = new Promise<void>((resolve) => { announceStarted = resolve; });
  const running = withPackageCheckoutLock(lock, async ({ signal }: { signal: AbortSignal }) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    announceStarted();
  }), { pid: 5004, signalTarget, terminateAfterSignal: (signal: string) => terminated.push(signal) });
  const interrupted = expect(running).rejects.toThrow(/SIGHUP/u);
  await started;
  signalTarget.emit('SIGHUP');
  await interrupted;
  await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(terminated).toEqual(['SIGHUP']);
});

it('verifies BuildInfo, the update repository and every packaged runtime before accepting an app', async () => {
  const root = await temporaryRoot('xr-packaged-app-');
  const outputDir = path.join(root, 'release');
  const resources = path.join(outputDir, 'mac-arm64', 'XR Collector.app', 'Contents', 'Resources');
  const asarSource = path.join(root, 'asar');
  const sourceSkill = path.join(root, 'source-SKILL.md');
  await writeFile(sourceSkill, 'skill');
  await mkdir(path.join(asarSource, 'dist/node'), { recursive: true });
  const commit = 'b'.repeat(40);
  const buildInfo = { schemaVersion: 1, kind: 'packaged', version: '0.1.0', builtAt: '2026-10-25T00:00:00.000Z', commit, buildId: 'id', target: 'darwin-arm64', sourceDirty: false };
  await writeFile(path.join(asarSource, 'package.json'), JSON.stringify({ name: 'xr-collector', version: '0.1.0' }));
  await writeFile(path.join(asarSource, 'dist/node/build-info.json'), JSON.stringify(buildInfo));
  await mkdir(resources, { recursive: true });
  await createPackage(asarSource, path.join(resources, 'app.asar'));
  const validationProductName = 'XR Update Verify Public';
  const validationAppId = 'com.xrcollector.verify.public';
  const validationAsar = path.join(root, 'validation.asar');
  await writeFile(path.join(asarSource, 'package.json'), JSON.stringify({ name: 'xr-collector', version: '0.1.0',
    productName: validationProductName, xrCollectorAppId: validationAppId }));
  await createPackage(asarSource, validationAsar);
  await writeFile(path.join(resources, 'build-info.json'), JSON.stringify(buildInfo));
  await mkdir(path.join(resources, 'skills/xr-collector-agent'), { recursive: true });
  await writeFile(path.join(resources, 'skills/xr-collector-agent/SKILL.md'), 'skill');
  await mkdir(path.join(resources, 'bin/yt-dlp'), { recursive: true });
  await writeFile(path.join(resources, 'bin/yt-dlp/yt-dlp'), 'yt');
  await writeFile(path.join(resources, 'bin/deno'), 'deno');
  const updateConfig = (repo: string) => writeFile(path.join(resources, 'app-update.yml'), `owner: derektu\nrepo: ${repo}\nprovider: github\nupdaterCacheDirName: xr-collector-updater\n`);
  await updateConfig('xr-collector');
  const fileEntry = async (file: string, relative: string) => ({ path: relative, bytes: (await readFile(file)).byteLength, sha256: createHash('sha256').update(await readFile(file)).digest('hex') });
  const dependencyPins = JSON.parse(await readFile(path.resolve('scripts/runtime/runtime-dependency-pins.json'), 'utf8'));
  const dependency = (pin: { version: string; url: string; sha256: string }) => ({ version: pin.version, url: pin.url, archiveSha256: pin.sha256 });
  await writeFile(path.join(resources, 'bin/runtime-dependencies.json'), JSON.stringify({
    schemaVersion: 1, target: 'darwin-arm64',
    dependencies: { ytDlp: dependency(dependencyPins.targets['darwin-arm64'].ytDlp), deno: dependency(dependencyPins.targets['darwin-arm64'].deno) },
    executables: { ytDlp: 'yt-dlp/yt-dlp', deno: 'deno' },
    files: [await fileEntry(path.join(resources, 'bin/deno'), 'deno'), await fileEntry(path.join(resources, 'bin/yt-dlp/yt-dlp'), 'yt-dlp/yt-dlp')],
  }));
  await mkdir(path.join(resources, 'search'), { recursive: true });
  await writeFile(path.join(resources, 'search/coct-main.txt'), '測試 1 n\n');
  const lexiconBytes = await readFile(path.join(resources, 'search/coct-main.txt'));
  const lexiconManifest = {
    schemaVersion: 1,
    output: { file: 'coct-main.txt', bytes: lexiconBytes.byteLength, sha256: createHash('sha256').update(lexiconBytes).digest('hex') },
  };
  await writeFile(path.join(resources, 'search/coct-main.json'), JSON.stringify(lexiconManifest));
  const sourceSearchDirectory = path.join(root, 'source-search');
  await mkdir(sourceSearchDirectory, { recursive: true });
  const searchCompanions: Record<string, string> = {
    'char-variants.txt': '衞 衛\n',
    'aliases.txt': '計畫 計劃\n',
    'domain-terms.txt': '自結合併\n',
  };
  for (const [name, content] of Object.entries(searchCompanions)) {
    await writeFile(path.join(sourceSearchDirectory, name), content);
    await writeFile(path.join(resources, 'search', name), content);
  }

  const verify = (verifyMacBundle: (app: string) => Promise<void> = async () => undefined) => verifyPackagedApplication(
    { outputDir, commit, version: '0.1.0', target: 'darwin-arm64' },
    { trustedLexiconManifest: lexiconManifest, sourceSearchDirectory, sourceSkillPath: sourceSkill, verifyMacBundle },
  );
  await expect(verify()).resolves.toMatchObject({ buildInfo: { buildId: 'id' } });
  const expectedApp = path.join(outputDir, 'mac-arm64/XR Collector.app');
  await expect(verify(async (app: string) => {
    expect(app).toBe(expectedApp);
  })).resolves.toMatchObject({ buildInfo: { buildId: 'id' } });
  await expect(verify(async () => {
    throw new Error('code has no resources but signature indicates they must be present');
  })).rejects.toThrow(/no resources.*signature/u);
  await writeFile(path.join(resources, 'skills/xr-collector-agent/SKILL.md'), 'stale skill');
  await expect(verify()).rejects.toThrow(/Agent Skill/u);
  await writeFile(path.join(resources, 'skills/xr-collector-agent/SKILL.md'), 'skill');
  await writeFile(path.join(resources, 'search/coct-main.txt'), 'wrong lexicon');
  await expect(verify()).rejects.toThrow(/search lexicon bytes/u);
  await writeFile(path.join(resources, 'search/coct-main.txt'), lexiconBytes);
  for (const [name, content] of Object.entries(searchCompanions)) {
    await writeFile(path.join(resources, 'search', name), 'tampered\n');
    await expect(verify()).rejects.toThrow(new RegExp(`Packaged search resource ${name}`, 'u'));
    await rm(path.join(resources, 'search', name));
    await expect(verify()).rejects.toThrow(/ENOENT/u);
    await writeFile(path.join(resources, 'search', name), content);
  }

  await updateConfig('xr-collector-test');
  await expect(verify()).rejects.toThrow(/app-update\.yml does not name the GitHub repository derektu\/xr-collector/u);
  const validationApp = path.join(outputDir, `mac-arm64/${validationProductName}.app`);
  await rename(path.join(outputDir, 'mac-arm64/XR Collector.app'), validationApp);
  await copyFile(validationAsar, path.join(validationApp, 'Contents/Resources/app.asar'));
  await expect(verifyPackagedApplication({ outputDir, commit, version: '0.1.0', target: 'darwin-arm64',
    productName: validationProductName, appId: validationAppId, updateRepository: 'derektu/xr-collector-test' },
  { trustedLexiconManifest: lexiconManifest, sourceSearchDirectory, sourceSkillPath: sourceSkill, verifyMacBundle: async () => undefined }))
    .resolves.toMatchObject({ packageMetadata: { productName: validationProductName, xrCollectorAppId: validationAppId } });
});

it('accepts a Developer ID App only when it is byte-identical to the verified stapled App', async () => {
  const outputDir = await temporaryRoot('xr-signed-readback-');
  const stapled = { bytes: 16, sha256: 'b'.repeat(64) };
  const readBack = (verifiedAppIdentity: unknown, actual = stapled) => verifyPackagedApplication({
    outputDir, commit: 'a'.repeat(40), version: '0.1.0', target: 'darwin-arm64',
    signingPolicy: 'developer-id-notarized', verifiedAppIdentity,
  }, {
    describeArtifact: async () => actual,
    verifyDeveloperIdApplication: async () => { throw new Error('the final ZIP already ran the Developer ID gate on these bytes'); },
  });
  await expect(readBack(stapled, { bytes: 16, sha256: 'c'.repeat(64) })).rejects.toThrow(/differs from the verified stapled App/u);
  await expect(readBack(undefined)).rejects.toThrow(/differs from the verified stapled App/u);
  await expect(readBack(stapled)).rejects.toThrow(/app\.asar|ENOENT|no such file/iu);
});

it('checks the update feed electron-builder wrote and lists it with every installer in the artifact inventory', async () => {
  const root = await temporaryRoot('xr-package-artifacts-');
  const names = ['XR-Collector-0.1.0-mac-arm64.dmg', 'XR-Collector-0.1.0-mac-arm64.dmg.blockmap', 'XR-Collector-0.1.0-mac-arm64.zip', 'XR-Collector-0.1.0-mac-arm64.zip.blockmap', 'latest-mac.yml'];
  await Promise.all(names.slice(0, -1).map((name) => writeFile(path.join(root, name), name)));
  const feed = (version: string, url: string) => writeFile(path.join(root, 'latest-mac.yml'),
    `version: ${version}\nfiles:\n  - url: ${url}\n    sha512: abc\n    size: 10\npath: ${url}\nsha512: abc\n`);
  const buildInfo = { schemaVersion: 1, kind: 'packaged', version: '0.1.0', builtAt: '2026-10-25T00:00:00.000Z', commit: 'a'.repeat(40), buildId: 'build', target: 'darwin-arm64', sourceDirty: false };
  const handoff = () => writeArtifactHandoff({
    outputDir: root, target: 'darwin-arm64', version: '0.1.0', commit: 'a'.repeat(40), buildInfo,
    artifacts: names.map((name) => path.join(root, name)), host: { platform: 'darwin', processArch: 'arm64', hostArch: 'arm64', emulated: false },
    toolVersions: { node: 'v22' }, signing: { status: 'ad-hoc' },
  });
  await feed('0.1.1', 'XR-Collector-0.1.0-mac-arm64.zip');
  await expect(handoff()).rejects.toThrow(/version 0\.1\.1, not 0\.1\.0/u);
  await feed('0.1.0', 'XR Collector-0.1.0-arm64-mac.zip');
  await expect(handoff()).rejects.toThrow(/not among the release artifacts/u);
  await feed('0.1.0', 'XR-Collector-0.1.0-mac-arm64.zip');
  const result = await handoff();
  expect(path.basename(result.artifactManifest)).toBe('XR-Collector-0.1.0-darwin-arm64-artifacts.json');
  const manifest = JSON.parse(await readFile(result.artifactManifest, 'utf8'));
  expect(manifest.packageIdentity).toEqual({ productName: 'XR Collector', appId: 'com.moneydj.xrcollector', updateRepository: 'derektu/xr-collector' });
  expect(manifest.artifacts.map((entry: { path: string }) => entry.path)).toEqual(names);
});
