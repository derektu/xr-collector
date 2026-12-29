// Broken, Mac users get an App or DMG that Gatekeeper rejects, or signing reads unprotected
// credentials or signs runtime code in the wrong order.
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  describeArtifact, loadMacSigningConfiguration, notarizeAndStaple, parseProtectedEnvironment,
  selectDeveloperIdIdentity, signStagedMacRuntimes, verifyDeveloperIdApplication,
  verifyDeveloperIdDiskImage,
} from '../../../scripts/package/mac-signing.mjs';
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
const notaryCredentials = { apiKeyPath: '/protected/AuthKey.p8', keyId: 'ABCDEFGHIJ', issuer: '12345678-1234-1234-1234-123456789abc', teamId: 'ABCDE12345' };
const submissionId = '12345678-1234-1234-1234-123456789abc';

it('notarizes the App with an ephemeral ZIP, removes the ZIP, and staples the App', async () => {
  const root = await privateSigningRoot('xr-app-notary-');
  const app = path.join(root, 'XR Collector.app');
  const evidenceDirectory = path.join(root, 'evidence');
  await mkdir(path.join(app, 'Contents/MacOS'), { recursive: true });
  await writeFile(path.join(app, 'Contents/MacOS/XR Collector'), 'app');

  let submittedZip = '';
  const calls: string[] = [];
  const run = vi.fn(async (_command: string, args: string[]) => {
    const step = args[0] === '-c' ? 'ditto' : `${args[0]} ${args[1]}`;
    calls.push(step);
    if (step === 'ditto') await writeFile(args.at(-1)!, 'ephemeral-zip');
    if (step === 'notarytool submit') {
      submittedZip = args[2]!;
      return { stdout: JSON.stringify({ id: submissionId, status: 'In Progress' }), stderr: '' };
    }
    if (step === 'notarytool wait') return { stdout: JSON.stringify({ id: submissionId, status: 'Accepted' }), stderr: '' };
    if (step === 'notarytool log') {
      await writeFile(args.at(-1)!, JSON.stringify({ jobId: submissionId, status: 'Accepted', issues: [] }));
    }
    if (step === 'stapler staple') await writeFile(path.join(app, 'Contents/CodeResources'), 'ticket');
    return { stdout: '', stderr: '' };
  });

  const receipt = await notarizeAndStaple({ kind: 'app', artifactPath: app, credentials: notaryCredentials, evidenceDirectory }, { run });
  await expect(stat(submittedZip)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(calls).toEqual(['ditto', 'notarytool submit', 'notarytool wait', 'notarytool log', 'stapler staple', 'stapler validate']);
  expect(receipt).toMatchObject({
    kind: 'app', teamId: 'ABCDE12345', submissionId, status: 'Accepted', issues: 0,
    stapled: await describeArtifact(app), stapleValidated: true,
  });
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
  const run = vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === '--force') signCalls.push(args.at(-1)!);
    return { stdout: '', stderr: '' };
  });

  await signStagedMacRuntimes({ appPath: path.join(root, 'XR.app'), sourceBin, identitySha1: SHA_A, keychain: '/tmp/keychain' }, { run });
  expect(signCalls.at(-1)).toBe(path.join(appBin, 'yt-dlp/_internal/Python.framework'));
  expect(signCalls.slice(0, -1).sort()).toEqual(['yt-dlp/_internal/Python.framework/Versions/3.14/Python', 'yt-dlp/yt-dlp']
    .map((relative) => path.join(appBin, relative)).sort());
  expect(await readlink(path.join(appBin, 'yt-dlp/_internal/Python.framework/Versions/Current'))).toBe('3.14');
  expect(await readlink(path.join(appBin, 'yt-dlp/_internal/Python.framework/Python'))).toBe('Versions/Current/Python');
  expect(await readlink(path.join(appBin, 'yt-dlp/_internal/Python.framework/Resources'))).toBe('Versions/Current/Resources');
  expect(await readFile(path.join(sourceBin, 'yt-dlp/yt-dlp'))).toEqual(machO('yt'));

  await writeFile(path.join(appBin, 'yt-dlp/yt-dlp'), machO('tampered'), { mode: 0o755 });
  await expect(signStagedMacRuntimes({ appPath: path.join(root, 'XR.app'), sourceBin, identitySha1: SHA_A, keychain: '/tmp/keychain' }, { run }))
    .rejects.toThrow(/pinned runtime installation/u);
});

it('requires the selected certificate and the stapled DMG to match the expected Team and a notarized Gatekeeper source', async () => {
  expect(() => selectDeveloperIdIdentity(`  1) ${SHA_A} "Developer ID Application: Other (ZZZZZ99999)"`, 'ABCDE12345'))
    .toThrow(/Team ZZZZZ99999, but APPLE_TEAM_ID is ABCDE12345/u);
  const dmgRun = (source: string) => vi.fn(async (command: string, args: string[]) => {
    if (args[0] === '-dv') return { stdout: '', stderr: 'Authority=Developer ID Application: Example (ABCDE12345)\nTeamIdentifier=ABCDE12345\nTimestamp=Oct 28, 2026\n' };
    if (path.basename(command) === 'spctl') return { stdout: '', stderr: `/candidate/XR.dmg: accepted\nsource=${source}\n` };
    return { stdout: '', stderr: '' };
  });
  await expect(verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run: dmgRun('Notarized Developer ID') })).resolves.toEqual({
    signature: expect.objectContaining({ teamId: 'ABCDE12345' }),
    gatekeeper: { source: 'Notarized Developer ID', output: 'XR.dmg: accepted\nsource=Notarized Developer ID' },
  });
  await expect(verifyDeveloperIdDiskImage('/candidate/XR.dmg', 'ABCDE12345', { run: dmgRun('Unnotarized Developer ID') }))
    .rejects.toThrow(/source is Unnotarized Developer ID, not Notarized Developer ID/u);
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
