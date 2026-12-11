// Broken, the browser extension loses its key across restarts or after a reset, the install writes nowhere or the extension in the user's folder stays on an old version after an App update.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openExtensionConnection } from '../../../src/app/runtime/extension-connection.js';
import { maskSecrets } from '../../../src/shared/lib/redact.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function setup(version = '1.0.0') {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-extension-connection-'));
  roots.push(root);
  const packageFolder = path.join(root, 'package');
  await shipVersion(packageFolder, version);
  const events: string[] = [];
  let activeUrl: string | null = 'http://127.0.0.1:7222';
  const options = {
    settingsFile: path.join(root, 'profile', 'extension-settings.json'), packageFolder,
    defaultFolder: path.join(root, 'Documents', 'XR Collector Extension'),
    agent: { status: () => ({ activeUrl }) as never },
    event: (_severity: string, type: string) => { events.push(type); },
  };
  return { root, options, events, open: () => openExtensionConnection(options), stopListener: () => { activeUrl = null; } };
}

async function shipVersion(folder: string, version: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ manifest_version: 3, version }));
  await writeFile(path.join(folder, 'popup.js'), `// ${version}`);
}

const versionIn = async (folder: string) => JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8')).version;

describe('the Extension connection', () => {
  it('keeps one key across restarts, private to its owner and masked in every answer', async () => {
    const { open, options } = await setup();
    const first = (await open()).connection();
    expect(first).toEqual({ url: 'http://127.0.0.1:7222', token: expect.stringMatching(/^xr-extension-[0-9a-f]{64}$/u) });
    if (process.platform !== 'win32') expect((await stat(options.settingsFile)).mode & 0o777).toBe(0o600);
    expect(maskSecrets(first.token)).not.toContain(first.token);
    expect((await open()).connection().token).toBe(first.token);
  });

  it('keeps a reset key across restarts', async () => {
    const { open } = await setup();
    const after = (await (await open()).resetKey()).token;
    expect((await open()).connection().token).toBe(after);
  });

  it('replaces a settings file it cannot parse with a new key, as no earlier format is carried over', async () => {
    const { open, options } = await setup();
    await mkdir(path.dirname(options.settingsFile), { recursive: true });
    await writeFile(options.settingsFile, JSON.stringify({ schemaVersion: 1, token: 'no-prefix', installFolder: null }));
    expect((await open()).connection().token).toMatch(/^xr-extension-/u);
  });

  it('authorizes nothing and offers no connection when its settings cannot be read', async () => {
    const { open, options, events } = await setup();
    await mkdir(options.settingsFile, { recursive: true });
    const access = await open();
    expect(access.status()).toMatchObject({ state: 'unavailable' });
    expect(() => access.connection()).toThrow(expect.objectContaining({ code: 'extension_unavailable' }));
    expect(access.authorize('Bearer xr-extension-')).toBe(false);
    await expect(access.install(options.defaultFolder)).rejects.toMatchObject({ code: 'extension_unavailable' });
    expect(events).toEqual(['device.extension_unavailable']);
  });

  it('offers no connection and keeps the key while the Agent listener is down', async () => {
    const { open, stopListener } = await setup();
    const access = await open();
    const key = access.connection().token;
    stopListener();
    expect(access.status()).toMatchObject({ state: 'unavailable', message: expect.any(String) });
    await expect(access.resetKey()).rejects.toMatchObject({ code: 'extension_unavailable' });
    expect(access.authorize(`Bearer ${key}`)).toBe(true);
  });

  it('puts the extension in the chosen folder, keeps other files there and remembers the folder', async () => {
    const { open, root } = await setup();
    const folder = path.join(root, 'chosen', 'XR Collector Extension');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'notes.txt'), 'mine');
    const access = await open();
    expect(await access.install(folder)).toMatchObject({ installFolder: folder });
    expect(await versionIn(folder)).toBe('1.0.0');
    expect(await readFile(path.join(folder, 'notes.txt'), 'utf8')).toBe('mine');
    expect((await open()).status().installFolder).toBe(folder);
  });

  it.each([
    ['a relative path', 'Extension'],
    ['no path', undefined],
  ])('refuses %s', async (_case, folder) => {
    const access = await (await setup()).open();
    await expect(access.install(folder)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('reports a folder it cannot write as an install failure and keeps the remembered folder', async () => {
    const { open, root } = await setup();
    const blocked = path.join(root, 'file-in-the-way');
    await writeFile(blocked, 'x');
    const access = await open();
    await expect(access.install(path.join(blocked, 'inside'))).rejects.toMatchObject({ code: 'extension_install_failed' });
    expect(access.status().installFolder).toBeNull();
  });

  it.each([
    ['brings an installed folder to the shipped files on start, even when the version is the same', 'outdated', ['device.extension_updated']],
    ['puts a file deleted from an installed folder back on start', 'incomplete', ['device.extension_updated']],
    ['leaves an installed folder that holds the shipped files alone', 'current', []],
    ['leaves a moved or deleted folder alone', 'gone', []],
  ] as const)('%s', async (_case, folder, events) => {
    const first = await setup();
    const installed = path.join(first.root, 'XR Collector Extension');
    await (await first.open()).install(installed);
    const script = path.join(installed, 'popup.js');
    if (folder === 'gone') await rm(installed, { recursive: true });
    if (folder === 'incomplete') await rm(script);
    if (folder === 'outdated') await writeFile(path.join(first.options.packageFolder, 'popup.js'), '// newer');
    first.events.length = 0;
    await first.open();
    expect(first.events).toEqual(events);
    if (folder === 'gone') await expect(stat(installed)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(script)).toEqual(await readFile(path.join(first.options.packageFolder, 'popup.js')));
  });
});
