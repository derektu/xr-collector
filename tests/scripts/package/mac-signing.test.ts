// Broken, Mac users get an App or DMG that Gatekeeper rejects, or signing disturbs other keychain
// sessions or leaves credentials behind.
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DEVELOPER_ID_INTERMEDIATE_FIX, RUNTIME_SIGNING_CONCURRENCY, checkDeveloperIdIdentity, describeArtifact, loadMacSigningConfiguration, mapConcurrent, notarizeAndStaple, parseProtectedEnvironment, parseUserKeychainList,
  selectDeveloperIdIdentity, signStagedMacRuntimes, signedBuilderEnvironment, validateNotarizedApplication,
  verifyDeveloperIdApplication, verifyDeveloperIdDiskImage, verifySignedRuntimeFiles, withTemporarySigningKeychain,
} from '../../../scripts/package/mac-signing.mjs';
import { eventually } from '../../support/wait.js';
import { itOnPosix } from '../../support/platform.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function privateSigningRoot(prefix = 'xr-signing-test-'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

itOnPosix('loads only the exact protected credential contract under an explicit root', async () => {
  const root = await privateSigningRoot('xr-signing-config-');
  await writeFile(path.join(root, 'certificate.p12'), 'p12', { mode: 0o600 });
  await writeFile(path.join(root, 'AuthKey_ABCDEFGHIJ.p8'), 'p8', { mode: 0o600 });
  const environmentFile = path.join(root, '.env');
  await writeFile(environmentFile, [
    'CSC_LINK=certificate.p12', 'CSC_KEY_PASSWORD="secret value"', 'APPLE_API_KEY=AuthKey_ABCDEFGHIJ.p8',
    'APPLE_API_KEY_ID=ABCDEFGHIJ', 'APPLE_API_ISSUER=12345678-1234-1234-1234-123456789abc', 'APPLE_TEAM_ID=ABCDE12345', '',
  ].join('\n'), { mode: 0o600 });
  await expect(loadMacSigningConfiguration({ environmentFile, pathRoot: root })).resolves.toMatchObject({
    policy: 'developer-id-notarized', certificatePassword: 'secret value', teamId: 'ABCDE12345',
    notary: { keyId: 'ABCDEFGHIJ', issuer: '12345678-1234-1234-1234-123456789abc', teamId: 'ABCDE12345' },
  });
  expect(() => parseProtectedEnvironment('CSC_LINK=a\nEXTRA_SECRET=no\n')).toThrow(/unsupported key EXTRA_SECRET/u);
  await chmod(environmentFile, 0o644);
  await expect(loadMacSigningConfiguration({ environmentFile, pathRoot: root })).rejects.toThrow(/only by its owner/u);
});

const SHA_A = 'A'.repeat(40);
const SHA_B = 'B'.repeat(40);
const identityLine = (index: number, sha1: string, team: string, problem?: string) =>
  `  ${index}) ${sha1} "Developer ID Application: Example (${team})"${problem ? ` (${problem})` : ''}`;
// External: `security find-identity` without -v lists every matching identity, then repeats the valid ones.
const matchingListing = (matching: string[], valid: string[]) => [
  'Policy: Code Signing', '  Matching identities', ...matching, `     ${matching.length} identities found`, '',
  '  Valid identities only', ...valid, `     ${valid.length} valid identities found`, '',
].join('\n');

type SigningKeychain = { keychain: string; identity: unknown; signal: AbortSignal };
type Identities = { valid: string[]; matching?: string[]; importError?: string };
type SigningError = Error & { detail: string; fix: string };

function fakeSecurity(identities: Identities, keychains: string[]) {
  const calls: string[][] = [];
  const run = async (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'list-keychains' && args[3] === '-s') { keychains.splice(0, keychains.length, ...args.slice(4)); return { stdout: '', stderr: '' }; }
    if (args[0] === 'list-keychains') return { stdout: keychains.map((entry) => `    ${JSON.stringify(entry)}`).join('\n'), stderr: '' };
    if (args[0] === 'delete-keychain') { keychains.splice(0, keychains.length, ...keychains.filter((entry) => entry !== args[1])); return { stdout: '', stderr: '' }; }
    if (args[0] === 'import' && identities.importError) throw new Error(`security exited with status 1: ${identities.importError}`);
    if (args[0] === 'find-identity' && args[1] === '-v') {
      return { stdout: `${identities.valid.join('\n')}\n     ${identities.valid.length} valid identities found\n`, stderr: '' };
    }
    if (args[0] === 'find-identity') return { stdout: matchingListing(identities.matching ?? identities.valid, identities.valid), stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { run, calls };
}

itOnPosix('appends its keychain without reordering existing sessions and removes only its owned keychain', async () => {
  const tempRoot = await privateSigningRoot();
  const existingKeychains = [path.resolve('fixture/login.keychain-db'), path.resolve('fixture/other-session.keychain-db')];
  const keychains = [...existingKeychains];
  const { run, calls } = fakeSecurity({ valid: [identityLine(1, SHA_A, 'ABCDE12345')] }, keychains);
  const configuration = { certificatePath: '/protected/certificate.p12', certificatePassword: 'secret', teamId: 'ABCDE12345' };
  await expect(withTemporarySigningKeychain(configuration, async ({ keychain, identity }: SigningKeychain) => {
    expect(keychain).toMatch(/signing\.keychain-db$/u);
    expect(identity).toMatchObject({ sha1: SHA_A, teamId: 'ABCDE12345' });
    keychains.push(path.resolve('fixture/concurrent-session.keychain-db'));
    return 'done';
  }, { run, randomPassword: () => 'temporary-password', tempRoot,
    keychainSearchLock: path.join(tempRoot, 'search-list.lock') })).resolves.toBe('done');
  const set = calls.find((args) => args[0] === 'list-keychains' && args[3] === '-s')!;
  expect(set.slice(4, -1)).toEqual(existingKeychains);
  expect(set.at(-1)).toMatch(/signing\.keychain-db$/u);
  expect(calls.filter((args) => args[0] === 'delete-keychain')).toHaveLength(1);
  expect(keychains).toEqual([...existingKeychains, path.resolve('fixture/concurrent-session.keychain-db')]);
  expect(parseUserKeychainList(existingKeychains.map((entry) => `    ${JSON.stringify(entry)}`).join('\n'))).toEqual(existingKeychains);
  expect(calls.find((args) => args[0] === 'set-keychain-settings')).toContain('900');
  expect(calls.find((args) => args[0] === 'import')).not.toContain('/usr/bin/security');
});

async function identityCheck(identities: Identities) {
  const tempRoot = await privateSigningRoot();
  const userKeychains = [path.resolve('fixture/login.keychain-db')];
  const keychains = [...userKeychains];
  const { run, calls } = fakeSecurity(identities, keychains);
  const result: { identity?: unknown; error?: SigningError } = await checkDeveloperIdIdentity(
    { certificatePath: '/protected/certificate.p12', certificatePassword: 'p12-secret', teamId: 'ABCDE12345' },
    { run, randomPassword: () => 'temporary-password', tempRoot, keychainSearchLock: path.join(tempRoot, 'search-list.lock') },
  ).then((identity: unknown) => ({ identity }), (error: SigningError) => ({ error }));
  const created = calls.find((args) => args[0] === 'create-keychain')?.at(-1);
  return {
    ...result, calls, created,
    userKeychains: keychains, expectedUserKeychains: userKeychains,
    leftovers: (await readdir(tempRoot)).filter((entry) => entry.startsWith('xr-mac-signing-')),
  };
}

itOnPosix('checks the Developer ID identity in a temporary keychain outside the user search list', async () => {
  const cases = [
    { name: 'valid', identities: { valid: [identityLine(1, SHA_A, 'ABCDE12345')] } },
    // External: macOS 26 lists an identity with a missing intermediate under Matching identities with no reason.
    { name: 'untrusted', identities: { valid: [], matching: [identityLine(1, SHA_A, 'ABCDE12345')] },
      detail: /is not trusted; this Mac lacks the Apple Developer ID G2 intermediate/u, fix: DEVELOPER_ID_INTERMEDIATE_FIX },
    { name: 'untrusted with reason', identities: { valid: [], matching: [identityLine(1, SHA_A, 'ABCDE12345', 'CSSMERR_TP_NOT_TRUSTED')] },
      detail: /not trusted \(CSSMERR_TP_NOT_TRUSTED\).*G2 intermediate/u, fix: DEVELOPER_ID_INTERMEDIATE_FIX },
    { name: 'expired', identities: { valid: [], matching: [identityLine(1, SHA_A, 'ABCDE12345', 'CSSMERR_TP_CERT_EXPIRED')] },
      detail: /invalid \(CSSMERR_TP_CERT_EXPIRED\)/u, fix: /current Developer ID Application certificate/u },
    { name: 'none', identities: { valid: [] }, detail: /no Developer ID Application identity for Team ABCDE12345/u, fix: /Apple Development/u },
    { name: 'several', identities: { valid: [identityLine(1, SHA_A, 'ABCDE12345'), identityLine(2, SHA_B, 'ABCDE12345')] },
      detail: /holds 2 valid .*exactly one/u, fix: /only the one/u },
    { name: 'other Team', identities: { valid: [identityLine(1, SHA_A, 'ZZZZZ99999')] }, detail: /Team ZZZZZ99999, but APPLE_TEAM_ID is ABCDE12345/u, fix: /APPLE_TEAM_ID/u },
    { name: 'wrong password', identities: { valid: [], importError: 'security: SecKeychainItemImport: MAC verification failed during PKCS12 import (wrong password?)' },
      detail: /CSC_KEY_PASSWORD does not open/u, fix: /CSC_KEY_PASSWORD/u },
  ];
  for (const { name, identities, detail, fix } of cases) {
    const outcome = await identityCheck(identities);
    if (detail) {
      expect(outcome.error?.detail, name).toMatch(detail);
      if (typeof fix === 'string') expect(outcome.error?.fix, name).toBe(fix); else expect(outcome.error?.fix, name).toMatch(fix!);
      expect(outcome.error?.message, name).not.toContain('p12-secret');
      expect(outcome.error?.message, name).not.toContain('temporary-password');
    } else {
      expect(outcome.identity, name).toMatchObject({ sha1: SHA_A, teamId: 'ABCDE12345' });
    }
    expect(outcome.calls.some((args) => args[0] === 'list-keychains' && args[3] === '-s'), name).toBe(false);
    expect(outcome.userKeychains, name).toEqual(outcome.expectedUserKeychains);
    expect(outcome.calls.filter((args) => args[0] === 'delete-keychain').map((args) => args[1]), name).toEqual([outcome.created]);
    expect(outcome.leftovers, name).toEqual([]);
  }
});

itOnPosix('leaves stale signing keychains untouched during checkDeveloperIdIdentity and cleans dead PIDs on signing start', async () => {
  const tempRoot = await privateSigningRoot();
  const stale = await mkdtemp(path.join(tempRoot, 'xr-mac-signing-'));
  const live = await mkdtemp(path.join(tempRoot, 'xr-mac-signing-'));
  await writeFile(path.join(stale, 'pid'), '41\n', { mode: 0o600 });
  await writeFile(path.join(stale, 'signing.keychain-db'), 'stale');
  await writeFile(path.join(live, 'pid'), '42\n', { mode: 0o600 });
  await writeFile(path.join(live, 'signing.keychain-db'), 'live');
  const staleKeychain = path.join(await realpath(stale), 'signing.keychain-db');
  const liveKeychain = path.join(await realpath(live), 'signing.keychain-db');
  const keychains = [path.resolve('fixture/login.keychain-db'), staleKeychain, liveKeychain];
  const { run, calls } = fakeSecurity({ valid: [identityLine(1, SHA_A, 'ABCDE12345')] }, keychains);
  const configuration = { certificatePath: '/protected/certificate.p12', certificatePassword: 'secret', teamId: 'ABCDE12345' };
  const isPidAlive = (pid: number) => pid === 42;

  await expect(checkDeveloperIdIdentity(configuration, {
    run, randomPassword: () => 'temporary-password', tempRoot,
    keychainSearchLock: path.join(tempRoot, 'search-list.lock'), isPidAlive,
  })).resolves.toMatchObject({ sha1: SHA_A });
  expect(calls.some((args) => args[0] === 'list-keychains' && args[3] === '-s')).toBe(false);
  await expect(stat(stale)).resolves.toBeDefined();

  await withTemporarySigningKeychain(configuration, async () => undefined, {
    run, randomPassword: () => 'temporary-password', tempRoot,
    keychainSearchLock: path.join(tempRoot, 'search-list.lock'), isPidAlive,
  });
  await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(live)).resolves.toBeDefined();
  expect(keychains).toEqual([path.resolve('fixture/login.keychain-db'), liveKeychain]);
});

itOnPosix('deletes its temporary keychain on SIGTERM and falls back to search-list removal when delete-keychain fails', async () => {
  const tempRoot = await privateSigningRoot('xr-signing-cleanup-');
  const signalTarget = new EventEmitter();
  const keychains: string[] = [];
  const { run, calls } = fakeSecurity({ valid: [identityLine(1, SHA_A, 'ABCDE12345')] }, keychains);
  const configuration = { certificatePath: '/protected/certificate.p12', certificatePassword: 'secret', teamId: 'ABCDE12345' };
  let owned = '';
  await expect(withTemporarySigningKeychain(configuration, async ({ keychain, signal }: SigningKeychain) => {
    owned = keychain;
    signalTarget.emit('SIGTERM');
    signal.throwIfAborted();
  }, { run, signalTarget, terminateAfterSignal: () => {}, randomPassword: () => 'temporary-password', tempRoot,
    keychainSearchLock: path.join(tempRoot, 'search-list.lock') })).rejects.toThrow(/SIGTERM/u);
  expect(calls.find((args) => args[0] === 'delete-keychain')?.[1]).toBe(owned);

  const existing = path.resolve('fixture/login.keychain-db');
  const concurrent = path.resolve('fixture/concurrent-session.keychain-db');
  const fallbackKeychains = [existing];
  let fallbackOwned = '';
  const failingRun = vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === 'list-keychains' && args[3] === '-s') { fallbackKeychains.splice(0, fallbackKeychains.length, ...args.slice(4)); return { stdout: '', stderr: '' }; }
    if (args[0] === 'list-keychains') return { stdout: `${fallbackKeychains.map((entry) => `    ${JSON.stringify(entry)}`).join('\n')}\n`, stderr: '' };
    if (args[0] === 'find-identity') return { stdout: `${identityLine(1, SHA_A, 'ABCDE12345')}\n`, stderr: '' };
    if (args[0] === 'delete-keychain') throw new Error('simulated owned keychain deletion failure');
    return { stdout: '', stderr: '' };
  });
  const failure = await withTemporarySigningKeychain(configuration, async ({ keychain }: SigningKeychain) => {
    fallbackOwned = keychain;
    fallbackKeychains.push(concurrent);
    throw new Error('simulated signing failure');
  }, { run: failingRun, randomPassword: () => 'temporary-password', tempRoot,
    keychainSearchLock: path.join(tempRoot, 'search-list.lock') }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors.map(String)).toEqual([
    'Error: simulated signing failure', 'Error: simulated owned keychain deletion failure',
  ]);
  expect(fallbackKeychains).toEqual([existing, concurrent]);
  expect(fallbackKeychains).not.toContain(fallbackOwned);
});

const notaryCredentials = { apiKeyPath: '/protected/AuthKey.p8', keyId: 'ABCDEFGHIJ', issuer: '12345678-1234-1234-1234-123456789abc', teamId: 'ABCDE12345' };
const submissionId = '12345678-1234-1234-1234-123456789abc';
const dmgPayload = 'stable-dmg-bytes';
const dmgSha = createHash('sha256').update(dmgPayload).digest('hex');

async function signedAppFixture(prefix: string) {
  const root = await privateSigningRoot(prefix);
  const app = path.join(root, 'XR Collector.app');
  await mkdir(path.join(app, 'Contents/MacOS'), { recursive: true });
  await writeFile(path.join(app, 'Contents/MacOS/XR Collector'), 'app');
  return { root, app, evidenceDirectory: path.join(root, 'evidence') };
}

function notaryRun(target: string, handlers: Record<string, (args: string[]) => unknown>, calls: string[] = []) {
  return vi.fn(async (_command: string, args: string[]) => {
    const name = args[0] === '-c' ? 'ditto' : `${args[0]} ${args[1]}`;
    calls.push(name);
    const handled = handlers[name] ? await handlers[name](args) : undefined;
    if (handled) return handled;
    if (name === 'ditto') await writeFile(args.at(-1)!, 'ephemeral-zip');
    if (name === 'stapler staple') {
      if (target.endsWith('.app')) await writeFile(path.join(target, 'Contents/CodeResources'), 'ticket');
      else await writeFile(target, `${dmgPayload}+ticket`);
    }
    return { stdout: '', stderr: '' };
  });
}

const acceptedHandlers = (sha256 = dmgSha, logIssues: unknown = []) => ({
  'notarytool submit': () => ({ stdout: JSON.stringify({ id: submissionId, status: 'In Progress' }), stderr: '' }),
  'notarytool wait': () => ({ stdout: JSON.stringify({ id: submissionId, status: 'Accepted' }), stderr: '' }),
  'notarytool log': async (args: string[]) => {
    await writeFile(args.at(-1)!, JSON.stringify({ jobId: submissionId, status: 'Accepted', sha256, issues: logIssues }));
    return { stdout: '', stderr: '' };
  },
});

it('notarizes the App with an ephemeral ZIP, resumes on the same artifact SHA-256 without re-uploading, and deletes the receipt after stapling', async () => {
  const { app, evidenceDirectory } = await signedAppFixture('xr-app-notary-');
  const appBeforeStaple = await describeArtifact(app);
  let submittedZip = '';
  await expect(notarizeAndStaple({ kind: 'app', artifactPath: app, credentials: notaryCredentials, evidenceDirectory }, {
    run: notaryRun(app, {
      ...acceptedHandlers(),
      'notarytool submit': (args) => { submittedZip = args[2]!; return { stdout: JSON.stringify({ id: submissionId, status: 'In Progress' }), stderr: '' }; },
      'notarytool wait': () => { throw new Error('temporary Apple queue timeout'); },
    }),
  })).rejects.toThrow(/queue timeout/u);

  await expect(stat(submittedZip)).rejects.toMatchObject({ code: 'ENOENT' });
  const receiptPath = path.join(evidenceDirectory, 'app-submission.json');
  expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual({
    submissionId, kind: 'app', artifactSha256: appBeforeStaple.sha256,
  });

  const calls: string[] = [];
  const receipt = await notarizeAndStaple({ kind: 'app', artifactPath: app, credentials: notaryCredentials, evidenceDirectory }, {
    run: notaryRun(app, {
      ...acceptedHandlers(),
      ditto: () => { throw new Error('must not re-zip when resuming'); },
      'notarytool submit': () => { throw new Error('must not re-submit the same artifact'); },
    }, calls),
  });
  expect(calls).toEqual(['notarytool wait', 'notarytool log', 'stapler staple', 'stapler validate']);
  expect(receipt).toMatchObject({
    kind: 'app', teamId: 'ABCDE12345', submissionId, status: 'Accepted', issues: 0,
    stapled: await describeArtifact(app), stapleValidated: true,
  });
  await expect(stat(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('notarizes the DMG directly, resumes on matching SHA-256, validates Apple logs, and rejects unsupported kinds', async () => {
  const root = await privateSigningRoot('xr-dmg-notary-');
  const dmg = path.join(root, 'XR-Collector-0.1.0-mac-arm64.dmg');
  const evidenceDirectory = path.join(root, 'evidence');
  await writeFile(dmg, dmgPayload);

  let submittedPath = '';
  await expect(notarizeAndStaple({ kind: 'dmg', artifactPath: dmg, credentials: notaryCredentials, evidenceDirectory }, {
    run: notaryRun(dmg, {
      ...acceptedHandlers(dmgSha),
      'notarytool submit': (args) => { submittedPath = args[2]!; return { stdout: JSON.stringify({ id: submissionId, status: 'In Progress' }), stderr: '' }; },
      'notarytool wait': () => { throw new Error('network reset'); },
    }),
  })).rejects.toThrow(/network reset/u);
  expect(submittedPath).toBe(dmg);

  const calls: string[] = [];
  const receipt = await notarizeAndStaple({ kind: 'dmg', artifactPath: dmg, credentials: notaryCredentials, evidenceDirectory }, {
    run: notaryRun(dmg, {
      ...acceptedHandlers(dmgSha, null),
      'notarytool submit': () => { throw new Error('must not resubmit the same DMG'); },
    }, calls),
  });
  expect(calls).toEqual(['notarytool wait', 'notarytool log', 'stapler staple', 'stapler validate']);
  expect(receipt).toMatchObject({ kind: 'dmg', submissionId, status: 'Accepted', issues: 0, stapleValidated: true });
  expect(receipt.stapled).toEqual(await describeArtifact(dmg));
  await expect(stat(path.join(evidenceDirectory, 'dmg-submission.json'))).rejects.toMatchObject({ code: 'ENOENT' });

  await expect(notarizeAndStaple({ kind: 'dmg', artifactPath: dmg, credentials: notaryCredentials, evidenceDirectory: path.join(root, 'bad-log') }, {
    run: notaryRun(dmg, { ...acceptedHandlers('0'.repeat(64)) }),
  })).rejects.toThrow(/Accepted, issue-free log/u);

  await expect(notarizeAndStaple({ kind: 'pkg', artifactPath: dmg, credentials: notaryCredentials, evidenceDirectory }))
    .rejects.toThrow(/Unsupported notarization kind pkg/u);
});

it('runs stapler validate, syspolicy_check and spctl execute on a stapled App', async () => {
  const gates = async (options: object = {}) => {
    const calls: string[] = [];
    await validateNotarizedApplication('/candidate/XR Collector.app', { ...options, run: async (command: string, args: string[]) => {
      calls.push(`${path.basename(command)} ${args[0] === '--assess' ? args.slice(0, 3).join(' ') : args[0]}`);
      return { stdout: '', stderr: '' };
    } });
    return calls;
  };
  expect(await gates()).toEqual(['xcrun stapler', 'syspolicy_check distribution', 'spctl --assess --type execute']);
  expect(await gates({ stapleValidated: true })).toEqual(['syspolicy_check distribution', 'spctl --assess --type execute']);
});

itOnPosix('repairs the embedded Python framework and signs staged runtime code inside-out without changing raw sources', async () => {
  const root = await privateSigningRoot('xr-runtime-sign-');
  const sourceBin = path.join(root, 'source');
  const appBin = path.join(root, 'XR.app/Contents/Resources/bin');
  const runtimeFiles = new Map<string, Buffer>([
    ['yt-dlp/yt-dlp', machO('yt')],
    ['yt-dlp/_internal/Python.framework/Versions/3.14/Python', machO('python')],
    ['yt-dlp/_internal/Python.framework/Versions/3.14/Resources/Info.plist', Buffer.from('plist')],
    ['deno', machO('deno')],
  ]);
  for (const base of [sourceBin, appBin]) {
    for (const [relative, bytes] of runtimeFiles) {
      await mkdir(path.dirname(path.join(base, relative)), { recursive: true });
      await writeFile(path.join(base, relative), bytes, { mode: 0o755 });
    }
  }
  const pins = JSON.parse(await readFile('scripts/runtime/runtime-dependency-pins.json', 'utf8')).targets['darwin-arm64'];
  const identity = (bytes: Buffer) => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const dependencies = {
    schemaVersion: 1, target: 'darwin-arm64',
    dependencies: {
      ytDlp: { version: pins.ytDlp.version, url: pins.ytDlp.url, archiveSha256: pins.ytDlp.sha256 },
      deno: { version: pins.deno.version, url: pins.deno.url, archiveSha256: pins.deno.sha256 },
    },
    executables: { ytDlp: pins.ytDlp.installedExecutable, deno: pins.deno.installedExecutable },
    files: [...runtimeFiles].map(([relative, bytes]) => ({ path: relative, ...identity(bytes) })).sort((left, right) => left.path.localeCompare(right.path)),
  };
  for (const base of [sourceBin, appBin]) await writeFile(path.join(base, 'runtime-dependencies.json'), JSON.stringify(dependencies));
  const signCalls: string[] = [];
  const finishedSigns: string[] = [];
  let signsInFlight = 0;
  let maxSignsInFlight = 0;
  let leavesFinishedBeforeFramework = -1;
  let releaseSigns!: () => void;
  const signsReleased = new Promise<void>((resolve) => { releaseSigns = resolve; });
  const reconstructRuntimeDependencies = async ({ outputDir }: { outputDir: string }) => {
    for (const [relative, bytes] of runtimeFiles) {
      await mkdir(path.dirname(path.join(outputDir, relative)), { recursive: true });
      await writeFile(path.join(outputDir, relative), bytes, { mode: 0o755 });
    }
    await writeFile(path.join(outputDir, 'runtime-dependencies.json'), JSON.stringify(dependencies));
  };
  const run = vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === '--force') {
      signCalls.push(args.at(-1)!);
      if (args.at(-1)!.endsWith('Python.framework')) leavesFinishedBeforeFramework = finishedSigns.length;
      signsInFlight += 1;
      maxSignsInFlight = Math.max(maxSignsInFlight, signsInFlight);
      await signsReleased;
      signsInFlight -= 1;
      finishedSigns.push(args.at(-1)!);
    }
    const target = args.at(-1)!;
    const team = target.endsWith('/deno') ? '2H4KBF436B' : 'ABCDE12345';
    return { stdout: args[0] === '-d' ? '<dict><key>com.apple.security.cs.allow-dyld-environment-variables</key><true/><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/><key>com.apple.security.cs.disable-executable-page-protection</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict>' : '', stderr: args[0] === '-dv'
      ? `Authority=Developer ID Application: Example (${team})\nTeamIdentifier=${team}\nCodeDirectory=v=20500 flags=0x10000(runtime)\nTimestamp=Oct 28, 2026\n`
      : '' };
  });
  const signing = signStagedMacRuntimes({ appPath: path.join(root, 'XR.app'), sourceBin, identitySha1: SHA_A, expectedTeamId: 'ABCDE12345', keychain: '/tmp/keychain' }, { run, prepareRuntimeDependencies: reconstructRuntimeDependencies });
  await eventually(() => expect(signsInFlight).toBe(2));
  releaseSigns();
  const signed = await signing;
  expect(signCalls.at(-1)).toBe(path.join(appBin, 'yt-dlp/_internal/Python.framework'));
  expect(maxSignsInFlight).toBe(2);
  expect(leavesFinishedBeforeFramework).toBe(2);
  expect(signCalls.slice(0, -1).sort()).toEqual(['yt-dlp/_internal/Python.framework/Versions/3.14/Python', 'yt-dlp/yt-dlp']
    .map((relative) => path.join(appBin, relative)).sort());
  expect(Object.keys(signed).sort()).toEqual(['deno', 'yt-dlp/_internal/Python.framework', 'yt-dlp/_internal/Python.framework/Versions/3.14/Python', 'yt-dlp/yt-dlp']);
  expect(await readlink(path.join(appBin, 'yt-dlp/_internal/Python.framework/Versions/Current'))).toBe('3.14');
  expect(await readlink(path.join(appBin, 'yt-dlp/_internal/Python.framework/Python'))).toBe('Versions/Current/Python');
  expect(signed['yt-dlp/yt-dlp']).toMatchObject({ teamId: 'ABCDE12345' });
  await expect(verifySignedRuntimeFiles(appBin, 'ABCDE12345', { run: async (command: string, args: string[]) => {
    const result = await run(command, args);
    return args[0] === '-d' ? { stdout: '<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>', stderr: '' } : result;
  } })).rejects.toThrow(/pinned five-key policy/u);
  expect(await readFile(path.join(sourceBin, 'yt-dlp/yt-dlp'))).toEqual(machO('yt'));

  const tamperedBytes = machO('tampered-yt');
  await writeFile(path.join(sourceBin, 'yt-dlp/yt-dlp'), tamperedBytes, { mode: 0o755 });
  const tamperedManifest = structuredClone(dependencies);
  Object.assign(tamperedManifest.files.find((entry) => entry.path === 'yt-dlp/yt-dlp')!, identity(tamperedBytes));
  await writeFile(path.join(sourceBin, 'runtime-dependencies.json'), JSON.stringify(tamperedManifest));
  const tamperedApp = path.join(root, 'Tampered.app');
  await cp(sourceBin, path.join(tamperedApp, 'Contents/Resources/bin'), { recursive: true });
  await expect(signStagedMacRuntimes({ appPath: tamperedApp, sourceBin, identitySha1: SHA_A, expectedTeamId: 'ABCDE12345', keychain: '/tmp/keychain' }, {
    run, prepareRuntimeDependencies: reconstructRuntimeDependencies,
  })).rejects.toThrow(/independent extraction of the hash-pinned archives/u);
});

it('bounds concurrent work, keeps results in item order and stops starting work after a failure', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const started: number[] = [];
  const items = Array.from({ length: 20 }, (_, index) => index);
  let release!: () => void;
  let released = Promise.resolve();
  const holdWork = () => { released = new Promise<void>((resolve) => { release = resolve; }); };
  const worker = async (item: number) => {
    started.push(item);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await released;
    inFlight -= 1;
    if (item === 2) throw new Error('codesign failed for item 2');
    return item * 2;
  };
  expect(RUNTIME_SIGNING_CONCURRENCY).toBe(8);
  holdWork();
  const doubled = mapConcurrent([0, 1, 3, 4, 5, 6, 7, 8, 9, 10], RUNTIME_SIGNING_CONCURRENCY, worker);
  expect(inFlight).toBe(8);
  release();
  await expect(doubled).resolves.toEqual([0, 2, 6, 8, 10, 12, 14, 16, 18, 20]);
  expect(maxInFlight).toBe(8);
  started.length = 0;
  holdWork();
  const failing = mapConcurrent(items, RUNTIME_SIGNING_CONCURRENCY, worker);
  release();
  await expect(failing).rejects.toThrow(/item 2/u);
  expect(inFlight).toBe(0);
  expect(started.length).toBeLessThan(items.length);
  await expect(mapConcurrent([], RUNTIME_SIGNING_CONCURRENCY, worker)).resolves.toEqual([]);
});

it('requires the selected certificate and the stapled DMG to match the expected Team and a notarized Gatekeeper source', async () => {
  expect(() => selectDeveloperIdIdentity(`  1) ${SHA_A} "Developer ID Application: Other (ZZZZZ99999)"`, 'ABCDE12345')).toThrow(/Team ZZZZZ99999, but APPLE_TEAM_ID is ABCDE12345/u);
  const dmgRun = (source: string) => vi.fn(async (command: string, args: string[]) => {
    if (args[0] === '-dv') return { stdout: '', stderr: 'Authority=Developer ID Application: Example (ABCDE12345)\nTeamIdentifier=ABCDE12345\nTimestamp=Oct 28, 2026\n' };
    if (path.basename(command) === 'spctl') return { stdout: '', stderr: `/candidate/XR.dmg: accepted\nsource=${source}\n` };
    return { stdout: '', stderr: '' };
  });
  const run = dmgRun('Notarized Developer ID');
  await expect(verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run })).resolves.toEqual({
    signature: expect.objectContaining({ teamId: 'ABCDE12345' }),
    gatekeeper: { source: 'Notarized Developer ID', output: 'XR.dmg: accepted\nsource=Notarized Developer ID' },
  });
  expect(run.mock.calls.map(([command, args]) => `${path.basename(command)} ${args[0]}`)).toEqual(['xcrun stapler', 'codesign --verify', 'codesign -dv', 'spctl --assess']);
  expect(run.mock.calls.at(-1)![1]).toEqual(['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', '/candidate/XR.dmg']);
  const validatedRun = dmgRun('Notarized Developer ID');
  await verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run: validatedRun, stapleValidated: true });
  expect(validatedRun.mock.calls.map(([command, args]) => `${path.basename(command)} ${args[0]}`)).toEqual(['codesign --verify', 'codesign -dv', 'spctl --assess']);
  await expect(verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run: dmgRun('Unnotarized Developer ID') }))
    .rejects.toThrow(/source is Unnotarized Developer ID, not Notarized Developer ID/u);
  await expect(verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run: async (command: string, args: string[]) => {
    if (path.basename(command) === 'spctl') throw new Error('spctl exited with status 3');
    return run(command, args);
  } })).rejects.toThrow(/status 3/u);
  expect(signedBuilderEnvironment({ PATH: '/tools' }, { keychain: '/tmp/keychain', identity: { sha1: SHA_A }, teamId: 'ABCDE12345', sourceRoot: '/source' }))
    .toEqual({ PATH: '/tools', CSC_KEYCHAIN: '/tmp/keychain', CSC_IDENTITY_AUTO_DISCOVERY: 'false', XR_MAC_SIGNING_IDENTITY_SHA1: SHA_A, XR_MAC_SIGNING_TEAM_ID: 'ABCDE12345', XR_MAC_SIGNING_SOURCE_ROOT: '/source' });
});

it('requires a hardened outer App, safe JIT entitlements, signed runtime files, and matching Team', async () => {
  const root = await privateSigningRoot('xr-app-signature-');
  const app = path.join(root, 'XR Collector.app');
  const bin = path.join(app, 'Contents/Resources/bin');
  await mkdir(path.join(bin, 'yt-dlp'), { recursive: true });
  await writeFile(path.join(bin, 'yt-dlp/yt-dlp'), machO('yt'), { mode: 0o755 });
  const signature = 'Authority=Developer ID Application: Example (ABCDE12345)\nTeamIdentifier=ABCDE12345\nCodeDirectory=v=20500 flags=0x10000(runtime)\nTimestamp=Oct 28, 2026\n';
  const safeRun = async (_command: string, args: string[]) => ({ stdout: args[0] === '-d' ? '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>' : '', stderr: args[0] === '-dv' ? signature : '' });
  await expect(verifyDeveloperIdApplication(app, 'ABCDE12345', { run: safeRun })).resolves.toMatchObject({ signature: { teamId: 'ABCDE12345' }, runtime: { 'yt-dlp/yt-dlp': { teamId: 'ABCDE12345' } } });
  await expect(verifyDeveloperIdApplication(app, 'ABCDE12345', { run: async (command: string, args: string[]) => {
    const result = await safeRun(command, args);
    return args[0] === '-d' ? { stdout: '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.application-groups</key><array><string>unexpected</string></array></dict></plist>', stderr: '' } : result;
  } })).rejects.toThrow(/unexpected entitlements/u);
  await expect(verifyDeveloperIdApplication(app, 'ABCDE12345', { run: async (command: string, args: string[]) => {
    const result = await safeRun(command, args);
    return args[0] === '-dv' && args.at(-1)! === path.join(bin, 'yt-dlp/yt-dlp') ? { stdout: '', stderr: signature.replaceAll('ABCDE12345', 'ZZZZZ99999') } : result;
  } })).rejects.toThrow(/yt-dlp\/yt-dlp/u);
});

function machO(label: string): Buffer {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  bytes.write(label, 8);
  return bytes;
}
