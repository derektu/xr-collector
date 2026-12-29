// Broken, an Agent connection whose key cannot be saved still accepts requests, leaves its key file readable
// by other users, loses a concurrent port or key update, or drops its working key when a reset fails to save.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { windowsPowerShellEnvironment } from '../../../scripts/lib/windows-powershell.mjs';
import { openAgentConnection, type AgentListener, type AgentListenerControl } from '../../../src/app/runtime/agent-connection.js';

let nextByte = 7;
vi.mock('node:crypto', async (original) => ({
  ...await original<typeof import('node:crypto')>(),
  randomBytes: (size: number) => Buffer.alloc(size, nextByte++),
}));
const KEY = '07'.repeat(32);

const roots: string[] = [];
afterEach(async () => {
  nextByte = 7;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-agent-connection-'));
  roots.push(root);
  return root;
}

const open = (settingsFile: string) => openAgentConnection({ settingsFile, preferredPort: 1, skillPath: 'skills/xr-collector-agent' });
const fakeListener = (): AgentListener => ({ url: 'http://127.0.0.1:7225', port: 7225, close: async () => undefined });

async function fileReaders(file: string): Promise<string[]> {
  if (process.platform !== 'win32') return [`mode ${((await stat(file)).mode & 0o777).toString(8)}`];
  const script = [
    '$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value;',
    '(Get-Acl -LiteralPath $env:XR_KEY_FILE).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
    '| Where-Object { $_.AccessControlType -eq "Allow" }',
    '| ForEach-Object { switch ($_.IdentityReference.Value) { $owner { "owner" } "S-1-5-18" { "system" } "S-1-5-32-544" { "administrators" } default { $_ } } }',
  ].join(' ');
  const env = { ...windowsPowerShellEnvironment(), XR_KEY_FILE: file };
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env, windowsHide: true });
  return [...new Set(stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean))].sort();
}

describe('an Agent connection without settings', () => {
  it.each([
    ['cannot be read', async (root: string) => { const file = path.join(root, 'agent-settings.json'); await mkdir(file); return file; }],
    ['cannot be saved', async (root: string) => `${path.join(root, 'missing-parent')}${path.sep}`],
  ])('offers no listener and authorizes nothing when the settings %s', async (_case, settingsFile) => {
    const opened = await open(await settingsFile(await temp()));
    expectTypeOf(opened.access).not.toHaveProperty('attach');
    expectTypeOf(opened.listener).toEqualTypeOf<AgentListenerControl | null>();
    expect(opened.listener).toBeNull();
    for (const header of ['Bearer ', `Bearer ${KEY}`, undefined]) expect(opened.access.authorize(header)).toBe(false);
  });

  it('offers the listener once the settings are saved', async () => {
    const settingsFile = path.join(await temp(), 'agent-settings.json');
    const opened = await open(settingsFile);
    expect(opened.listener?.candidatePorts()).toContain(1);
    expect(opened.access.authorize(`Bearer ${KEY}`)).toBe(true);
    await opened.access.configure({ mode: 'fixed', port: 7225 });
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({
      schemaVersion: 1, token: KEY, port: { mode: 'fixed', port: 7225 },
    });
    if (process.platform !== 'win32') expect((await stat(settingsFile)).mode & 0o777).toBe(0o600);
  });

  it('refuses configure when settings failed to open, without writing an empty token file', async () => {
    const root = await temp();
    const settingsFile = path.join(root, 'agent-settings.json');
    await mkdir(settingsFile);
    const opened = await open(settingsFile);
    await rm(settingsFile, { recursive: true });

    await expect(opened.access.configure({ mode: 'fixed', port: 7225 })).rejects.toMatchObject({ code: 'agent_connection_unavailable' });
    expect(existsSync(settingsFile)).toBe(false);
  });

  it('keeps the key file no more open than its owner needs, on creation, after a reset and on reopen', async () => {
    const root = await temp();
    const settingsFile = path.join(root, 'agent-settings.json');
    // External: on Windows a new file inherits its access rules from its folder.
    const ordinary = path.join(root, 'ordinary.txt');
    await writeFile(ordinary, 'x');
    const ownerOnly = process.platform === 'win32' ? await fileReaders(ordinary) : ['mode 600'];

    const first = await open(settingsFile);
    first.listener!.attach(fakeListener());
    expect(await fileReaders(settingsFile)).toEqual(ownerOnly);

    const rotated = await first.access.resetKey();
    expect(rotated.token).not.toBe(KEY);
    expect(await fileReaders(settingsFile)).toEqual(ownerOnly);
    await first.access.close();

    if (process.platform !== 'win32') await chmod(settingsFile, 0o644);
    const reopened = await open(settingsFile);
    expect(await fileReaders(settingsFile)).toEqual(ownerOnly);
    expect(reopened.access.authorize(`Bearer ${rotated.token}`)).toBe(true);
    expect(reopened.access.authorize(`Bearer ${KEY}`)).toBe(false);
  });

  it('serializes a port update and key reset without losing either saved field', async () => {
    const settingsFile = path.join(await temp(), 'agent-settings.json');
    const opened = await open(settingsFile);
    opened.listener!.attach(fakeListener());
    const before = opened.access.connection();

    const [configured, reset] = await Promise.all([
      opened.access.configure({ mode: 'fixed', port: 65431 }),
      opened.access.resetKey(),
    ]);

    expect(configured.configured).toEqual({ mode: 'fixed', port: 65431 });
    expect(reset.token).not.toBe(before.token);
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({
      schemaVersion: 1, token: reset.token, port: { mode: 'fixed', port: 65431 },
    });
    expect(opened.access.authorize(`Bearer ${before.token}`)).toBe(false);
    expect(opened.access.authorize(`Bearer ${reset.token}`)).toBe(true);
  });

  it('keeps the current key when saving a reset fails', async () => {
    const settingsFile = path.join(await temp(), 'agent-settings.json');
    const opened = await open(settingsFile);
    opened.listener!.attach(fakeListener());
    const current = opened.access.connection();

    await rm(settingsFile);
    await mkdir(settingsFile);
    await expect(opened.access.resetKey()).rejects.toThrow();

    expect(opened.access.connection().token).toBe(current.token);
    expect(opened.access.authorize(`Bearer ${current.token}`)).toBe(true);
  });
});
