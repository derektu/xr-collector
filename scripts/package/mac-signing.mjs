import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import plist from 'plist';
import { fileSha256 } from '../lib/file-ops.mjs';
import { withPidLock } from '../lib/pid-lock.mjs';
import { runCaptured } from '../lib/run-captured.mjs';
import { verifyRuntimeDependencyInstallation } from '../runtime/runtime-dependencies.mjs';

export const DEVELOPER_ID_POLICY = 'developer-id-notarized';
/** Upper bound on concurrent `codesign` processes for runtime Mach-O files. */
export const RUNTIME_SIGNING_CONCURRENCY = 8;
export const DENO_TEAM_ID = '2H4KBF436B';
const KEYCHAIN_SEARCH_LOCK = path.join(tmpdir(), 'xr-collector-mac-keychain-search.lock');

const ENV_KEYS = new Set(['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_TEAM_ID']);

export async function loadMacSigningConfiguration({ environmentFile, pathRoot }, dependencies = {}) {
  if (!path.isAbsolute(environmentFile ?? '') || !path.isAbsolute(pathRoot ?? '')) {
    throw new Error('Developer ID signing requires absolute --mac-signing-env and --mac-signing-root paths.');
  }
  const real = dependencies.realpath ?? realpath;
  const inspect = dependencies.stat ?? stat;
  const load = dependencies.readFile ?? readFile;
  const root = await real(pathRoot);
  const envPath = await real(environmentFile);
  assertInside(root, envPath, 'signing environment file');
  assertProtectedFile(await inspect(envPath), 'signing environment file');
  const values = parseProtectedEnvironment(await load(envPath, 'utf8'));
  for (const key of ENV_KEYS) if (!values[key]) throw new Error(`Signing environment is missing ${key}.`);
  if (!/^[A-Z0-9]{10}$/u.test(values.APPLE_TEAM_ID)) throw new Error('Signing environment APPLE_TEAM_ID is invalid.');
  if (!/^[A-Z0-9]{10}$/u.test(values.APPLE_API_KEY_ID)) throw new Error('Signing environment APPLE_API_KEY_ID is invalid.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(values.APPLE_API_ISSUER)) {
    throw new Error('Signing environment APPLE_API_ISSUER is invalid.');
  }
  const certificatePath = await resolveProtectedCredential(root, values.CSC_LINK, 'CSC_LINK', { real, inspect });
  const apiKeyPath = await resolveProtectedCredential(root, values.APPLE_API_KEY, 'APPLE_API_KEY', { real, inspect });
  return {
    policy: DEVELOPER_ID_POLICY,
    root,
    environmentFile: envPath,
    certificatePath,
    certificatePassword: values.CSC_KEY_PASSWORD,
    teamId: values.APPLE_TEAM_ID,
    notary: { apiKeyPath, keyId: values.APPLE_API_KEY_ID, issuer: values.APPLE_API_ISSUER, teamId: values.APPLE_TEAM_ID },
  };
}

export function parseProtectedEnvironment(source) {
  const result = {};
  for (const [lineIndex, raw] of source.split(/\r?\n/u).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (!match) throw new Error(`Signing environment line ${lineIndex + 1} is invalid.`);
    const [, key, encoded] = match;
    if (!ENV_KEYS.has(key)) throw new Error(`Signing environment contains unsupported key ${key}.`);
    if (Object.hasOwn(result, key)) throw new Error(`Signing environment repeats ${key}.`);
    result[key] = decodeEnvironmentValue(encoded.trim(), lineIndex + 1);
  }
  return result;
}

/**
 * Runs `work` with the configured Developer ID identity in an owned temporary keychain appended
 * to the end of the user keychain search list. A single machine-wide PID lock serializes signing
 * sessions across checkouts, and `finally` deletes the owned keychain (falling back to filtering
 * only itself out of the current search list) and removes the temporary directory.
 */
export function withTemporarySigningKeychain(configuration, work, dependencies = {}) {
  const lockPath = dependencies.keychainSearchLock ?? KEYCHAIN_SEARCH_LOCK;
  return withPidLock(lockPath, async () => {
    const run = dependencies.run ?? runCaptured;
    const signal = dependencies.signal;
    const lifecycleRun = async (command, args) => {
      signal?.throwIfAborted();
      const result = await run(command, args, { signal });
      signal?.throwIfAborted();
      return result;
    };
    const remove = dependencies.rm ?? rm;
    const password = (dependencies.randomPassword ?? (() => randomBytes(32).toString('base64url')))();
    const directory = await (dependencies.realpath ?? realpath)(
      await (dependencies.mkdtemp ?? mkdtemp)(path.join(dependencies.tempRoot ?? tmpdir(), 'xr-mac-signing-')),
    );
    const keychain = path.join(directory, 'signing.keychain-db');
    let created = false;
    let primaryError;

    const cleanup = async () => {
      const cleanupErrors = [];
      if (created) {
        try {
          await run('/usr/bin/security', ['delete-keychain', keychain]);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
          try {
            const current = parseUserKeychainList((await run('/usr/bin/security', ['list-keychains', '-d', 'user'])).stdout);
            if (current.includes(keychain)) {
              await run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...current.filter((entry) => entry !== keychain)]);
            }
          } catch (fallbackError) {
            cleanupErrors.push(fallbackError);
          }
        }
      }
      try { await remove(directory, { recursive: true, force: true }); }
      catch (error) { cleanupErrors.push(error); }
      if (cleanupErrors.length) {
        throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'Temporary signing keychain cleanup failed.');
      }
    };

    try {
      await lifecycleRun('/usr/bin/security', ['create-keychain', '-p', password, keychain]);
      created = true;
      await lifecycleRun('/usr/bin/security', ['set-keychain-settings', '-lut', '900', keychain]);
      await lifecycleRun('/usr/bin/security', ['unlock-keychain', '-p', password, keychain]);
      await lifecycleRun('/usr/bin/security', ['import', configuration.certificatePath, '-k', keychain, '-P', configuration.certificatePassword,
        '-T', '/usr/bin/codesign', '-T', '/usr/bin/productbuild']);
      await lifecycleRun('/usr/bin/security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, keychain]);
      const userKeychains = parseUserKeychainList((await lifecycleRun('/usr/bin/security', ['list-keychains', '-d', 'user'])).stdout);
      if (userKeychains.includes(keychain)) throw new Error('Owned signing keychain unexpectedly already exists in the user search list.');
      await lifecycleRun('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...userKeychains, keychain]);
      const valid = await lifecycleRun('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', keychain]);
      const matching = parseDeveloperIdIdentities(valid.stdout).some(({ teamId }) => teamId === configuration.teamId)
        ? ''
        : (await lifecycleRun('/usr/bin/security', ['find-identity', '-p', 'codesigning', keychain])).stdout;
      const identity = selectDeveloperIdIdentity(valid.stdout, configuration.teamId, matching);
      return await work({ keychain, identity, signal });
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      try { await cleanup(); }
      catch (cleanupFailure) {
        if (primaryError) throw new AggregateError([primaryError, cleanupFailure], 'Signing failed and its temporary keychain cleanup also failed.');
        throw cleanupFailure;
      }
    }
  }, { label: 'macOS keychain signing session' });
}

/**
 * Picks the single valid Developer ID Application identity for `expectedTeamId` from
 * `security find-identity -v` output.
 */
export function selectDeveloperIdIdentity(validOutput, expectedTeamId, matchingOutput = '') {
  const valid = parseDeveloperIdIdentities(validOutput);
  const forTeam = valid.filter((identity) => identity.teamId === expectedTeamId);
  if (forTeam.length === 1) return forTeam[0];
  if (forTeam.length > 1) {
    throw new Error(`CSC_LINK holds ${forTeam.length} valid Developer ID Application identities for Team ${expectedTeamId}; signing needs exactly one.`);
  }
  const otherTeams = [...new Set(valid.concat(parseDeveloperIdIdentities(matchingOutput)).map((identity) => identity.teamId))];
  if (otherTeams.length > 0 && !otherTeams.includes(expectedTeamId)) {
    throw new Error(`CSC_LINK holds a Developer ID Application identity for Team ${otherTeams.join(', ')}, but APPLE_TEAM_ID is ${expectedTeamId}.`);
  }
  const detail = matchingOutput.trim();
  throw new Error(
    `No valid Developer ID Application identity found for Team ${expectedTeamId}${detail ? `:\n${detail}` : '.'}`,
  );
}

function parseDeveloperIdIdentities(output) {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(Developer ID Application: .+ \(([A-Z0-9]{10})\))"/u.exec(line);
    return match ? [{ sha1: match[1], name: match[2], teamId: match[3] }] : [];
  });
}

function parseUserKeychainList(output) {
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const result = lines.map((line) => {
    if (!line.startsWith('"') || !line.endsWith('"')) throw new Error('security list-keychains returned an unexpected entry.');
    try { return JSON.parse(line); } catch (error) { throw new Error('security list-keychains returned an invalid quoted path.', { cause: error }); }
  });
  if (new Set(result).size !== result.length || result.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry))) {
    throw new Error('security list-keychains returned duplicate or non-absolute entries.');
  }
  return result;
}

export function signedBuilderEnvironment(base, { keychain, identity, sourceRoot }) {
  return {
    ...base,
    CSC_KEYCHAIN: keychain,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    XR_MAC_SIGNING_IDENTITY_SHA1: identity.sha1,
    XR_MAC_SIGNING_SOURCE_ROOT: sourceRoot,
  };
}

export async function signStagedMacRuntimes({ appPath, sourceBin, identitySha1, keychain }, dependencies = {}) {
  const run = dependencies.run ?? runCaptured;
  const bin = path.join(appPath, 'Contents/Resources/bin');
  const [dependencyManifest, sourceDependencyManifest] = await Promise.all([
    readJson(path.join(bin, 'runtime-dependencies.json')),
    readJson(path.join(sourceBin, 'runtime-dependencies.json')),
  ]);
  if (JSON.stringify(dependencyManifest) !== JSON.stringify(sourceDependencyManifest)
    || !await verifyRuntimeDependencyInstallation(bin, dependencyManifest)
    || !await verifyRuntimeDependencyInstallation(sourceBin, sourceDependencyManifest)) {
    throw new Error('Staged runtime dependencies do not match the pinned runtime installation.');
  }
  await repairPythonFramework(path.join(bin, 'yt-dlp/_internal/Python.framework'));
  const denoPath = path.join(bin, dependencyManifest.executables.deno);
  const codeFiles = (await listMachOFiles(bin)).filter((file) => file !== denoPath);
  const signArgs = (target) => ['--force', '--sign', identitySha1, '--keychain', keychain, '--options', 'runtime', '--timestamp', target];
  await mapConcurrent(codeFiles, RUNTIME_SIGNING_CONCURRENCY, (file) => run('/usr/bin/codesign', signArgs(file)));
  await run('/usr/bin/codesign', signArgs(path.join(bin, 'yt-dlp/_internal/Python.framework')));
}

/** Checks the Developer ID signature of every runtime Mach-O file and the Python framework. */
export async function verifySignedRuntimeFiles(bin, expectedTeamId, dependencies = {}) {
  const run = dependencies.run ?? runCaptured;
  const files = [...await listMachOFiles(bin), path.join(bin, 'yt-dlp/_internal/Python.framework')];
  const signatures = await mapConcurrent(files, dependencies.concurrency ?? 1, async (file) => {
    const relative = bundlePath(bin, file);
    await run('/usr/bin/codesign', ['--verify', '--strict', file]);
    const metadata = parseCodeSignature((await run('/usr/bin/codesign', ['-dv', '--verbose=4', file])).stderr);
    assertDeveloperIdSignature(metadata, relative === 'deno' ? DENO_TEAM_ID : expectedTeamId, relative);
    return metadata;
  });
  return Object.fromEntries(files.map((file, index) => [bundlePath(bin, file), signatures[index]]));
}

export async function verifyDeveloperIdApplication(appPath, expectedTeamId, dependencies = {}) {
  const run = dependencies.run ?? runCaptured;
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]);
  const signature = parseCodeSignature((await run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath])).stderr);
  assertDeveloperIdSignature(signature, expectedTeamId, path.basename(appPath));
  await assertExactElectronEntitlements(appPath, run);
  const runtime = await verifySignedRuntimeFiles(path.join(appPath, 'Contents/Resources/bin'), expectedTeamId, { run });
  return { signature, runtime };
}

async function assertExactElectronEntitlements(target, run) {
  const result = await run('/usr/bin/codesign', ['-d', '--entitlements', ':-', target]);
  const output = `${result.stdout}\n${result.stderr}`;
  const start = output.indexOf('<?xml');
  const fallback = output.indexOf('<plist');
  const document = plist.parse(output.slice(start >= 0 ? start : fallback));
  if (JSON.stringify(document) !== JSON.stringify({ 'com.apple.security.cs.allow-jit': true })) {
    throw new Error(`Signed Electron code has unexpected entitlements: ${target}.`);
  }
}

/** Gatekeeper source that `spctl --assess --type open` reports for a notarized Developer ID DMG. */
export const NOTARIZED_DEVELOPER_ID_SOURCE = 'Notarized Developer ID';

export async function verifyDeveloperIdDiskImage(dmgPath, expectedTeamId, dependencies = {}) {
  const run = dependencies.run ?? runCaptured;
  if (!dependencies.stapleValidated) await run('/usr/bin/xcrun', ['stapler', 'validate', '-v', dmgPath]);
  await run('/usr/bin/codesign', ['--verify', '--strict', dmgPath]);
  const signature = parseCodeSignature((await run('/usr/bin/codesign', ['-dv', '--verbose=4', dmgPath])).stderr);
  if (signature.teamId !== expectedTeamId || !signature.authorities.some((value) => value.startsWith('Developer ID Application:'))
    || !signature.secureTimestamp) throw new Error('DMG does not have the expected timestamped Developer ID Application signature.');
  const assessment = await run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', dmgPath]);
  const output = `${assessment.stdout ?? ''}${assessment.stderr ?? ''}`.split(dmgPath).join(path.basename(dmgPath)).trim();
  const source = output.split(/\r?\n/u).find((line) => line.startsWith('source='))?.slice('source='.length) ?? null;
  if (source !== NOTARIZED_DEVELOPER_ID_SOURCE) throw new Error(`DMG Gatekeeper source is ${source ?? 'missing'}, not ${NOTARIZED_DEVELOPER_ID_SOURCE}.`);
  return { signature, gatekeeper: { source, output } };
}

/**
 * Notarizes and staples one signed artifact (`kind`: `'app'` or `'dmg'`). An App is zipped into a
 * temporary archive for upload and deleted immediately after submission; a DMG is uploaded as
 * itself.
 */
export async function notarizeAndStaple({ kind, artifactPath, credentials, evidenceDirectory }, dependencies = {}) {
  if (!['app', 'dmg'].includes(kind)) throw new Error(`Unsupported notarization kind ${kind}.`);
  const baseRun = dependencies.run ?? runCaptured;
  const run = (command, args) => baseRun(command, args, { signal: dependencies.signal });
  await mkdir(evidenceDirectory, { recursive: true });
  const artifactIdentity = await describeArtifact(artifactPath);
  const auth = ['--key', credentials.apiKeyPath, '--key-id', credentials.keyId, '--issuer', credentials.issuer];
  let submitted;
  if (kind === 'app') {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'xr-notary-upload-'));
    try {
      const uploadPath = path.join(tempDir, 'upload.zip');
      await run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', artifactPath, uploadPath]);
      submitted = parseJsonOutput(await run('/usr/bin/xcrun', ['notarytool', 'submit', uploadPath, ...auth, '--output-format', 'json']), 'notarytool submit');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  } else {
    submitted = parseJsonOutput(await run('/usr/bin/xcrun', ['notarytool', 'submit', artifactPath, ...auth, '--output-format', 'json']), 'notarytool submit');
  }
  if (typeof submitted.id !== 'string' || !/^[0-9a-f-]{36}$/iu.test(submitted.id)) {
    throw new Error('notarytool submit did not return a valid submission ID.');
  }
  const submissionId = submitted.id;
  const waited = parseJsonOutput(await run('/usr/bin/xcrun', ['notarytool', 'wait', submissionId, ...auth, '--timeout', '30m', '--output-format', 'json']), 'notarytool wait');
  const logPath = path.join(evidenceDirectory, `${kind}-${submissionId}-notary-log.json`);
  await run('/usr/bin/xcrun', ['notarytool', 'log', submissionId, ...auth, logPath]);
  const log = await readJson(logPath);
  const issueCount = log.issues === null ? 0 : (Array.isArray(log.issues) ? log.issues.length : null);
  if (waited.id !== submissionId || waited.status !== 'Accepted' || log.jobId?.toLowerCase() !== submissionId.toLowerCase()
    || log.status !== 'Accepted' || issueCount !== 0
    || (kind === 'dmg' && log.sha256?.toLowerCase() !== artifactIdentity.sha256)) {
    throw new Error(`${kind} notarization did not produce an Accepted, issue-free log for submission ${submissionId}.`);
  }
  await run('/usr/bin/xcrun', ['stapler', 'staple', '-v', artifactPath]);
  await run('/usr/bin/xcrun', ['stapler', 'validate', '-v', artifactPath]);
  return {
    kind,
    teamId: credentials.teamId,
    submissionId,
    status: 'Accepted',
    issues: 0,
    logSha256: await fileSha256(logPath),
    stapled: await describeArtifact(artifactPath),
    stapleValidated: true,
  };
}

export async function validateNotarizedApplication(appPath, dependencies = {}) {
  const run = dependencies.run ?? runCaptured;
  if (!dependencies.stapleValidated) await run('/usr/bin/xcrun', ['stapler', 'validate', '-v', appPath]);
  await run('/usr/bin/syspolicy_check', ['distribution', appPath]);
  await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', appPath]);
}

export function parseCodeSignature(output) {
  const value = (key) => output.split(/\r?\n/u).find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? null;
  const authorities = output.split(/\r?\n/u).filter((line) => line.startsWith('Authority=')).map((line) => line.slice('Authority='.length));
  const flags = value('CodeDirectory') ?? output.split(/\r?\n/u).find((line) => line.includes(' flags=')) ?? '';
  return {
    teamId: value('TeamIdentifier'),
    cdHash: value('CDHash'),
    identifier: value('Identifier'),
    authorities,
    hardenedRuntime: flags.includes('runtime') || value('Runtime Version') !== null,
    secureTimestamp: value('Timestamp') !== null,
  };
}

function assertDeveloperIdSignature(metadata, expectedTeamId, label) {
  if (metadata.teamId !== expectedTeamId || !metadata.authorities.some((authority) => authority.startsWith('Developer ID Application:'))
    || !metadata.hardenedRuntime || !metadata.secureTimestamp) {
    throw new Error(`${label} is not signed by the expected Developer ID Team with hardened runtime and a secure timestamp.`);
  }
}

async function repairPythonFramework(framework) {
  const version = '3.14';
  const versions = path.join(framework, 'Versions');
  const versionDirectory = path.join(versions, version);
  await stat(path.join(versionDirectory, 'Python'));
  await stat(path.join(versionDirectory, 'Resources/Info.plist'));
  await rm(path.join(framework, 'Python'), { recursive: true, force: true });
  await rm(path.join(framework, 'Resources'), { recursive: true, force: true });
  await rm(path.join(versions, 'Current'), { recursive: true, force: true });
  await symlink(version, path.join(versions, 'Current'));
  await symlink('Versions/Current/Python', path.join(framework, 'Python'));
  await symlink('Versions/Current/Resources', path.join(framework, 'Resources'));
}

async function listMachOFiles(root) {
  const files = await walk(root);
  const result = [];
  for (const file of files) {
    const info = await lstat(file);
    if (!info.isFile()) continue;
    const handle = await open(file, 'r');
    try {
      const header = Buffer.alloc(8);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (isMachO(header.subarray(0, bytesRead))) result.push(file);
    } finally { await handle.close(); }
  }
  return result;
}

function isMachO(buffer) {
  if (buffer.length < 4) return false;
  const little = buffer.readUInt32LE(0);
  const big = buffer.readUInt32BE(0);
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(little)
    || [0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca].includes(big);
}

async function inventoryTree(root) {
  const entries = [];
  for (const absolute of await walk(root, true)) {
    const relative = bundlePath(root, absolute);
    if (!relative) continue;
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) entries.push({ path: relative, type: 'symlink', target: await readlink(absolute) });
    else if (info.isFile()) entries.push({ path: relative, type: 'file', mode: info.mode & 0o777, ...await describeFile(absolute) });
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

function bundlePath(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

async function walk(root, includeSymlinks = false) {
  const result = [];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() || (includeSymlinks && entry.isSymbolicLink())) result.push(absolute);
    }
  };
  await visit(root);
  return result;
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  let failure = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const index = next++;
      try { results[index] = await worker(items[index], index); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure.error;
  return results;
}

async function resolveProtectedCredential(root, relative, name, dependencies) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/u).includes('..')) throw new Error(`${name} must be a path relative to --mac-signing-root.`);
  const resolved = await dependencies.real(path.resolve(root, relative));
  assertInside(root, resolved, name);
  assertProtectedFile(await dependencies.inspect(resolved), name);
  return resolved;
}

function assertInside(root, target, label) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${label} must remain inside --mac-signing-root.`);
}

function assertProtectedFile(info, label) {
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error(`${label} must be a regular file readable only by its owner.`);
}

function decodeEnvironmentValue(value, line) {
  if (!value) return '';
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    if (value.at(-1) !== quote) throw new Error(`Signing environment line ${line} has an unterminated quoted value.`);
    const body = value.slice(1, -1);
    return quote === '"' ? body.replaceAll('\\n', '\n').replaceAll('\\"', '"').replaceAll('\\\\', '\\') : body;
  }
  if (/\s#/u.test(value)) return value.slice(0, value.indexOf(' #')).trimEnd();
  return value;
}

function parseJsonOutput(result, label) {
  try { return JSON.parse(result.stdout.trim()); } catch (error) { throw new Error(`${label} did not return valid JSON.`, { cause: error }); }
}

async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')); }
async function describeFile(file) { const info = await stat(file); return { bytes: info.size, sha256: await fileSha256(file) }; }
export async function describeArtifact(target) {
  const info = await lstat(target);
  if (info.isFile()) return describeFile(target);
  if (!info.isDirectory()) throw new Error(`Cannot describe notarized artifact ${target}.`);
  const inventory = await inventoryTree(target);
  return {
    bytes: inventory.reduce((total, entry) => total + (entry.type === 'file' ? entry.bytes : 0), 0),
    sha256: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
  };
}
