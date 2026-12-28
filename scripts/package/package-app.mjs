#!/usr/bin/env node
import { extractFile } from '@electron/asar';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { assertBuildEnvironment } from './build-doctor.mjs';
import { fileSha256 } from '../lib/file-ops.mjs';
import { npmExecPath } from '../lib/node-runtime.mjs';
import { probePhysicalHost } from '../lib/physical-host.mjs';
import { withPidLock } from '../lib/pid-lock.mjs';
import { verifyRuntimeDependencyInstallation } from '../runtime/runtime-dependencies.mjs';
import {
  DEVELOPER_ID_POLICY, describeArtifact, loadMacSigningConfiguration, notarizeAndStaple,
  runCaptured, signedBuilderEnvironment, validateNotarizedApplication, verifyDeveloperIdApplication, verifyDeveloperIdDiskImage,
  withTemporarySigningKeychain,
} from './mac-signing.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const productionUpdateRepository = 'derektu/xr-collector';

export function parsePackageArguments(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--target') result.target = argv[++index];
    else if (argv[index] === '--validation-version') result.validationVersion = argv[++index];
    else if (argv[index] === '--validation-app-id') result.validationAppId = argv[++index];
    else if (argv[index] === '--validation-product-name') result.validationProductName = argv[++index];
    else if (argv[index] === '--validation-update-repository') result.validationUpdateRepository = argv[++index];
    else if (argv[index] === '--mac-signing-mode') result.macSigningMode = argv[++index];
    else if (argv[index] === '--mac-signing-env') result.macSigningEnv = argv[++index];
    else if (argv[index] === '--mac-signing-root') result.macSigningRoot = argv[++index];
    else throw new Error(`Unknown packaging argument ${argv[index]}.`);
  }
  if (!['darwin-arm64', 'win32-x64'].includes(result.target)) throw new Error(`Unsupported packaging target ${result.target ?? 'missing'}; use darwin-arm64 or win32-x64.`);
  const signingOptions = [result.macSigningMode, result.macSigningEnv, result.macSigningRoot];
  if (signingOptions.some(Boolean)) {
    if (!signingOptions.every(Boolean) || result.macSigningMode !== DEVELOPER_ID_POLICY || result.target !== 'darwin-arm64') {
      throw new Error(`Developer ID signing requires Mac target plus --mac-signing-mode ${DEVELOPER_ID_POLICY}, --mac-signing-env, and --mac-signing-root.`);
    }
  }
  const validationIdentity = [result.validationVersion, result.validationAppId, result.validationProductName];
  if (validationIdentity.some(Boolean) || result.validationUpdateRepository) {
    if (!validationIdentity.every(Boolean) || process.env.XR_COLLECTOR_VALIDATION_BUILD !== '1') throw new Error('Validation identity requires all validation options and XR_COLLECTOR_VALIDATION_BUILD=1.');
    result.validationUpdateRepository ??= productionUpdateRepository;
    if (!/^\d+\.\d+\.\d+$/u.test(result.validationVersion)
      || !/^com\.xrcollector\.verify[\w.-]+$/u.test(result.validationAppId)
      || !/^XR Update Verify [\w .-]+$/u.test(result.validationProductName)
      || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(result.validationUpdateRepository)) {
      throw new Error('Validation version, app id, product name or update repository is invalid.');
    }
  }
  return result;
}

async function runStep(label, work, log) {
  const startedAt = Date.now();
  log(`[package] ${label}...`);
  const result = await work();
  log(`[package] ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  return result;
}

/** Builds, signs, verifies and writes the artifact manifest for one target's package. */
export async function packageApplication(options, dependencies = {}) {
  const run = dependencies.run ?? runCommand;
  const log = dependencies.log ?? console.log;
  const probeHost = dependencies.probePhysicalHost ?? (() => probePhysicalHost({ run: runForOutput }));
  const ownCheckout = dependencies.withPackageCheckoutLock ?? withPackageCheckoutLock;
  const outputDir = dependencies.outputDir ?? path.join(projectRoot, 'release');
  return ownCheckout(path.join(projectRoot, '.local/package-app.lock'), async ({ signal }) => {
    const lifecycleRun = (command, args, runOptions = {}) => run(command, args, { ...runOptions, signal });
    const verifyRun = (command, args) => (dependencies.runCaptured ?? runCaptured)(command, args, { signal });
    const { commit } = await (dependencies.readPackagingGitIdentity ?? readPackagingGitIdentity)(projectRoot);
    const signingConfiguration = options.macSigningMode
      ? await (dependencies.loadMacSigningConfiguration ?? loadMacSigningConfiguration)({ environmentFile: options.macSigningEnv, pathRoot: options.macSigningRoot })
      : null;
    const build = async (signingContext = null) => {
      const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
      const version = options.validationVersion ?? packageJson.version;
      const npmCli = npmCliPath();
      const electronBuilderCli = path.join(projectRoot, 'node_modules/electron-builder/cli.js');
      await stat(npmCli);
      await stat(electronBuilderCli);
      await (dependencies.assertBuildEnvironment ?? assertBuildEnvironment)({ target: options.target });
      const targetArg = options.target === 'darwin-arm64' ? 'mac' : 'win';
      await runStep('install runtimes from cache', () => lifecycleRun(process.execPath, [
        path.join(projectRoot, 'scripts/runtime/prepare-runtime.mjs'), targetArg, '--cache-only']), log);
      await runStep('build application', () => lifecycleRun(process.execPath, [npmCli, 'run', 'build'],
        { environment: { ...packageChildEnvironment(), ...validationBuildEnvironment(options) } }), log);
      await lifecycleRun(process.execPath, [path.join(projectRoot, 'scripts/package/write-build-info.mjs'), '--kind', 'packaged', '--target', options.target,
        ...(options.validationVersion ? ['--version-override', options.validationVersion] : [])]);
      await (dependencies.stageBuildInfoSidecar ?? stageBuildInfoSidecar)(projectRoot);
      await (dependencies.clearPreviousArtifactSet ?? clearPreviousArtifactSet)(outputDir, [
        expectedArtifactPrefix(version, options.target),
        `XR-Collector-${version}-${options.target}`,
        updateFeedName(options.target),
      ]);
      const signed = signingConfiguration !== null;
      const commonBuilderArgs = [...(signed ? ['--config', 'electron-builder.signed.yml'] : []),
        ...validationBuilderArguments(options), '--publish', 'never'];
      const builderEnvironment = signedBuilderEnvironmentForPackage(signingConfiguration, signingContext);
      let signingReceipt = null;
      let verifiedAppIdentity = null;
      if (signed) {
        const identityOverride = signedBuilderIdentityOverride(signingContext.identity);
        const firstArgs = [...commonBuilderArgs, '--mac', '--dir', identityOverride];
        await runStep('pack and sign App', () => lifecycleRun(process.execPath, [electronBuilderCli, ...firstArgs], { environment: builderEnvironment }), log);
        const productName = options.validationProductName ?? 'XR Collector';
        const appPath = path.join(outputDir, 'mac-arm64', `${productName}.app`);
        const verifyApp = dependencies.verifyDeveloperIdApplication ?? verifyDeveloperIdApplication;
        const validateNotarized = dependencies.validateNotarizedApplication ?? validateNotarizedApplication;
        const notarize = dependencies.notarizeAndStaple ?? notarizeAndStaple;
        await verifyApp(appPath, signingConfiguration.teamId, { run: verifyRun });
        const evidenceDirectory = path.join(projectRoot, '.local/notary', version);
        const app = await runStep('notarize App', () => notarize({
          kind: 'app', artifactPath: appPath, credentials: signingConfiguration.notary, evidenceDirectory,
        }, { signal }), log);
        signal.throwIfAborted();
        await verifyApp(appPath, signingConfiguration.teamId, { run: verifyRun });
        await validateNotarized(appPath, { run: verifyRun, stapleValidated: app.stapleValidated });
        const installerArgs = [...commonBuilderArgs, '--mac', 'dmg', 'zip', '--prepackaged', appPath, identityOverride];
        await runStep('package DMG and ZIP', () => lifecycleRun(process.execPath, [electronBuilderCli, ...installerArgs], { environment: builderEnvironment }), log);
        const dmgPath = await findUniqueArtifact(outputDir, expectedArtifactPrefix(version, options.target), '.dmg');
        const zipPath = await findUniqueArtifact(outputDir, expectedArtifactPrefix(version, options.target), '.zip');
        const dmg = await runStep('notarize DMG', () => notarize({
          kind: 'dmg', artifactPath: dmgPath, credentials: signingConfiguration.notary, evidenceDirectory,
        }, { signal }), log);
        signal.throwIfAborted();
        const dmgCheck = await (dependencies.verifyDeveloperIdDiskImage ?? verifyDeveloperIdDiskImage)(dmgPath, signingConfiguration.teamId, { run: verifyRun, stapleValidated: dmg.stapleValidated });
        log(`DMG Gatekeeper assessment (spctl --type open): source=${dmgCheck.gatekeeper.source}`);
        const appGate = { run: verifyRun, expectedAppIdentity: app.stapled, verifyDeveloperId: false };
        await (dependencies.verifySignedMacDmgContents ?? verifySignedMacDmgContents)(dmgPath, productName, signingConfiguration.teamId, appGate);
        await (dependencies.verifySignedMacZip ?? verifySignedMacZip)(zipPath, productName, signingConfiguration.teamId, appGate);
        verifiedAppIdentity = app.stapled;
        signingReceipt = {
          policy: DEVELOPER_ID_POLICY,
          credentialDiscovery: false,
          teamId: signingConfiguration.teamId,
          identity: { sha1: signingContext.identity.sha1, name: signingContext.identity.name },
          actualVerification: { kind: 'developer-id-notarized', app, dmg, gatekeeperDownload: 'pending-clean-browser-acceptance' },
        };
      } else {
        const builderArgs = [...commonBuilderArgs, options.target === 'darwin-arm64' ? '--mac' : '--win'];
        if (options.target === 'win32-x64') builderArgs.push('--x64');
        await runStep('electron-builder package', () => lifecycleRun(process.execPath, [electronBuilderCli, ...builderArgs], { environment: packageChildEnvironment() }), log);
      }
      const expected = { commit, version, target: options.target,
        ...(options.validationProductName ? { productName: options.validationProductName, appId: options.validationAppId } : {}),
        updateRepository: options.validationUpdateRepository ?? productionUpdateRepository };
      const verified = await runStep('verify packaged App', () => verifyPackagedApplication({ outputDir, ...expected,
        signingPolicy: signingReceipt?.policy, verifiedAppIdentity }, { run: verifyRun }), log);
      const artifacts = await findReleaseArtifacts(outputDir, expected, signingReceipt?.policy);
      const host = await probeHost();
      const toolVersions = {
        node: process.version,
        npm: (await capture(process.execPath, [npmCli, '--version'])).trim(),
        electron: packageJson.devDependencies.electron,
        electronBuilder: (await capture(process.execPath, [electronBuilderCli, '--version'])).trim(),
      };
      return writeArtifactHandoff({ outputDir, ...expected, buildInfo: verified.buildInfo, artifacts, host,
        toolVersions, runtimeIdentity: {
          dependencies: verified.dependencyManifest,
          searchLexicon: verified.lexiconManifest,
        },
        signing: signingReceipt ?? (options.target === 'darwin-arm64'
          ? { policy: 'ad-hoc', credentialDiscovery: false, actualVerification: { kind: 'codesign-deep-strict', notarization: 'not-requested', gatekeeperDownload: 'not-trusted' } }
          : { policy: 'unsigned', credentialDiscovery: false, actualVerification: 'pending-native-package-check' }),
      });
    };
    if (!signingConfiguration) return build();
    return (dependencies.withTemporarySigningKeychain ?? withTemporarySigningKeychain)(signingConfiguration, build, { signal });
  });
}

function signedBuilderEnvironmentForPackage(configuration, context) {
  if (!configuration) return undefined;
  return signedBuilderEnvironment(packageChildEnvironment(), {
    keychain: context.keychain,
    identity: context.identity,
    teamId: configuration.teamId,
    sourceRoot: projectRoot,
  });
}

export function signedBuilderIdentityOverride(identity) {
  if (!/^[0-9a-f]{40}$/iu.test(identity?.sha1 ?? '')) throw new Error('Signed Mac builder identity requires the selected certificate SHA-1.');
  return `--config.mac.identity=${identity.sha1}`;
}

/**
 * Stages an exact sidecar copy outside electron-builder's ASAR file set. Using the ASAR source
 * itself as `extraResources.from` makes electron-builder exclude that source from app.asar.
 */
export async function stageBuildInfoSidecar(root = projectRoot) {
  const source = path.join(root, 'dist/node/build-info.json');
  const destination = path.join(root, '.local/package-resources/build-info.json');
  const bytes = await readFile(source);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  if (!Buffer.from(await readFile(destination)).equals(bytes)) throw new Error('Staged BuildInfo sidecar differs from the ASAR source.');
  return { source, destination, bytes };
}

/**
 * electron-builder overrides that give a validation package its own version, appId and product
 * name, so Electron derives a separate userData folder from the product name, and its own update
 * repository in app-update.yml. The appId also goes into package metadata, where the App reads it.
 */
export function validationBuilderArguments(options) {
  if (!options.validationVersion) return [];
  const [owner, repo] = (options.validationUpdateRepository ?? productionUpdateRepository).split('/');
  return [`--config.extraMetadata.version=${options.validationVersion}`,
    `--config.extraMetadata.productName=${options.validationProductName}`,
    `--config.extraMetadata.xrCollectorAppId=${options.validationAppId}`,
    `--config.appId=${options.validationAppId}`, `--config.productName=${options.validationProductName}`,
    `--config.publish.owner=${owner}`, `--config.publish.repo=${repo}`];
}

/** Environment for `npm run build` that gives a validation package's browser extension the validation version. */
export function validationBuildEnvironment(options) {
  return options.validationVersion ? { XR_COLLECTOR_EXTENSION_VERSION: options.validationVersion } : {};
}

export async function readPackagingGitIdentity(root, sourceEnvironment = process.env) {
  const environment = packageChildEnvironment(sourceEnvironment);
  const topLevel = (await capture('git', ['rev-parse', '--show-toplevel'], { cwd: root, environment })).trim();
  if (!samePath(await realpath(topLevel), await realpath(root))) throw new Error('Packaging Git identity does not belong to this checkout.');
  const status = (await capture('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: root, environment })).trim();
  if (status) throw new Error('Packaging requires a clean Git checkout; no runtime or build step was started.');
  const commit = (await capture('git', ['rev-parse', 'HEAD'], { cwd: root, environment })).trim();
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error('Packaging requires a full Git commit identity.');
  return { commit };
}

/**
 * Reads back the packaged App's metadata, BuildInfo, runtimes and resources. An ad-hoc App gets its
 * bundle signature checked here. A Developer ID App must be byte-identical to `verifiedAppIdentity`,
 * the stapled App that already passed the Developer ID, runtime signature and notarization gates,
 * so those gates are not repeated.
 *
 * @param {{ outputDir: string, commit: string, version: string, target: string, productName?: string, appId?: string, updateRepository?: string, signingPolicy?: string, verifiedAppIdentity?: unknown }} expected
 */
export async function verifyPackagedApplication({ outputDir, commit, version, target, productName = 'XR Collector', appId = 'com.moneydj.xrcollector', updateRepository = productionUpdateRepository, signingPolicy, verifiedAppIdentity }, dependencies = {}) {
  const appPath = target === 'darwin-arm64' ? path.join(outputDir, 'mac-arm64', `${productName}.app`) : null;
  const resources = appPath
    ? path.join(appPath, 'Contents/Resources')
    : path.join(outputDir, 'win-unpacked/resources');
  if (appPath) {
    if (signingPolicy === DEVELOPER_ID_POLICY) {
      const actual = await (dependencies.describeArtifact ?? describeArtifact)(appPath);
      if (!verifiedAppIdentity || JSON.stringify(actual) !== JSON.stringify(verifiedAppIdentity)) throw new Error('Packaged App differs from the verified stapled App.');
    } else await (dependencies.verifyMacBundle ?? verifyMacBundleSignature)(appPath, dependencies.run);
  }
  const asarPath = path.join(resources, 'app.asar');
  const packageMetadata = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8'));
  assertPackagedProductMetadata(packageMetadata, productName, appId);
  assertPackagedUpdateConfig(parseYaml(await readFile(path.join(resources, 'app-update.yml'), 'utf8')), updateRepository);
  const buildInfo = JSON.parse(extractFile(asarPath, path.join('dist', 'node', 'build-info.json')).toString('utf8'));
  const sidecarBuildInfo = JSON.parse(await readFile(path.join(resources, 'build-info.json'), 'utf8'));
  if (JSON.stringify(sidecarBuildInfo) !== JSON.stringify(buildInfo)) throw new Error('Packaged BuildInfo sidecar differs from app.asar.');
  const required = { schemaVersion: 1, kind: 'packaged', version, commit, target, sourceDirty: false };
  for (const [key, value] of Object.entries(required)) if (buildInfo[key] !== value) throw new Error(`Packaged BuildInfo ${key} does not match the packaging request.`);
  if (typeof buildInfo.buildId !== 'string' || !buildInfo.buildId || !Number.isFinite(Date.parse(buildInfo.builtAt))) throw new Error('Packaged BuildInfo identity is incomplete.');
  const bin = path.join(resources, 'bin');
  const dependencyManifest = JSON.parse(await readFile(path.join(bin, 'runtime-dependencies.json'), 'utf8'));
  if (signingPolicy === DEVELOPER_ID_POLICY) {
    const trustedDependencies = JSON.parse(await readFile(path.join(projectRoot, 'resources/bin/mac/runtime-dependencies.json'), 'utf8'));
    if (dependencyManifest.target !== target || JSON.stringify(dependencyManifest) !== JSON.stringify(trustedDependencies)) throw new Error('Signed package raw runtime producer identity is invalid.');
  } else if (dependencyManifest.target !== target || !await verifyRuntimeDependencyInstallation(bin, dependencyManifest)) throw new Error('Packaged yt-dlp/Deno inventory is invalid.');
  const lexiconDirectory = path.join(resources, 'search');
  const lexiconManifest = JSON.parse(await readFile(path.join(lexiconDirectory, 'coct-main.json'), 'utf8'));
  const trustedLexiconManifest = dependencies.trustedLexiconManifest
    ?? JSON.parse(await readFile(path.join(projectRoot, 'resources/search/coct-main.json'), 'utf8'));
  if (JSON.stringify(lexiconManifest) !== JSON.stringify(trustedLexiconManifest)) throw new Error('Packaged search lexicon manifest does not match the source resource identity.');
  const lexicon = path.join(lexiconDirectory, lexiconManifest.output?.file ?? '');
  if ((await stat(lexicon)).size !== lexiconManifest.output?.bytes || await fileSha256(lexicon) !== lexiconManifest.output?.sha256) {
    throw new Error('Packaged search lexicon bytes do not match its manifest.');
  }
  const sourceSearchDirectory = dependencies.sourceSearchDirectory ?? path.join(projectRoot, 'resources/search');
  for (const name of ['char-variants.txt', 'aliases.txt', 'domain-terms.txt']) {
    const packagedFile = path.join(lexiconDirectory, name);
    const sourceFile = path.join(sourceSearchDirectory, name);
    if ((await stat(packagedFile)).size !== (await stat(sourceFile)).size || await fileSha256(packagedFile) !== await fileSha256(sourceFile)) {
      throw new Error(`Packaged search resource ${name} does not match the source artifact.`);
    }
  }
  const packagedSkill = path.join(resources, 'skills/xr-collector-agent/SKILL.md');
  const sourceSkill = dependencies.sourceSkillPath ?? path.join(projectRoot, 'skills/xr-collector-agent/SKILL.md');
  if ((await stat(packagedSkill)).size !== (await stat(sourceSkill)).size || await fileSha256(packagedSkill) !== await fileSha256(sourceSkill)) {
    throw new Error('Packaged Agent Skill does not match the source artifact.');
  }
  return { resources, buildInfo, packageMetadata, dependencyManifest, lexiconManifest };
}

export async function verifyMacBundleSignature(appPath, run = runVerificationCommand) {
  try {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]);
  } catch (error) {
    throw new Error(`Packaged macOS application has an invalid signature or sealed resource inventory: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

export async function verifySignedMacZip(zipPath, productName, expectedTeamId, dependencies = {}) {
  const temporary = await (dependencies.mkdtemp ?? mkdtemp)(path.join(tmpdir(), 'xr-signed-zip-'));
  const run = dependencies.run ?? runVerificationCommand;
  try {
    await run('/usr/bin/ditto', ['-x', '-k', zipPath, temporary]);
    const appPath = await requireOnlyExpectedApplication(temporary, productName);
    return await verifyStapledAppInArtifact(appPath, 'ZIP', expectedTeamId, { ...dependencies, run });
  } finally { await (dependencies.rm ?? rm)(temporary, { recursive: true, force: true }); }
}

export async function verifySignedMacDmgContents(dmgPath, productName, expectedTeamId, dependencies = {}) {
  const temporary = await (dependencies.mkdtemp ?? mkdtemp)(path.join(tmpdir(), 'xr-signed-dmg-'));
  const mount = path.join(temporary, 'mount');
  const run = dependencies.run ?? runVerificationCommand;
  let mounted = false;
  let primaryError;
  try {
    await mkdir(mount);
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmgPath]);
    mounted = true;
    const appPath = await requireOnlyExpectedApplication(mount, productName);
    return await verifyStapledAppInArtifact(appPath, 'DMG', expectedTeamId, { ...dependencies, run });
  } catch (error) { primaryError = error; throw error; }
  finally {
    let detachError;
    if (mounted) {
      try { await run('/usr/bin/hdiutil', ['detach', mount]); mounted = false; }
      catch (error) {
        try { await run('/usr/bin/hdiutil', ['detach', '-force', mount]); mounted = false; }
        catch (forceError) { detachError = new AggregateError([error, forceError], `Unable to detach the owned read-only DMG mount ${mount}.`); }
      }
    }
    if (!mounted) await (dependencies.rm ?? rm)(temporary, { recursive: true, force: true });
    if (detachError) throw primaryError ? new AggregateError([primaryError, detachError], 'DMG verification and mount cleanup both failed.') : detachError;
  }
}

async function verifyStapledAppInArtifact(appPath, container, expectedTeamId, dependencies) {
  const { run } = dependencies;
  const appIdentity = await (dependencies.describeArtifact ?? describeArtifact)(appPath);
  if (dependencies.expectedAppIdentity && JSON.stringify(appIdentity) !== JSON.stringify(dependencies.expectedAppIdentity)) {
    throw new Error(`The App inside the ${container} differs from the stapled App.`);
  }
  if (dependencies.verifyDeveloperId !== false) await (dependencies.verifyDeveloperIdApplication ?? verifyDeveloperIdApplication)(appPath, expectedTeamId, { run });
  await (dependencies.validateNotarizedApplication ?? validateNotarizedApplication)(appPath, { run });
  return { appIdentity };
}

async function requireOnlyExpectedApplication(directory, productName) {
  const apps = (await readdir(directory)).filter((name) => name.endsWith('.app'));
  const expected = `${productName}.app`;
  if (apps.length !== 1 || apps[0] !== expected) throw new Error(`Signed artifact must contain exactly ${expected}.`);
  return path.join(directory, expected);
}

export function assertPackagedProductMetadata(metadata, productName, appId = 'com.moneydj.xrcollector') {
  if (metadata?.name !== 'xr-collector') throw new Error('Packaged application name is not XR Collector.');
  if (productName === 'XR Collector') {
    if (metadata.productName !== undefined && metadata.productName !== productName) throw new Error('Packaged productName does not match the packaging request.');
    if (metadata.xrCollectorAppId !== undefined) throw new Error('Production package must not override its packaged identity.');
  } else if (metadata.productName !== productName || metadata.xrCollectorAppId !== appId) {
    throw new Error('Validation productName or appId is missing from packaged application metadata.');
  }
}

/** Checks that electron-builder pointed the packaged updater at the GitHub releases of `repository`. */
export function assertPackagedUpdateConfig(config, repository) {
  if (config?.provider !== 'github' || `${config.owner}/${config.repo}` !== repository) {
    throw new Error(`Packaged app-update.yml does not name the GitHub repository ${repository}.`);
  }
}

/**
 * Checks the update feed electron-builder wrote beside the installers, and writes the private
 * artifact manifest that records the build and every file `release:upload` publishes.
 */
export async function writeArtifactHandoff(input) {
  const base = `XR-Collector-${input.version}-${input.target}`;
  const feedName = updateFeedName(input.target);
  const feed = input.artifacts.find((artifact) => path.basename(artifact) === feedName);
  if (!feed) throw new Error(`electron-builder wrote no ${feedName} for ${input.target}.`);
  assertUpdateFeed(parseYaml(await readFile(feed, 'utf8')), input.version, input.artifacts.map((artifact) => path.basename(artifact)));
  const described = await Promise.all(input.artifacts.map(async (artifact) => ({ path: path.basename(artifact), ...await describeFile(artifact) })));
  const artifactManifest = path.join(input.outputDir, `${base}-artifacts.json`);
  const document = {
    schemaVersion: 1, version: input.version, commit: input.commit, target: input.target,
    packageIdentity: { productName: input.productName ?? 'XR Collector', appId: input.appId ?? 'com.moneydj.xrcollector', updateRepository: input.updateRepository ?? productionUpdateRepository },
    buildInfo: input.buildInfo, builderHost: input.host, toolVersions: input.toolVersions, signing: input.signing,
    runtimeIdentity: input.runtimeIdentity ?? null,
    artifacts: described,
    acceptanceEvidence: [],
  };
  await writeFile(artifactManifest, `${JSON.stringify(document, null, 2)}\n`);
  return { artifactManifest, manifest: document };
}

/**
 * The update feed file electron-updater requests from a release: `latest-mac.yml` on macOS,
 * `latest.yml` on Windows.
 */
export function updateFeedName(target) {
  // External: electron-updater appends "-mac" to the channel name on macOS and nothing on Windows.
  // https://github.com/electron-userland/electron-builder/blob/electron-updater%406.8.12/packages/electron-updater/src/providers/Provider.ts
  return target === 'darwin-arm64' ? 'latest-mac.yml' : 'latest.yml';
}

/** Checks that the feed names `version` and that every file it points the updater at is among `artifacts`. */
export function assertUpdateFeed(feed, version, artifacts) {
  if (feed?.version !== version) throw new Error(`The update feed names version ${feed?.version}, not ${version}.`);
  const files = Array.isArray(feed.files) ? feed.files : [];
  if (files.length === 0 || files.some((file) => !artifacts.includes(file?.url) || typeof file.sha512 !== 'string')) {
    throw new Error('The update feed points at a file that is not among the release artifacts.');
  }
}

async function findReleaseArtifacts(outputDir, { version, target }, signingPolicy) {
  const expectedPrefix = expectedArtifactPrefix(version, target);
  const names = await readdir(outputDir);
  const entries = names.filter((name) => name.startsWith(expectedPrefix) && ['.dmg', '.zip', '.exe', '.blockmap'].includes(path.extname(name)));
  const installers = entries.filter((name) => ['.dmg', '.zip', '.exe'].includes(path.extname(name)));
  const expectedCount = target === 'darwin-arm64' ? 2 : 1;
  if (installers.length !== expectedCount) throw new Error(`Expected ${expectedCount} uniquely named ${target} installer artifacts, found ${installers.length}.`);
  if (target === 'darwin-arm64' && signingPolicy === DEVELOPER_ID_POLICY && entries.some((name) => name.endsWith('.dmg.blockmap'))) {
    throw new Error('Developer ID packages publish no DMG blockmap; updates use the ZIP.');
  }
  if (names.includes(updateFeedName(target))) entries.push(updateFeedName(target));
  return entries.sort().map((entry) => path.join(outputDir, entry));
}

async function findUniqueArtifact(outputDir, prefix, extension) {
  const matches = (await readdir(outputDir)).filter((name) => name.startsWith(prefix) && name.endsWith(extension));
  if (matches.length !== 1) throw new Error(`Expected exactly one ${prefix}*${extension} artifact, found ${matches.length}.`);
  return path.join(outputDir, matches[0]);
}

function expectedArtifactPrefix(version, target) {
  return `XR-Collector-${version}-${target === 'darwin-arm64' ? 'mac-arm64' : 'win-x64'}`;
}

async function clearPreviousArtifactSet(outputDir, prefixes) {
  let entries;
  try { entries = await readdir(outputDir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await Promise.all(entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix))).map((entry) => rm(path.join(outputDir, entry), { recursive: true, force: true })));
}

function npmCliPath() {
  const value = npmExecPath();
  if (!value) throw new Error('Packaging must run through an npm script so the npm CLI identity is explicit.');
  return value;
}

export function withPackageCheckoutLock(lock, work, dependencies = {}) {
  return withPidLock(lock, async () => {
    const controller = new AbortController();
    let interruptedSignal = null;
    const unregister = registerAbortSignals(controller, (signal) => { interruptedSignal ??= signal; }, dependencies);
    try { return await work({ signal: controller.signal }); }
    finally {
      unregister();
      if (interruptedSignal) (dependencies.terminateAfterSignal ?? ((name) => { process.exitCode = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[name]; }))(interruptedSignal);
    }
  }, {
    label: 'whole-checkout packaging run',
    ...(dependencies.pid !== undefined ? { pid: dependencies.pid } : {}),
    ...(dependencies.isPidAlive ? { isPidAlive: dependencies.isPidAlive } : {}),
  });
}

function registerAbortSignals(controller, onSignal, dependencies) {
  const target = dependencies.signalTarget ?? process;
  const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => [signal, () => {
    onSignal(signal);
    controller.abort(new Error(`Packaging interrupted by ${signal}.`));
  }]));
  for (const [signal, handler] of handlers) target.once(signal, handler);
  return () => { for (const [signal, handler] of handlers) target.removeListener(signal, handler); };
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error(`${path.basename(command)} was aborted.`));
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd ?? projectRoot,
      stdio: 'inherit',
      env: options.environment ?? packageChildEnvironment(),
      signal: options.signal,
    });
    let settled = false;
    const settle = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    child.once('error', (error) => settle(reject, options.signal?.aborted ? (options.signal.reason ?? error) : error));
    child.once('close', (code, signal) => {
      if (options.signal?.aborted) { settle(reject, options.signal.reason ?? new Error(`${path.basename(command)} was aborted.`)); return; }
      if (code === 0) settle(resolve, undefined);
      else settle(reject, new Error(`${path.basename(command)} exited with ${code === null ? `signal ${signal ?? 'unknown'}` : `status ${code}`}`));
    });
  });
}

export function capture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? projectRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: options.environment ?? packageChildEnvironment(),
    });
    let output = '';
    let settled = false;
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', (error) => { if (!settled) { settled = true; reject(error); } });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(output);
      else reject(new Error(`${command} exited with ${code === null ? `signal ${signal ?? 'unknown'}` : `status ${code}`}`));
    });
  });
}

async function runForOutput(command, args) {
  return { stdout: await capture(command, args), stderr: '' };
}

function runVerificationCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: projectRoot, stdio: ['ignore', 'pipe', 'pipe'], env: packageChildEnvironment() });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve({ stdout, stderr })
      : reject(new Error(`${path.basename(command)} exited with status ${code}: ${(stderr || stdout).trim() || 'no diagnostic output'}`)));
  });
}

export function packageChildEnvironment(source = process.env) {
  const result = {};
  const exactCredentials = new Set([
    'APPLE_ID', 'APPLE_ID_PASSWORD', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID',
    'APPLE_API_KEY', 'APPLE_API_KEY_PATH', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER',
    'API_KEY', 'API_KEY_ID', 'API_KEY_ISSUER', 'AC_USERNAME', 'AC_PASSWORD', 'AC_PROVIDER',
    'NOTARYTOOL_PROFILE', 'NOTARY_PROFILE', 'NOTARY_KEYCHAIN',
  ]);
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('GIT_') || upper.startsWith('CSC_') || upper.startsWith('WIN_CSC_') || exactCredentials.has(upper)) continue;
    result[key] = value;
  }
  result.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  return result;
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function describeFile(filePath) { const info = await stat(filePath); return { bytes: info.size, sha256: await fileSha256(filePath) }; }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  packageApplication(parsePackageArguments(process.argv.slice(2))).then(({ artifactManifest }) => console.log(`Package handoff ready: ${artifactManifest}`)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
