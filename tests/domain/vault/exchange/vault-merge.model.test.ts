// Broken, merging or replacing Vaults between two devices loses newer edits or deletions, brings back
// permanently deleted documents, drops removed documents instead of moving them to the trash, fails to
// converge after syncing both ways, or leaves stray temporary folders and broken files after an I/O failure.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { editDocumentText } from '../../../../src/domain/vault/documents/document-edit.js';
import { parseDocument, parseTrashedDocument, serializeDocument } from '../../../../src/domain/vault/documents/document-file.js';
import { documentIdFromPath, documentKeyFromTrashPath, documentPath, trashPath } from '../../../../src/domain/vault/documents/document-paths.js';
import { PURGED_FILE, purgedFromJson, purgedToJson } from '../../../../src/domain/vault/documents/purged-documents.js';
import { stageImport } from '../../../../src/domain/vault/exchange/vault-import.js';
import {
  chosenKeys,
  compareItems,
  itemStates,
  planChanges,
  type FileChanges,
  type FileSource,
  type ItemStates,
  type LocalFiles,
} from '../../../../src/domain/vault/exchange/vault-merge.js';
import { PACKAGE_FORMAT, registeredFiles, vaultFiles, type PackageReader } from '../../../../src/domain/vault/exchange/vault-package.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { FORMAT_VERSION } from '../../../../src/domain/vault/vault-directory.js';
import {
  removalsFromJson,
  subscriptionsFromJson,
  subscriptionsToJson,
  type SubscriptionRemoval,
} from '../../../../src/domain/subscriptions/storage/subscription-files.js';
import { documentId } from '../../../../src/shared/documents/document-id.js';
import type { DocumentKey, DocumentStatus, PurgedRecord } from '../../../../src/shared/documents/document-types.js';
import type { NewDocument } from '../../../../src/shared/documents/document-vault.js';
import type { SubscriptionRecord } from '../../../../src/shared/subscriptions/subscription-types.js';
import type { ImportMode } from '../../../../src/shared/vault/vault-types.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { propertyOptions } from '../../../support/property.js';

type DeviceName = 'A' | 'B';
type SubSourceType = 'youtube' | 'rss';
type VaultCmd = fc.AsyncCommand<ClockModel, TwoDeviceReal>;

interface ClockModel { clockSec: number }
interface TwoDeviceReal { files: Record<DeviceName, Map<string, Buffer>> }

const DOC_POOL: readonly DocumentKey[] = [
  { sourceType: 'youtube', sourceId: 'vid00000001' },
  { sourceType: 'rss', sourceId: '0000000000000001' },
];
const SUB_POOL: ReadonlyArray<{ type: SubSourceType; id: string }> = [
  { type: 'youtube', id: 'UC_MODEL_01' },
  { type: 'rss', id: 'feed-alpha' },
];
const TITLES = ['標題一', '標題二', 'Updated Title', '深度分析'] as const;
const BODIES = ['正文內容甲', '正文內容乙\n\n第二段', 'Short body'] as const;
const STATUSES: readonly DocumentStatus[] = ['published', 'draft'];
const INTERVALS = [15, 30, 60, 180] as const;
const BASE_MS = Date.parse('2026-10-01T00:00:00.000Z');

const subDef = (type: SubSourceType) => PRODUCT_SOURCES.requireSubscribing(type).urlCollection.subscription;
const subFilePath = (type: SubSourceType) => subDef(type).storage.subscriptionsFile;

function tick(model: ClockModel): string {
  model.clockSec += 1;
  return new Date(BASE_MS + model.clockSec * 1000).toISOString();
}

function vaultCommand(label: string, run: (model: ClockModel, real: TwoDeviceReal) => Promise<void>): VaultCmd {
  return { check: () => true, run, toString: () => label };
}

function renderDocument(key: DocumentKey, title: string, status: DocumentStatus, body: string, at: string): Buffer {
  const capture: NewDocument = key.sourceType === 'youtube'
    ? {
      sourceType: 'youtube', key: key.sourceId, sourceUrl: `https://www.youtube.com/watch?v=${key.sourceId}`,
      title, publisher: { id: 'UC_MODEL_01', name: '測試頻道' }, publishedAt: '2026-09-01T00:00:00.000Z',
      contentExtent: 'full', details: { languageCode: 'zh-Hant', languageName: '中文', subtitleKind: 'manual' }, bodyMarkdown: body,
    }
    : {
      sourceType: 'rss', key: key.sourceId, sourceUrl: `https://feed.example/${key.sourceId}`,
      title, publisher: { id: 'feed-alpha', name: '測試站台' }, publishedAt: '2026-09-01T00:00:00.000Z',
      contentExtent: 'full', details: null, bodyMarkdown: body,
    };
  return Buffer.from(serializeDocument(PRODUCT_SOURCES.require(key.sourceType), capture, documentId(key), { status, collectedAt: at }), 'utf8');
}

function makeSubscriptionRecord(params: {
  type: SubSourceType; id: string; title: string; enabled: boolean; intervalMinutes: number;
  documentStatus: DocumentStatus; addedAt: string; updatedAt: string; lastCheckedAt: string | null; autoPausedAt: string | null;
}): SubscriptionRecord {
  return {
    id: params.id,
    title: params.title,
    url: params.type === 'youtube' ? `https://www.youtube.com/channel/${params.id}` : `https://feed.example/${params.id}/rss.xml`,
    enabled: params.autoPausedAt !== null ? false : params.enabled,
    addedAt: params.addedAt,
    updatedAt: params.updatedAt,
    settings: { intervalMinutes: params.intervalMinutes, backfillDays: 7, backfillMaxItems: 10, documentStatus: params.documentStatus },
    nextCheckAt: params.enabled && params.autoPausedAt === null ? '2026-12-01T00:00:00.000Z' : null,
    lastDispatchedAt: null,
    lastCheckedAt: params.lastCheckedAt,
    checkFailures: params.autoPausedAt !== null ? { count: 5, since: params.addedAt, error: { code: 'network_error', message: 'failed' } } : null,
    autoPausedAt: params.autoPausedAt,
  };
}

function rawFilesView(files: ReadonlyMap<string, Buffer>): LocalFiles {
  return {
    has: (file) => files.has(file),
    read: async (file) => {
      const value = files.get(file);
      if (!value) throw new Error(`Missing memory file: ${file}`);
      return value;
    },
  };
}

function portableSourceFromRaw(files: ReadonlyMap<string, Buffer>): FileSource {
  const exported = new Map<string, Buffer>();
  const presentIds = new Set<string>();
  const deletions = new Map<string, PurgedRecord>();

  const purgedRaw = files.get(PURGED_FILE);
  if (purgedRaw) {
    for (const record of purgedFromJson(JSON.parse(purgedRaw.toString('utf8')), PRODUCT_SOURCES)) {
      deletions.set(documentId(record), record);
    }
  }
  for (const [relative, bytes] of files) {
    const activeId = documentIdFromPath(PRODUCT_SOURCES, relative);
    if (activeId) {
      exported.set(relative, bytes);
      presentIds.add(activeId);
    } else if (documentKeyFromTrashPath(PRODUCT_SOURCES, relative)) {
      const trashed = parseTrashedDocument(PRODUCT_SOURCES, bytes.toString('utf8'));
      deletions.set(trashed.id, { sourceType: trashed.sourceType, sourceId: trashed.sourceId, purgedAt: trashed.deletedAt });
    }
  }
  const portablePurged = [...deletions].filter(([id]) => !presentIds.has(id)).map(([, record]) => record);
  if (portablePurged.length > 0) {
    exported.set(PURGED_FILE, Buffer.from(`${JSON.stringify(purgedToJson(portablePurged), null, 2)}\n`, 'utf8'));
  }
  for (const exchange of PRODUCT_SOURCES.exchange.files()) {
    const subRaw = files.get(exchange.file);
    if (subRaw) exported.set(exchange.file, subRaw);
  }
  return {
    paths: () => exported.keys(),
    has: (file) => exported.has(file),
    read: async (file) => {
      const value = exported.get(file);
      if (!value) throw new Error(`Missing portable file: ${file}`);
      return value;
    },
  };
}

async function applyChangesToMemory(target: Map<string, Buffer>, incoming: FileSource, changes: FileChanges): Promise<void> {
  for (const [file, change] of changes) {
    if (change === null) target.delete(file);
    else if ('incoming' in change) target.set(file, Buffer.from(await incoming.read(change.incoming)));
    else target.set(file, Buffer.from(change.bytes));
  }
}

function readPurgedMap(files: ReadonlyMap<string, Buffer>): Map<string, PurgedRecord> {
  const raw = files.get(PURGED_FILE);
  if (!raw) return new Map();
  return new Map(purgedFromJson(JSON.parse(raw.toString('utf8')), PRODUCT_SOURCES).map((rec) => [documentId(rec), rec]));
}

function writePurgedMap(files: Map<string, Buffer>, map: ReadonlyMap<string, PurgedRecord>): void {
  files.set(PURGED_FILE, Buffer.from(`${JSON.stringify(purgedToJson([...map.values()]), null, 2)}\n`, 'utf8'));
}

function readSubFile(files: ReadonlyMap<string, Buffer>, type: SubSourceType) {
  const def = subDef(type);
  const buf = files.get(def.storage.subscriptionsFile);
  const raw: unknown = buf ? JSON.parse(buf.toString('utf8')) : undefined;
  return {
    raw,
    rows: new Map(subscriptionsFromJson(def, raw).map((row) => [row.id, row])),
    removals: new Map(removalsFromJson(def, raw).map((rem) => [rem.id, rem])),
  };
}

function writeSubFile(
  files: Map<string, Buffer>, type: SubSourceType, raw: unknown,
  rows: ReadonlyMap<string, SubscriptionRecord>, removals: ReadonlyMap<string, SubscriptionRemoval>,
): void {
  const def = subDef(type);
  files.set(def.storage.subscriptionsFile, Buffer.from(`${JSON.stringify(subscriptionsToJson(def, raw, [...rows.values()], [...removals.values()]), null, 2)}\n`, 'utf8'));
}

function assertVaultFilesValid(files: ReadonlyMap<string, Buffer>): void {
  for (const [relative, bytes] of files) {
    if (documentIdFromPath(PRODUCT_SOURCES, relative)) parseDocument(PRODUCT_SOURCES, bytes.toString('utf8'));
    else if (documentKeyFromTrashPath(PRODUCT_SOURCES, relative)) parseTrashedDocument(PRODUCT_SOURCES, bytes.toString('utf8'));
    else if (relative === PURGED_FILE) purgedFromJson(JSON.parse(bytes.toString('utf8')), PRODUCT_SOURCES);
    else {
      for (const type of ['youtube', 'rss'] as const) {
        if (relative === subFilePath(type)) {
          const parsed: unknown = JSON.parse(bytes.toString('utf8'));
          subscriptionsFromJson(subDef(type), parsed);
          removalsFromJson(subDef(type), parsed);
        }
      }
    }
  }
}

async function runRealExchange(
  fromFiles: ReadonlyMap<string, Buffer>, toFiles: Map<string, Buffer>, mode: ImportMode, now: string,
): Promise<{ beforeTo: ItemStates; fromStates: ItemStates; afterTo: ItemStates }> {
  const incomingSource = portableSourceFromRaw(fromFiles);
  const beforeTo = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(toFiles));
  const fromStates = await itemStates(PRODUCT_SOURCES, incomingSource);
  const chosen = chosenKeys(compareItems(beforeTo, fromStates), mode);
  const changes = await planChanges(PRODUCT_SOURCES, rawFilesView(toFiles), incomingSource, chosen, now);
  await applyChangesToMemory(toFiles, incomingSource, changes);
  return { beforeTo, fromStates, afterTo: await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(toFiles)) };
}

function addDocCommand(device: DeviceName, docIndex: number, title: string, status: DocumentStatus, body: string): VaultCmd {
  const key = DOC_POOL[docIndex]!;
  return vaultCommand(`addDoc(${device}, ${documentId(key)}, ${status})`, async (model, real) => {
    const files = real.files[device];
    if (files.has(documentPath(key)) || files.has(trashPath(key))) return;
    files.set(documentPath(key), renderDocument(key, title, status, body, tick(model)));
    const purged = readPurgedMap(files);
    if (purged.delete(documentId(key))) writePurgedMap(files, purged);
    assertVaultFilesValid(files);
  });
}

function editDocCommand(device: DeviceName, docIndex: number, title: string, status: DocumentStatus): VaultCmd {
  const key = DOC_POOL[docIndex]!;
  return vaultCommand(`editDoc(${device}, ${documentId(key)})`, async (model, real) => {
    const files = real.files[device];
    const current = files.get(documentPath(key));
    if (!current) return;
    const edited = editDocumentText(current.toString('utf8'), { title, status, updatedAt: tick(model) });
    expect(edited).not.toBeNull();
    files.set(documentPath(key), Buffer.from(edited!, 'utf8'));
    assertVaultFilesValid(files);
  });
}

function trashDocCommand(device: DeviceName, docIndex: number): VaultCmd {
  const key = DOC_POOL[docIndex]!;
  return vaultCommand(`trashDoc(${device}, ${documentId(key)})`, async (model, real) => {
    const files = real.files[device];
    const current = files.get(documentPath(key));
    if (!current) return;
    const trashed = editDocumentText(current.toString('utf8'), { deletedAt: tick(model) });
    expect(trashed).not.toBeNull();
    files.set(trashPath(key), Buffer.from(trashed!, 'utf8'));
    files.delete(documentPath(key));
    assertVaultFilesValid(files);
  });
}

function restoreDocCommand(device: DeviceName, docIndex: number): VaultCmd {
  const key = DOC_POOL[docIndex]!;
  return vaultCommand(`restoreDoc(${device}, ${documentId(key)})`, async (model, real) => {
    const files = real.files[device];
    const current = files.get(trashPath(key));
    if (!current) return;
    const restored = editDocumentText(current.toString('utf8'), { deletedAt: null, updatedAt: tick(model) });
    expect(restored).not.toBeNull();
    files.set(documentPath(key), Buffer.from(restored!, 'utf8'));
    files.delete(trashPath(key));
    assertVaultFilesValid(files);
  });
}

function purgeDocCommand(device: DeviceName, docIndex: number): VaultCmd {
  const key = DOC_POOL[docIndex]!;
  return vaultCommand(`purgeDoc(${device}, ${documentId(key)})`, async (model, real) => {
    const files = real.files[device];
    if (!files.has(documentPath(key)) && !files.has(trashPath(key))) return;
    files.delete(documentPath(key));
    files.delete(trashPath(key));
    const purged = readPurgedMap(files);
    purged.set(documentId(key), { ...key, purgedAt: tick(model) });
    writePurgedMap(files, purged);
    assertVaultFilesValid(files);
  });
}

function upsertSubCommand(
  device: DeviceName, subIndex: number, title: string, enabled: boolean,
  intervalMinutes: number, documentStatus: DocumentStatus, autoPaused: boolean,
): VaultCmd {
  const { type, id } = SUB_POOL[subIndex]!;
  return vaultCommand(`upsertSub(${device}, ${type}:${id})`, async (model, real) => {
    const now = tick(model);
    const files = real.files[device];
    const { raw, rows, removals } = readSubFile(files, type);
    const existing = rows.get(id);
    rows.set(id, makeSubscriptionRecord({
      type, id, title, enabled: autoPaused ? false : enabled, intervalMinutes, documentStatus,
      addedAt: existing?.addedAt ?? now, updatedAt: now, lastCheckedAt: existing?.lastCheckedAt ?? now, autoPausedAt: autoPaused ? now : null,
    }));
    removals.delete(id);
    writeSubFile(files, type, raw, rows, removals);
    assertVaultFilesValid(files);
  });
}

function removeSubCommand(device: DeviceName, subIndex: number): VaultCmd {
  const { type, id } = SUB_POOL[subIndex]!;
  return vaultCommand(`removeSub(${device}, ${type}:${id})`, async (model, real) => {
    const files = real.files[device];
    const { raw, rows, removals } = readSubFile(files, type);
    const existing = rows.get(id);
    if (!existing) return;
    rows.delete(id);
    removals.set(id, { id, title: existing.title, url: existing.url, removedAt: tick(model) });
    writeSubFile(files, type, raw, rows, removals);
    assertVaultFilesValid(files);
  });
}

function exchangeCommand(from: DeviceName, mode: ImportMode): VaultCmd {
  const to: DeviceName = from === 'A' ? 'B' : 'A';
  return vaultCommand(`exchange(${from} -> ${to}, ${mode})`, async (model, real) => {
    const now = tick(model);
    const fromFiles = real.files[from];
    const toFiles = real.files[to];
    const prevTargetPresentDocs = DOC_POOL.filter((key) => toFiles.has(documentPath(key)));
    const { beforeTo, fromStates, afterTo } = await runRealExchange(fromFiles, toFiles, mode, now);
    assertVaultFilesValid(toFiles);

    if (mode === 'merge') {
      for (const [key, before] of beforeTo) {
        const after = afterTo.get(key);
        expect(after).toBeDefined();
        if (before.at !== null && after?.at !== null && after !== undefined) {
          expect(Date.parse(after.at)).toBeGreaterThanOrEqual(Date.parse(before.at));
        }
        if (key.startsWith('document:') && before.state === 'deleted') {
          const incoming = fromStates.get(key);
          if (!incoming) expect(after).toEqual(before);
          else if (before.at !== null && incoming.at !== null && Date.parse(incoming.at) <= Date.parse(before.at)) {
            expect(after?.state).toBe('deleted');
          }
        }
      }
      const secondComp = compareItems(afterTo, fromStates);
      expect(secondComp.mergeKeys).toEqual([]);
      expect((await planChanges(PRODUCT_SOURCES, rawFilesView(toFiles), portableSourceFromRaw(fromFiles), secondComp.mergeKeys, now)).size).toBe(0);
    } else {
      for (const key of prevTargetPresentDocs) {
        if (!fromFiles.has(documentPath(key))) {
          expect(toFiles.has(documentPath(key))).toBe(false);
          expect(toFiles.has(trashPath(key)), `replace must trash removed doc ${documentId(key)}`).toBe(true);
        }
      }
      const secondComp = compareItems(afterTo, fromStates);
      expect([secondComp.replaceKeys, secondComp.mergeKeys]).toEqual([[], []]);
    }
  });
}

const convergeMergeCommand = vaultCommand('convergeMerge(A <-> B)', async (model, real) => {
  await runRealExchange(real.files.B, real.files.A, 'merge', tick(model));
  const t2 = tick(model);
  await runRealExchange(real.files.A, real.files.B, 'merge', t2);
  assertVaultFilesValid(real.files.A);
  assertVaultFilesValid(real.files.B);

  const statesA = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(real.files.A));
  const statesB = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(real.files.B));
  const compAB = compareItems(statesA, statesB);
  const compBA = compareItems(statesB, statesA);
  expect([compAB.mergeKeys, compAB.replaceKeys, compAB.localNewer]).toEqual([[], [], 0]);
  expect([compBA.mergeKeys, compBA.replaceKeys, compBA.localNewer]).toEqual([[], [], 0]);
  expect((await planChanges(PRODUCT_SOURCES, rawFilesView(real.files.A), portableSourceFromRaw(real.files.B), compAB.mergeKeys, t2)).size).toBe(0);
});

const deviceArb = fc.constantFrom<DeviceName>('A', 'B');
const docIndexArb = fc.integer({ min: 0, max: DOC_POOL.length - 1 });
const subIndexArb = fc.integer({ min: 0, max: SUB_POOL.length - 1 });
const titleArb = fc.constantFrom(...TITLES);
const bodyArb = fc.constantFrom(...BODIES);
const statusArb = fc.constantFrom(...STATUSES);
const intervalArb = fc.constantFrom(...INTERVALS);

const vaultCommandArb = fc.commands(
  [fc.oneof(
    { weight: 4, arbitrary: fc.tuple(deviceArb, docIndexArb, titleArb, statusArb, bodyArb).map(([d, i, t, s, b]) => addDocCommand(d, i, t, s, b)) },
    { weight: 4, arbitrary: fc.tuple(deviceArb, docIndexArb, titleArb, statusArb).map(([d, i, t, s]) => editDocCommand(d, i, t, s)) },
    { weight: 3, arbitrary: fc.tuple(deviceArb, docIndexArb).map(([d, i]) => trashDocCommand(d, i)) },
    { weight: 2, arbitrary: fc.tuple(deviceArb, docIndexArb).map(([d, i]) => restoreDocCommand(d, i)) },
    { weight: 3, arbitrary: fc.tuple(deviceArb, docIndexArb).map(([d, i]) => purgeDocCommand(d, i)) },
    { weight: 4, arbitrary: fc.tuple(deviceArb, subIndexArb, titleArb, fc.boolean(), intervalArb, statusArb, fc.boolean()).map(([d, i, t, e, iv, s, ap]) => upsertSubCommand(d, i, t, e, iv, s, ap)) },
    { weight: 2, arbitrary: fc.tuple(deviceArb, subIndexArb).map(([d, i]) => removeSubCommand(d, i)) },
    { weight: 5, arbitrary: fc.tuple(deviceArb, fc.constantFrom<ImportMode>('merge', 'replace')).map(([from, mode]) => exchangeCommand(from, mode)) },
    { weight: 2, arbitrary: fc.constant(convergeMergeCommand) },
  )],
  { maxCommands: 36, size: 'max' },
);

function memoryPackageReader(source: FileSource): PackageReader {
  return {
    digest: 'memory-package-digest',
    manifest: { format: PACKAGE_FORMAT, formatVersion: FORMAT_VERSION, files: [] },
    has: (file) => source.has(file),
    paths: () => [...source.paths()],
    read: (file) => source.read(file),
    async extract(file, target) { await writeFile(target, await source.read(file), { flag: 'wx', mode: 0o600 }); },
    close: () => undefined,
  };
}

async function writeMemoryFilesToDisk(root: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
  for (const [relative, bytes] of files) {
    const target = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

async function snapshotDiskFiles(root: string): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  async function walk(current: string, prefix: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile()) result.set(relative, await readFile(full));
    }
  }
  await walk(root, '');
  return result;
}

async function diskPortableSource(root: string): Promise<FileSource> {
  const registered = await registeredFiles(root, PRODUCT_SOURCES);
  const map = new Map<string, Buffer>();
  for (const entry of registered.files) map.set(entry.path, 'bytes' in entry ? entry.bytes : await readFile(entry.absolute));
  return {
    paths: () => map.keys(),
    has: (file) => map.has(file),
    read: async (file) => {
      const value = map.get(file);
      if (!value) throw new Error(`Missing disk portable file: ${file}`);
      return value;
    },
  };
}

type FaultDocState = 'absent' | 'present_v1' | 'present_v2' | 'trashed' | 'purged';

const faultScenarioArb = fc.record({
  localDocs: fc.array(fc.constantFrom<FaultDocState>('absent', 'present_v1', 'trashed', 'purged'), { minLength: DOC_POOL.length, maxLength: DOC_POOL.length }),
  incomingDocs: fc.array(fc.constantFrom<FaultDocState>('absent', 'present_v2', 'purged'), { minLength: DOC_POOL.length, maxLength: DOC_POOL.length }),
  hasLocalSub: fc.boolean(),
  hasIncomingSub: fc.boolean(),
  mode: fc.constantFrom<ImportMode>('merge', 'replace'),
});

function buildFaultVaultMap(
  docStates: readonly FaultDocState[], hasSub: boolean, subTitle: string,
  subUpdatedAt: string, docBaseAt: string, docNewerAt: string,
): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  const purged: PurgedRecord[] = [];
  docStates.forEach((state, idx) => {
    const key = DOC_POOL[idx]!;
    if (state === 'present_v1') map.set(documentPath(key), renderDocument(key, 'Local Title', 'published', 'Local Body', docBaseAt));
    else if (state === 'present_v2') map.set(documentPath(key), renderDocument(key, 'Incoming Title', 'draft', 'Incoming Body', docNewerAt));
    else if (state === 'trashed') {
      const trashed = editDocumentText(renderDocument(key, 'Local Title', 'published', 'Local Body', docBaseAt).toString('utf8'), { deletedAt: docBaseAt });
      map.set(trashPath(key), Buffer.from(trashed!, 'utf8'));
    } else if (state === 'purged') purged.push({ ...key, purgedAt: docNewerAt });
  });
  if (purged.length > 0) map.set(PURGED_FILE, Buffer.from(`${JSON.stringify(purgedToJson(purged), null, 2)}\n`, 'utf8'));
  if (hasSub) {
    const def = subDef('youtube');
    const row = makeSubscriptionRecord({
      type: 'youtube', id: 'UC_MODEL_01', title: subTitle, enabled: true, intervalMinutes: 60,
      documentStatus: 'published', addedAt: docBaseAt, updatedAt: subUpdatedAt, lastCheckedAt: null, autoPausedAt: null,
    });
    map.set(def.storage.subscriptionsFile, Buffer.from(`${JSON.stringify(subscriptionsToJson(def, undefined, [row], []), null, 2)}\n`, 'utf8'));
  }
  return map;
}

describe('vault-merge two-device black-box invariants', () => {
  it('converges bidirectionally, stays idempotent, keeps timestamps monotonic and deletions dead, and trashes removed docs on replace', async () => {
    await fc.assert(
      fc.asyncProperty(vaultCommandArb, async (commands) => {
        await fc.asyncModelRun(
          () => ({ model: { clockSec: 0 }, real: { files: { A: new Map<string, Buffer>(), B: new Map<string, Buffer>() } } }),
          commands,
        );
      }),
      propertyOptions(60),
    );
  });
});

describe('stageImport place fault injection on real temp directory', () => {
  it('always removes staging folders, keeps every remaining file valid without dropping active docs, and converges on retry', async () => {
    const options = propertyOptions(15);
    const cappedOptions = { ...options, numRuns: Math.min(options.numRuns ?? 15, 80) };
    await fc.assert(
      fc.asyncProperty(faultScenarioArb, async (scenario) => {
        const cleanRoot = await mkdtemp(path.join(tmpdir(), 'xr-stage-clean-'));
        try {
          const tOld = '2026-10-01T00:00:00.000Z';
          const tNew = '2026-10-02T00:00:00.000Z';
          const tNow = '2026-10-03T00:00:00.000Z';
          const localMap = buildFaultVaultMap(scenario.localDocs, scenario.hasLocalSub, 'Local Channel', tOld, tOld, tOld);
          const incomingPortable = portableSourceFromRaw(
            buildFaultVaultMap(scenario.incomingDocs, scenario.hasIncomingSub, 'Incoming Channel', tNew, tOld, tNew),
          );

          await writeMemoryFilesToDisk(cleanRoot, localMap);
          const beforeSnapshot = await snapshotDiskFiles(cleanRoot);
          const incomingStates = await itemStates(PRODUCT_SOURCES, incomingPortable);
          const keys = chosenKeys(compareItems(await itemStates(PRODUCT_SOURCES, await diskPortableSource(cleanRoot)), incomingStates), scenario.mode);
          const changes = await planChanges(PRODUCT_SOURCES, vaultFiles(cleanRoot), incomingPortable, keys, tNow);
          if (changes.size === 0) return;

          const log = recordingLog();
          const cleanProgress: Array<[number, number]> = [];
          await (await stageImport(cleanRoot, PRODUCT_SOURCES, memoryPackageReader(incomingPortable), changes, log))
            .place((done, total) => cleanProgress.push([done, total]));
          expect(cleanProgress).toEqual(Array.from({ length: changes.size }, (_, idx) => [idx + 1, changes.size]));
          const expectedCleanStates = await itemStates(PRODUCT_SOURCES, await diskPortableSource(cleanRoot));

          const origPlace = VaultFileWriter.prototype.place;
          const origRemove = VaultFileWriter.prototype.remove;
          for (let failAt = 1; failAt <= changes.size; failAt += 1) {
            const stepRoot = await mkdtemp(path.join(tmpdir(), 'xr-stage-step-'));
            try {
              await writeMemoryFilesToDisk(stepRoot, localMap);
              let step = 0;
              const placeSpy = vi.spyOn(VaultFileWriter.prototype, 'place').mockImplementation(async function (this: VaultFileWriter, ...args) {
                step += 1;
                if (step === failAt) throw new Error(`Injected place I/O failure at step ${step}`);
                return origPlace.apply(this, args);
              });
              const removeSpy = vi.spyOn(VaultFileWriter.prototype, 'remove').mockImplementation(async function (this: VaultFileWriter, ...args) {
                step += 1;
                if (step === failAt) throw new Error(`Injected place I/O failure at step ${step}`);
                return origRemove.apply(this, args);
              });
              try {
                const staged = await stageImport(stepRoot, PRODUCT_SOURCES, memoryPackageReader(incomingPortable), changes, log);
                await expect(staged.place(() => undefined)).rejects.toThrow(`Injected place I/O failure at step ${failAt}`);
              } finally {
                placeSpy.mockRestore();
                removeSpy.mockRestore();
              }

              expect((await readdir(stepRoot)).filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);
              assertVaultFilesValid(await snapshotDiskFiles(stepRoot));
              for (const key of DOC_POOL) {
                const activePath = documentPath(key);
                if (beforeSnapshot.has(activePath)) {
                  const kept = existsSync(path.join(stepRoot, ...activePath.split('/'))) || existsSync(path.join(stepRoot, ...trashPath(key).split('/')));
                  expect(kept, `document ${documentId(key)} vanished at step ${failAt}`).toBe(true);
                }
              }

              const retryKeys = chosenKeys(compareItems(await itemStates(PRODUCT_SOURCES, await diskPortableSource(stepRoot)), incomingStates), scenario.mode);
              const retryChanges = await planChanges(PRODUCT_SOURCES, vaultFiles(stepRoot), incomingPortable, retryKeys, tNow);
              if (retryChanges.size > 0) {
                await (await stageImport(stepRoot, PRODUCT_SOURCES, memoryPackageReader(incomingPortable), retryChanges, log)).place(() => undefined);
              }
              expect((await readdir(stepRoot)).filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);
              assertVaultFilesValid(await snapshotDiskFiles(stepRoot));
              expect(await itemStates(PRODUCT_SOURCES, await diskPortableSource(stepRoot))).toEqual(expectedCleanStates);
            } finally {
              await rm(stepRoot, { recursive: true, force: true });
            }
          }
        } finally {
          await rm(cleanRoot, { recursive: true, force: true });
        }
      }),
      cappedOptions,
    );
  });
});
