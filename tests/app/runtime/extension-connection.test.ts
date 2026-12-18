// Broken, the browser extension loses its key across restarts or after a reset, or browsers load no extension or an old one after an App update.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectionStatus } from '../../../src/shared/api/device-types.js';
import { maskSecrets } from '../../../src/shared/lib/redact.js';

const writeHook = vi.hoisted(() => ({ current: null as ((filePath: string, value: unknown, options?: { mode?: number }) => Promise<void>) | null }));
vi.mock('../../../src/shared/lib/json-file.js', async (original) => {
  const actual = await original<typeof import('../../../src/shared/lib/json-file.js')>();
  return {
    ...actual,
    writeJsonFile: (filePath: string, value: unknown, options?: { mode?: number }) =>
      writeHook.current ? writeHook.current(filePath, value, options) : actual.writeJsonFile(filePath, value, options),
  };
});

const { openExtensionConnection } = await import('../../../src/app/runtime/extension-connection.js');

const roots: string[] = [];
afterEach(async () => {
  writeHook.current = null;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup(version = '1.0.0') {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-extension-connection-'));
  roots.push(root);
  const packageFolder = path.join(root, 'package');
  await shipVersion(packageFolder, version);
  const events: string[] = [];
  let agentStatus: AgentConnectionStatus = {
    state: 'available',
    activeUrl: 'http://127.0.0.1:7222',
    activePort: 7222,
    configured: { mode: 'auto' },
    restartRequired: false,
    message: 'AI 助理可從本機連線。',
  };
  const options = {
    settingsFile: path.join(root, 'profile', 'extension-settings.json'), packageFolder,
    folder: path.join(root, 'profile', 'extension'),
    agent: { status: () => agentStatus },
    event: (_severity: string, type: string) => { events.push(type); },
  };
  return {
    root, options, events, open: () => openExtensionConnection(options),
    stopListener: () => {
      agentStatus = { state: 'unavailable', configured: { mode: 'auto' }, restartRequired: false, message: 'AI 助理連線尚未啟動。' };
    },
  };
}

async function shipVersion(folder: string, version: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ manifest_version: 3, version }));
  await writeFile(path.join(folder, 'popup.js'), `// ${version}`);
}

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

  it('persists the new key before authorizing it, so an in-flight or failed write never exposes an unsaved key', async () => {
    const { open, events } = await setup();
    const access = await open();
    const original = access.connection().token;
    let enteredWrite!: (candidateToken: string) => void;
    const writeStarted = new Promise<string>((resolve) => { enteredWrite = resolve; });
    let failWrite!: (error: Error) => void;
    writeHook.current = (_filePath, value) => {
      enteredWrite((value as { token: string }).token);
      return new Promise<void>((_resolve, reject) => { failWrite = reject; });
    };

    const resetting = access.resetKey();
    const candidate = await writeStarted;
    expect(candidate).not.toBe(original);
    expect(access.connection().token).toBe(original);
    expect(access.authorize(`Bearer ${original}`)).toBe(true);
    expect(access.authorize(`Bearer ${candidate}`)).toBe(false);

    failWrite(new Error('disk full'));
    await expect(resetting).rejects.toThrow('disk full');
    expect(access.connection().token).toBe(original);
    expect(access.authorize(`Bearer ${original}`)).toBe(true);
    expect(access.authorize(`Bearer ${candidate}`)).toBe(false);
    expect(events).toEqual([]);
  });

  it('replaces a settings file it cannot parse with a new key, as no earlier format is carried over', async () => {
    const { open, options } = await setup();
    await mkdir(path.dirname(options.settingsFile), { recursive: true });
    await writeFile(options.settingsFile, JSON.stringify({ schemaVersion: 1, token: 'no-prefix' }));
    expect((await open()).connection().token).toMatch(/^xr-extension-/u);
  });

  it('authorizes nothing and offers no connection when its settings cannot be read', async () => {
    const { open, options, events } = await setup();
    await mkdir(options.settingsFile, { recursive: true });
    const access = await open();
    expect(access.status()).toMatchObject({ state: 'unavailable' });
    expect(() => access.connection()).toThrow(expect.objectContaining({ code: 'extension_unavailable' }));
    expect(access.authorize('Bearer xr-extension-')).toBe(false);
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

  it('reports a folder it cannot write, and still connects the extension loaded before', async () => {
    const { open, options, events } = await setup();
    await mkdir(path.dirname(options.folder), { recursive: true });
    await writeFile(options.folder, 'a file in the way');
    expect((await open()).status()).toMatchObject({ state: 'available', folder: null });
    expect(events).toEqual(['device.extension_install_failed']);
  });

  it.each([
    ['puts the extension in its folder on the first start', 'missing'],
    ['brings the folder to the shipped files on start, even when the version is the same', 'outdated'],
    ['puts a file deleted from the folder back on start', 'incomplete'],
  ] as const)('%s', async (_case, state) => {
    const { open, options, events } = await setup();
    const placed = path.join(options.folder, 'popup.js');
    const shipped = path.join(options.packageFolder, 'popup.js');
    if (state !== 'missing') await open();
    if (state === 'incomplete') await rm(placed);
    if (state === 'outdated') await writeFile(shipped, '// newer');
    expect((await open()).status().folder).toBe(options.folder);
    expect(events).toEqual([]);
    expect(await readFile(placed)).toEqual(await readFile(shipped));
  });
});
