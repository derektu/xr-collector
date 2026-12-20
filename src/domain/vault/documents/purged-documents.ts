import path from 'node:path';
import { readJsonFile } from '../../../shared/lib/json-file.js';
import { isRecord } from '../../../shared/lib/records.js';
import { SerialQueue } from '../../../shared/lib/serial.js';
import { documentId } from '../../../shared/documents/document-id.js';
import type { DocumentKey, PurgedRecord } from '../../../shared/documents/document-types.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';
import { isSourceId, isSourceType } from './document-paths.js';

export const PURGED_FILE = 'settings/purged-documents.json';
const PURGED_VERSION = 1;

export interface PurgedFile {
  version: typeof PURGED_VERSION;
  purged: PurgedRecord[];
}

export class InvalidPurgedFile extends Error {}

export function purgedFromJson(value: unknown, sources: SourceDeclarations): PurgedRecord[] {
  if (value === undefined) return [];
  if (!isRecord(value) || value.version !== PURGED_VERSION || !Array.isArray(value.purged)
    || !value.purged.every((record): record is PurgedRecord => isPurgedRecord(record, sources))) {
    throw new InvalidPurgedFile('Invalid purged documents file');
  }
  const ids = new Set<string>();
  for (const record of value.purged) {
    const id = documentId(record);
    if (ids.has(id)) throw new InvalidPurgedFile(`Duplicate purged document ${id}`);
    ids.add(id);
  }
  return value.purged.map(({ sourceType, sourceId, purgedAt }) => ({ sourceType, sourceId, purgedAt }));
}

export function purgedToJson(records: PurgedRecord[]): PurgedFile {
  return { version: PURGED_VERSION, purged: records };
}

export class PurgedLedger {
  private readonly filePath: string;
  private readonly writes = new SerialQueue();

  constructor(private readonly files: VaultFiles) {
    this.filePath = path.join(files.root, ...PURGED_FILE.split('/'));
  }

  async list(): Promise<PurgedRecord[]> {
    return purgedFromJson(await readJsonFile(this.filePath), this.files.sources);
  }

  async get(id: string): Promise<PurgedRecord | null> {
    return (await this.list()).find((record) => documentId(record) === id) ?? null;
  }

  record(key: DocumentKey, purgedAt: string): Promise<void> {
    const id = documentId(key);
    return this.write((records) => [...records.filter((record) => documentId(record) !== id), { ...key, purgedAt }]);
  }

  clear(id: string): Promise<void> {
    return this.write((records) => records.filter((record) => documentId(record) !== id));
  }

  private write(change: (records: PurgedRecord[]) => PurgedRecord[]): Promise<void> {
    return this.writes.run(async () => {
      const records = await this.list();
      const next = change(records);
      if (next.length === records.length && next.every((record, index) => record === records[index])) return;
      await this.files.writeJson(PURGED_FILE, purgedToJson(next));
    });
  }
}

function isPurgedRecord(value: unknown, sources: SourceDeclarations): value is PurgedRecord {
  if (!isRecord(value)) return false;
  return typeof value.sourceType === 'string' && isSourceType(sources, value.sourceType)
    && typeof value.sourceId === 'string' && isSourceId(sources, value.sourceType, value.sourceId)
    && typeof value.purgedAt === 'string' && !Number.isNaN(Date.parse(value.purgedAt));
}
