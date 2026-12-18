import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CollectorError } from '../../shared/lib/collector-error.js';
import type { EventType } from '../../shared/activity/event-catalog.js';
import type { ExtensionConnection, ExtensionKeyPrefix, ExtensionStatus } from '../../shared/api/device-types.js';
import { readJsonFile, writeJsonFile } from '../../shared/lib/json-file.js';
import { protectSecret } from '../../shared/lib/redact.js';
import type { AgentConnectionAccess } from './agent-connection.js';

/** The browser extension's connection: its key, and the folder the App keeps the extension in for browsers to load. */
export interface ExtensionConnectionAccess {
  status(): ExtensionStatus;
  /** The Agent listener's address with the Extension key; throws `extension_unavailable` while either is missing. */
  connection(): ExtensionConnection;
  /** Replaces the key; the old one stops authorizing at once. */
  resetKey(): Promise<ExtensionConnection>;
  /** Whether `header` is `Bearer <the Extension key>`. */
  authorize(header: string | undefined): boolean;
}

export interface ExtensionConnectionOptions {
  settingsFile: string;
  /** The unpacked extension this App version ships. */
  packageFolder: string;
  /** Where the App keeps the extension for browsers to load. */
  folder: string;
  agent: Pick<AgentConnectionAccess, 'status'>;
  event?: (severity: 'info' | 'warning' | 'error', type: EventType, message: string, code?: string) => void;
}

const KEY_PREFIX: ExtensionKeyPrefix = 'xr-extension-';
const KEY_PATTERN = new RegExp(`^${KEY_PREFIX}[0-9a-f]{64}$`, 'u');
type ExtensionKey = ExtensionConnection['token'];
interface SavedExtensionSettings { schemaVersion: 1; token: ExtensionKey }

const SETTINGS_FAILED = 'Extension 連線設定無法讀取或保存。XR Collector 其他功能仍可使用。';
const LISTENER_DOWN = 'AI 助理連線未啟動，Extension 無法連線。';

class ExtensionConnectionService implements ExtensionConnectionAccess {
  private token: ExtensionKey | null = null;
  private placed = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly options: ExtensionConnectionOptions) {}

  async open(): Promise<void> {
    const saved = await this.read();
    const token = saved?.token ?? newKey();
    this.useToken(token);
    if (saved) await chmod(this.options.settingsFile, 0o600);
    else await this.save(token);
  }

  async place(): Promise<void> {
    const { folder, packageFolder } = this.options;
    try {
      if (!await holdsPackage(folder, packageFolder)) await copyPackage(packageFolder, folder);
      this.placed = true;
    } catch (error) {
      this.options.event?.('warning', 'device.extension_install_failed', `無法把 Extension 放進 ${folder}：${errorText(error)}`, 'extension_install_failed');
    }
  }

  status(): ExtensionStatus {
    const url = this.activeAgentUrl();
    const message = !this.token ? SETTINGS_FAILED : url ? '' : LISTENER_DOWN;
    return { state: this.token && url ? 'available' : 'unavailable', message, folder: this.placed ? this.options.folder : null };
  }

  connection(): ExtensionConnection {
    const url = this.activeAgentUrl();
    if (!this.token) throw new CollectorError('extension_unavailable', SETTINGS_FAILED);
    if (!url) throw new CollectorError('extension_unavailable', LISTENER_DOWN);
    return { url, token: this.token };
  }

  private activeAgentUrl(): string | null {
    const agent = this.options.agent.status();
    return agent.state === 'available' ? agent.activeUrl : null;
  }

  resetKey(): Promise<ExtensionConnection> {
    return this.serial(async () => {
      this.connection();
      const token = newKey();
      await this.save(token);
      this.useToken(token);
      this.options.event?.('warning', 'device.extension_key_reset', 'Extension 金鑰已重設，既有連線資料已失效。');
      return this.connection();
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
    const settings: SavedExtensionSettings = { schemaVersion: 1, token };
    return writeJsonFile(this.options.settingsFile, settings, { mode: 0o600 });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work, work);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }
}

/**
 * Opens the Extension connection saved in `settingsFile`, creating a key on first use, and brings the extension in
 * `folder` to this App version. A connection whose settings cannot be read or saved authorizes nothing.
 */
export async function openExtensionConnection(options: ExtensionConnectionOptions): Promise<ExtensionConnectionAccess> {
  const service = new ExtensionConnectionService(options);
  try {
    await service.open();
  } catch {
    service.fail();
    options.event?.('error', 'device.extension_unavailable', SETTINGS_FAILED, 'extension_settings_failed');
  }
  await service.place();
  return service;
}

function newKey(): ExtensionKey { return `${KEY_PREFIX}${randomBytes(32).toString('hex')}`; }

function parseSettings(value: unknown): SavedExtensionSettings | null {
  if (!value || typeof value !== 'object') return null;
  const saved = value as Partial<Record<keyof SavedExtensionSettings, unknown>>;
  const token = saved.token;
  if (saved.schemaVersion !== 1 || typeof token !== 'string' || !KEY_PATTERN.test(token)) return null;
  return { schemaVersion: 1, token: token as ExtensionKey };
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

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
