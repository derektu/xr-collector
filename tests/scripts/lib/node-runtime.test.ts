// Guards the developer, not the user: broken, local nightly, verify, or packaging scripts run under
// the wrong Node major version or fail to spawn npm safely on Windows.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkNodeMajorVersion, npmExecPath, resolveNpmCommand } from '../../../scripts/lib/node-runtime.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xr-node-runtime-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('checkNodeMajorVersion', () => {
  it('accepts matching major versions and rejects missing .nvmrc or major mismatch', () => {
    const dir = makeTempDir();
    expect(checkNodeMajorVersion(dir, 'v22.22.3')).toMatchObject({ ok: false, status: 'missing_nvmrc', pinned: null });

    writeFileSync(path.join(dir, '.nvmrc'), '22.22.3\n');
    expect(checkNodeMajorVersion(dir, 'v22.22.3')).toMatchObject({ ok: true, status: 'exact', pinned: '22.22.3' });
    expect(checkNodeMajorVersion(dir, 'v22.23.2')).toMatchObject({ ok: true, status: 'minor_mismatch', pinned: '22.22.3' });
    expect(checkNodeMajorVersion(dir, 'v20.19.0')).toMatchObject({ ok: false, status: 'major_mismatch', pinned: '22.22.3' });
  });
});

describe('npmExecPath and resolveNpmCommand', () => {
  it('returns only an absolute npm_execpath', () => {
    const abs = path.resolve('npm-cli.js');
    expect(npmExecPath({ npm_execpath: abs })).toBe(abs);
    expect(npmExecPath({ npm_execpath: 'relative/npm-cli.js' })).toBeNull();
    expect(npmExecPath({})).toBeNull();
  });

  it('prefers npm_execpath, falls back to bundled npm-cli.js, and avoids direct .cmd spawn on Windows', () => {
    const envNpm = path.resolve('custom-npm-cli.js');
    expect(resolveNpmCommand(['run', 'verify'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { npm_execpath: envNpm },
      fileExists: () => true,
    })).toEqual({ command: 'C:\\Program Files\\nodejs\\node.exe', args: [envNpm, 'run', 'verify'] });

    const winBundled = path.join(path.dirname('C:\\Program Files\\nodejs\\node.exe'), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    expect(resolveNpmCommand(['ci'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: {},
      fileExists: (candidate) => candidate === winBundled,
    })).toEqual({ command: 'C:\\Program Files\\nodejs\\node.exe', args: [winBundled, 'ci'] });

    expect(resolveNpmCommand(['ci'], {
      platform: 'win32',
      execPath: 'C:\\custom\\node.exe',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      fileExists: () => false,
    })).toEqual({ command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', 'ci'] });

    expect(resolveNpmCommand(['ci'], {
      platform: 'darwin',
      execPath: '/usr/local/bin/node',
      env: {},
      fileExists: () => false,
    })).toEqual({ command: 'npm', args: ['ci'] });
  });
});
