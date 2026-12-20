import type { ThemePreference } from '../../../shared/api/desktop-types.js';
import { readJsonFile, writeJsonFile } from '../../../shared/lib/json-file.js';
import { isRecord } from '../../../shared/lib/records.js';
import { SerialQueue } from '../../../shared/lib/serial.js';
import type { LogWriter } from '../../../shared/log/log-types.js';

export function isThemePreference(value: unknown): value is ThemePreference { return value === 'system' || value === 'dark' || value === 'light'; }

function hasStoredTheme(value: unknown): value is { theme: ThemePreference } {
  return isRecord(value) && isThemePreference(value.theme);
}

export class FileThemePreference {
  private readonly writes = new SerialQueue();
  constructor(private readonly file: string, private readonly log: LogWriter) {}
  async read(): Promise<ThemePreference> {
    try {
      const parsed = await readJsonFile(this.file);
      if (hasStoredTheme(parsed)) return parsed.theme;
    } catch (error: unknown) {
      this.log.write({ level: 'warn', source: 'desktop', message: 'Unable to read theme preference', error });
    }
    return 'system';
  }
  write(theme: ThemePreference): Promise<void> {
    return this.writes.run(() => this.writeNow(theme));
  }
  private writeNow(theme: ThemePreference): Promise<void> {
    return writeJsonFile(this.file, { theme }, { mode: 0o600 });
  }
}
