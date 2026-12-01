import path from 'node:path';
import { readJsonFile } from '../../../shared/lib/json-file.js';
import { DEFAULT_TRASH_RETENTION_DAYS, isTrashRetentionDays, type TrashRetentionDays } from '../../../shared/documents/trash-retention.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';

export const TRASH_SETTINGS_FILE = 'settings/trash.json';
const TRASH_SETTINGS_VERSION = 1;

export interface TrashSettingsFile {
  version: typeof TRASH_SETTINGS_VERSION;
  retentionDays: TrashRetentionDays;
}

export function retentionFromJson(value: unknown): TrashRetentionDays {
  if (value === undefined) return DEFAULT_TRASH_RETENTION_DAYS;
  const file = value as Partial<TrashSettingsFile> | null;
  if (!file || typeof file !== 'object' || file.version !== TRASH_SETTINGS_VERSION || !isTrashRetentionDays(file.retentionDays)) {
    throw new Error('Invalid trash settings file');
  }
  return file.retentionDays;
}

export class TrashSettings {
  private readonly filePath: string;

  constructor(private readonly files: VaultFiles) {
    this.filePath = path.join(files.root, ...TRASH_SETTINGS_FILE.split('/'));
  }

  async retentionDays(): Promise<TrashRetentionDays> {
    return retentionFromJson(await readJsonFile(this.filePath));
  }

  async setRetentionDays(days: TrashRetentionDays): Promise<void> {
    const file: TrashSettingsFile = { version: TRASH_SETTINGS_VERSION, retentionDays: days };
    await this.files.writeJson(TRASH_SETTINGS_FILE, file);
  }
}
