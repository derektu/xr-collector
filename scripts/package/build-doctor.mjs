#!/usr/bin/env node
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMacSigningConfiguration } from './mac-signing.mjs';
import { checkNodeMajorVersion, npmExecPath } from '../lib/node-runtime.mjs';
import { runCaptured } from '../lib/run-captured.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOST_TARGETS = { darwin: 'darwin-arm64', win32: 'win32-x64' };

const ok = (label, detail) => ({ status: 'ok', label, detail });
const missing = (label, detail, fix) => ({ status: 'missing', label, detail, fix });
const note = (label, detail, fix) => ({ status: 'note', label, detail, fix });

const CHECKS = [
  { applies: () => true, check: checkHost },
  { applies: () => true, check: checkNode },
  { applies: () => true, check: checkNpm },
  { applies: () => true, check: checkGit },
  { applies: () => true, check: checkInstalledDependencies },
  { applies: ({ report, target }) => report && target === 'darwin-arm64', check: checkMacSigning },
];

export function hostBuildTarget(platform = process.platform) {
  const target = HOST_TARGETS[platform];
  if (!target) throw new Error(`Installers build on macOS (Apple Silicon) or Windows x64; ${platform} is not a build machine.`);
  return target;
}

export async function checkBuildEnvironment({ target, report = false }, dependencies = {}) {
  const context = {
    target, report,
    run: dependencies.run ?? runCaptured,
    root: dependencies.projectRoot ?? projectRoot,
    environment: dependencies.environment ?? process.env,
    nodeVersion: dependencies.nodeVersion ?? process.versions.node,
    host: dependencies.host ?? { platform: process.platform, arch: process.arch },
    dependencies,
  };
  const results = [];
  for (const { applies, check } of CHECKS) {
    if (applies(context)) results.push(await check(context));
  }
  return results;
}

/** Stops preparation or packaging before any work when a required tool is missing. */
export async function assertBuildEnvironment({ target }, dependencies = {}) {
  const results = await checkBuildEnvironment({ target }, dependencies);
  const absent = results.filter((result) => result.status === 'missing');
  if (absent.length > 0) {
    throw new Error(`This machine cannot build ${target} packages yet:\n${formatResults(absent)}\nRun npm run doctor:build for the full report.`);
  }
  return results;
}

export function formatResults(results) {
  return results.map(({ status, label, detail, fix }) => [
    `  ${status.padEnd(8)}${label}${detail ? `: ${detail}` : ''}`,
    ...(fix ? [`          ${status === 'note' ? 'next' : 'fix'}: ${fix}`] : []),
  ].join('\n')).join('\n');
}

function checkHost({ target, host }) {
  const label = 'Host';
  const describe = `${host.platform} ${host.arch} Node`;
  if (target === 'darwin-arm64') {
    if (host.platform === 'darwin' && host.arch === 'arm64') return ok(label, 'macOS arm64');
    return missing(label, `${describe}; darwin-arm64 packages need a native arm64 Node on an Apple Silicon Mac`, 'Install the arm64 build of Node (not under Rosetta).');
  }
  if (host.platform === 'win32' && host.arch === 'x64') return ok(label, 'Windows x64');
  return missing(label, `${describe}; win32-x64 packages need an x64 Node on Windows`, 'Install the x64 build of Node for Windows.');
}

function checkNode({ root, nodeVersion }) {
  const result = checkNodeMajorVersion(root, nodeVersion);
  const label = 'Node';
  if (!result.pinned) return missing(label, result.message);
  const fix = `nvm install ${result.pinned} && nvm use ${result.pinned}`;
  if (result.status === 'exact') return ok(label, result.actual);
  if (!result.ok) return missing(label, `${result.actual}; .nvmrc pins ${result.pinned}`, fix);
  return note(label, `${result.actual}; .nvmrc pins ${result.pinned}, and the artifact manifest records the version used`, fix);
}

function checkNpm({ environment }) {
  const execPath = npmExecPath(environment);
  if (!execPath) return missing('npm', 'not run through an npm script', 'Run npm run doctor:build.');
  return ok('npm', /npm\/(\S+)/u.exec(environment.npm_config_user_agent ?? '')?.[1] ?? execPath);
}

async function checkGit({ run, target }) {
  try {
    return ok('Git', (await run('git', ['--version'])).stdout.trim().replace(/^git version /u, ''));
  } catch {
    return missing('Git', 'git is not on PATH', target === 'darwin-arm64' ? 'xcode-select --install' : 'Install Git for Windows from https://git-scm.com.');
  }
}

async function checkInstalledDependencies({ root }) {
  const required = ['node_modules/electron/package.json', 'node_modules/electron-builder/cli.js'];
  for (const file of required) {
    try { await access(path.join(root, file)); } catch { return missing('npm dependencies', `${file} is absent`, 'npm ci'); }
  }
  return ok('npm dependencies', 'installed');
}

async function checkMacSigning({ root, run, dependencies }) {
  const label = 'Mac Developer ID signing';
  const signingRoot = path.join(root, 'keys', 'mac');
  const environmentFile = path.join(signingRoot, '.env');
  try { await (dependencies.access ?? access)(environmentFile); } catch {
    return note(label, 'keys/mac/.env is absent; package:mac builds ad-hoc signed packages');
  }
  let configuration;
  try {
    configuration = await (dependencies.loadMacSigningConfiguration ?? loadMacSigningConfiguration)({ environmentFile, pathRoot: signingRoot });
  } catch (error) {
    return missing(label, error.message, 'Fix keys/mac/.env and its files (owner-only permissions), or remove keys/mac/.env to build ad-hoc packages only.');
  }
  try { await run('xcrun', ['--find', 'notarytool']); } catch { return missing(label, 'notarytool is unavailable to notarize', 'xcode-select --install'); }
  return ok(label, `configured for team ${configuration.teamId}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const target = hostBuildTarget();
    const results = await checkBuildEnvironment({ target, report: true });
    const absent = results.filter((result) => result.status === 'missing').length;
    console.log(`Build environment for ${target} packages\n${formatResults(results)}`);
    console.log(absent === 0 ? 'Ready to build.' : `${absent} required item${absent === 1 ? '' : 's'} missing.`);
    if (absent > 0) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
