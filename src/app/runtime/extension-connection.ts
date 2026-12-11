import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { EventType } from '../../shared/activity/event-catalog.js';
import type { ExtensionConnection, ExtensionKeyPrefix, ExtensionStatus } from '../../shared/api/device-types.js';
import { readJsonFile, writeJsonFile } from '../../shared/lib/json-file.js';
import { protectSecret } from '../../shared/lib/redact.js';
import type { AgentConnectionAccess } from './agent-connection.js';

/** The browser extension's connection: its key, the folder the App put the extension in, and that folder's updates. */
export interface ExtensionConnectionAccess {
  status(): ExtensionStatus;
  /** The Agent listener's address with the Extension key; throws `extension_unavailable` while either is missing. */
  connection(): ExtensionConnection;
  /** Replaces the key; the old one stops authorizing at once. */
  resetKey(): Promise<ExtensionConnection>;
  /** Puts the unpacked extension in `folder` and remembers it, so later App versions update it there. */
  install(folder: unknown): Promise<ExtensionStatus>;
  /** Whether `header` is `Bearer <the Extension key>`. */
  authorize(header: string | undefined): boolean;
}

export interface ExtensionConnectionOptions {
  settingsFile: string;
  /** The unpacked extension this App version ships. */
  packageFolder: string;
  /** The folder the install offers first. */
  defaultFolder: string;
  agent: Pick<AgentConnectionAccess, 'status'>;
  event?: (severity: 'info' | 'warning' | 'error', type: EventType, message: string, code?: string) => void;
}

/** The folder installing the extension offers first, inside the given Documents folder. */
export function defaultExtensionFolder(documents: string): string { return path.join(documents, 'XR Collector Extension'); }

const KEY_PREFIX: ExtensionKeyPrefix = 'xr-extension-';
const KEY_PATTERN = new RegExp(`^${KEY_PREFIX}[0-9a-f]{64}$`, 'u');
type ExtensionKey = ExtensionConnection['token'];
interface SavedExtensionSettings { schemaVersion: 1; token: ExtensionKey; installFolder: string | null }

const SETTINGS_FAILED = 'Extension 連線設定無法讀取或保存。XR Collector 其他功能仍可使用。';
const LISTENER_DOWN = 'AI 助理連線未啟動，Extension 無法連線。';

class ExtensionConnectionService implements ExtensionConnectionAccess {
  private token: ExtensionKey | null = null;
  private installFolder: string | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly options: ExtensionConnectionOptions) {}

  async open(): Promise<void> {
    const saved = await this.read();
    this.installFolder = saved?.installFolder ?? null;
    const token = saved?.token ?? newKey();
    this.useToken(token);
    if (saved) await chmod(this.options.settingsFile, 0o600);
    else await this.save(token);
  }

  async updateInstalled(): Promise<void> {
    const folder = this.installFolder;
    if (!folder || !await isFolder(folder)) return;
    try {
      if (await holdsPackage(folder, this.options.packageFolder)) return;
      await copyPackage(this.options.packageFolder, folder);
      this.options.event?.('info', 'device.extension_updated', `已更新 ${folder} 裡的 Extension，重新開啟瀏覽器後生效。`);
    } catch (error) {
      this.options.event?.('warning', 'device.extension_install_failed', `無法更新 ${folder} 裡的 Extension：${errorText(error)}`, 'extension_install_failed');
    }
  }

  status(): ExtensionStatus {
    const url = this.options.agent.status().activeUrl;
    const message = !this.token ? SETTINGS_FAILED : url ? '' : LISTENER_DOWN;
    return { state: this.token && url ? 'available' : 'unavailable', message, installFolder: this.installFolder, defaultFolder: this.options.defaultFolder };
  }

  connection(): ExtensionConnection {
    const url = this.options.agent.status().activeUrl;
    if (!this.token) throw new CollectorError('extension_unavailable', SETTINGS_FAILED);
    if (!url) throw new CollectorError('extension_unavailable', LISTENER_DOWN);
    return { url, token: this.token };
  }

  resetKey(): Promise<ExtensionConnection> {
    return this.serial(async () => {
      this.connection();
      const previous = this.token;
      const token = newKey();
      this.useToken(token);
      try { await this.save(token); }
      catch (error) { this.token = previous; throw error; }
      this.options.event?.('warning', 'device.extension_key_reset', 'Extension 金鑰已重設，既有連線資料已失效。');
      return this.connection();
    });
  }

  async install(folder: unknown): Promise<ExtensionStatus> {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new CollectorError('invalid_request', '請指定資料夾的完整路徑。');
    return await this.serial(async () => {
      const token = this.token;
      if (!token) throw new CollectorError('extension_unavailable', SETTINGS_FAILED);
      try { await copyPackage(this.options.packageFolder, folder); }
      catch (error) {
        this.options.event?.('warning', 'device.extension_install_failed', `無法把 Extension 放進 ${folder}：${errorText(error)}`, 'extension_install_failed');
        throw new CollectorError('extension_install_failed', '無法把 Extension 放進這個資料夾。');
      }
      const previous = this.installFolder;
      this.installFolder = folder;
      try { await this.save(token); }
      catch (error) { this.installFolder = previous; throw error; }
      this.options.event?.('info', 'device.extension_installed', `已把 Extension 放到 ${folder}。`);
      return this.status();
    });
  }

  authorize(header: string | undefined): boolean {
    if (!this.token) return false;
    const supplied = Buffer.from(header ?? '');
    const expected = Buffer.from(`Bearer ${this.token}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  fail(): void { this.token = null; }

  private async read(): Promise<SavedExtensionSettings | null> {
    let value: unknown;
    try { value = await readJsonFile(this.options.settingsFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      return null;
    }
    return parseSettings(value);
  }

  private useToken(token: ExtensionKey): void { this.token = token; protectSecret(token); }

  private save(token: ExtensionKey): Promise<void> {
    const settings: SavedExtensionSettings = { schemaVersion: 1, token, installFolder: this.installFolder };
    return writeJsonFile(this.options.settingsFile, settings, { mode: 0o600 });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work, work);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }
}

/**
 * Opens the Extension connection saved in `settingsFile`, creating a key on first use, and brings the extension in the
 * remembered folder to this App version. A connection whose settings cannot be read or saved authorizes nothing.
 */
export async function openExtensionConnection(options: ExtensionConnectionOptions): Promise<ExtensionConnectionAccess> {
  const service = new ExtensionConnectionService(options);
  try {
    await service.open();
  } catch {
    service.fail();
    options.event?.('error', 'device.extension_unavailable', SETTINGS_FAILED, 'extension_settings_failed');
    return service;
  }
  await service.updateInstalled();
  return service;
}

function newKey(): ExtensionKey { return `${KEY_PREFIX}${randomBytes(32).toString('hex')}`; }

function parseSettings(value: unknown): SavedExtensionSettings | null {
  if (!value || typeof value !== 'object') return null;
  const saved = value as Partial<Record<keyof SavedExtensionSettings, unknown>>;
  const token = saved.token;
  const folder = saved.installFolder;
  if (saved.schemaVersion !== 1 || typeof token !== 'string' || !KEY_PATTERN.test(token)) return null;
  if (folder !== null && (typeof folder !== 'string' || !path.isAbsolute(folder))) return null;
  return { schemaVersion: 1, token: token as ExtensionKey, installFolder: folder };
}

async function copyPackage(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true, force: true });
}

async function holdsPackage(folder: string, packageFolder: string): Promise<boolean> {
  const entries = await readdir(packageFolder, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((item) => item.isFile())) {
    const shipped = path.join(entry.parentPath, entry.name);
    const installed = path.join(folder, path.relative(packageFolder, shipped));
    if (!await sameContents(shipped, installed)) return false;
  }
  return true;
}

async function sameContents(shipped: string, installed: string): Promise<boolean> {
  const expected = await readFile(shipped);
  try { return expected.equals(await readFile(installed)); } catch { return false; }
}

async function isFolder(folder: string): Promise<boolean> {
  try { return (await stat(folder)).isDirectory(); } catch { return false; }
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
