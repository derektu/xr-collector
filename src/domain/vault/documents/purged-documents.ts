import path from 'node:path';
import { readJsonFile } from '../../../shared/lib/json-file.js';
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
  const file = value as Partial<PurgedFile> | null;
  if (!file || typeof file !== 'object' || file.version !== PURGED_VERSION || !Array.isArray(file.purged)
    || !file.purged.every((record) => isRecord(record, sources))) {
    throw new InvalidPurgedFile('Invalid purged documents file');
  }
  const ids = new Set<string>();
  for (const record of file.purged) {
    const id = documentId(record);
    if (ids.has(id)) throw new InvalidPurgedFile(`Duplicate purged document ${id}`);
    ids.add(id);
  }
  return file.purged.map(({ sourceType, sourceId, purgedAt }) => ({ sourceType, sourceId, purgedAt }));
}

export function purgedToJson(records: PurgedRecord[]): PurgedFile {
  return { version: PURGED_VERSION, purged: records };
}

export class PurgedLedger {
  private readonly filePath: string;
  private writeTail: Promise<void> = Promise.resolve();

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
    const run = this.writeTail.then(async () => {
      const records = await this.list();
      const next = change(records);
      if (next.length === records.length && next.every((record, index) => record === records[index])) return;
      await this.files.writeJson(PURGED_FILE, purgedToJson(next));
    });
    this.writeTail = run.catch(() => undefined);
    return run;
  }
}

function isRecord(value: unknown, sources: SourceDeclarations): value is PurgedRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<PurgedRecord>;
  return typeof record.sourceType === 'string' && isSourceType(sources, record.sourceType)
    && typeof record.sourceId === 'string' && isSourceId(sources, record.sourceType, record.sourceId)
    && typeof record.purgedAt === 'string' && !Number.isNaN(Date.parse(record.purgedAt));
}
