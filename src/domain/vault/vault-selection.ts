import path from 'node:path';
import { readJsonFile, writeJsonFile } from '../../shared/lib/json-file.js';
import { isRecord } from '../../shared/lib/records.js';

export class VaultSelection {
  readonly file: string;

  constructor(readonly profilePath: string) {
    this.file = path.join(profilePath, 'vault-selection.json');
  }

  /** Null when this device has not chosen a Vault; throws when the file is damaged. */
  async read(): Promise<string | null> {
    let value: unknown;
    try {
      value = await readJsonFile(this.file);
    } catch (error) {
      throw new Error('Invalid Vault selection file', { cause: error });
    }
    if (value === undefined) return null;
    if (!isRecord(value) || typeof value.path !== 'string' || !path.isAbsolute(value.path)) {
      throw new Error('Invalid Vault selection file');
    }
    return value.path;
  }

  async write(vaultPath: string): Promise<void> {
    await writeJsonFile(this.file, { path: vaultPath }, { mode: 0o600 });
  }
}
