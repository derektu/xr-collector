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
import type { ChangeCounts, ImportMode } from '../../../../src/shared/vault/vault-types.js';
import { recordingLog } from '../../../support/log.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { propertyOptions } from '../../../support/property.js';

type DeviceName = 'A' | 'B';
type SubSourceType = 'youtube' | 'rss';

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

function subKey(type: SubSourceType, id: string): string {
  return `${type}:${id}`;
}

function subDef(type: SubSourceType) {
  return PRODUCT_SOURCES.requireSubscribing(type).urlCollection.subscription;
}

function subFilePath(type: SubSourceType): string {
  return subDef(type).storage.subscriptionsFile;
}

function makeDocCapture(key: DocumentKey, title: string, body: string): NewDocument {
  if (key.sourceType === 'youtube') {
    return {
      sourceType: 'youtube',
      key: key.sourceId,
      sourceUrl: `https://www.youtube.com/watch?v=${key.sourceId}`,
      title,
      publisher: { id: 'UC_MODEL_01', name: '測試頻道' },
      publishedAt: '2026-09-01T00:00:00.000Z',
      contentExtent: 'full',
      details: { languageCode: 'zh-Hant', languageName: '中文', subtitleKind: 'manual' },
      bodyMarkdown: body,
    };
  }
  return {
    sourceType: 'rss',
    key: key.sourceId,
    sourceUrl: `https://feed.example/${key.sourceId}`,
    title,
    publisher: { id: 'feed-alpha', name: '測試站台' },
    publishedAt: '2026-09-01T00:00:00.000Z',
    contentExtent: 'full',
    details: null,
    bodyMarkdown: body,
  };
}

function renderDocument(key: DocumentKey, title: string, status: DocumentStatus, body: string, at: string): Buffer {
  const definition = PRODUCT_SOURCES.require(key.sourceType);
  const id = documentId(key);
  return Buffer.from(serializeDocument(definition, makeDocCapture(key, title, body), id, { status, collectedAt: at }), 'utf8');
}

function makeSubscriptionRecord(params: {
  type: SubSourceType;
  id: string;
  title: string;
  enabled: boolean;
  intervalMinutes: number;
  documentStatus: DocumentStatus;
  addedAt: string;
  updatedAt: string;
  lastCheckedAt: string | null;
  autoPausedAt: string | null;
}): SubscriptionRecord {
  return {
    id: params.id,
    title: params.title,
    url: params.type === 'youtube' ? `https://www.youtube.com/channel/${params.id}` : `https://feed.example/${params.id}/rss.xml`,
    enabled: params.autoPausedAt !== null ? false : params.enabled,
    addedAt: params.addedAt,
    updatedAt: params.updatedAt,
    settings: {
      intervalMinutes: params.intervalMinutes,
      backfillDays: 7,
      backfillMaxItems: 10,
      documentStatus: params.documentStatus,
    },
    nextCheckAt: params.enabled && params.autoPausedAt === null ? '2026-12-01T00:00:00.000Z' : null,
    lastDispatchedAt: null,
    lastCheckedAt: params.lastCheckedAt,
    checkFailures: params.autoPausedAt !== null
      ? { count: 5, since: params.addedAt, error: { code: 'network_error', message: 'failed' } }
      : null,
    autoPausedAt: params.autoPausedAt,
  };
}

type DocSlot =
  | { kind: 'present'; title: string; status: DocumentStatus; body: string; at: string }
  | { kind: 'trashed'; title: string; status: DocumentStatus; body: string; deletedAt: string }
  | { kind: 'purged'; purgedAt: string };

type SubSlot =
  | { kind: 'present'; record: SubscriptionRecord }
  | { kind: 'removed'; removal: SubscriptionRemoval };

interface DeviceModel {
  docs: Map<string, DocSlot>;
  subs: Map<string, SubSlot>;
}

interface TwoDeviceModel {
  clockSec: number;
  devices: Record<DeviceName, DeviceModel>;
}

interface TwoDeviceReal {
  files: Record<DeviceName, Map<string, Buffer>>;
}

function tick(model: TwoDeviceModel): string {
  model.clockSec += 1;
  return new Date(BASE_MS + model.clockSec * 1000).toISOString();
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
      continue;
    }
    const trashKey = documentKeyFromTrashPath(PRODUCT_SOURCES, relative);
    if (trashKey) {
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
    if (change === null) {
      target.delete(file);
    } else if ('incoming' in change) {
      target.set(file, Buffer.from(await incoming.read(change.incoming)));
    } else {
      target.set(file, Buffer.from(change.bytes));
    }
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

function readSubFile(files: ReadonlyMap<string, Buffer>, type: SubSourceType): {
  raw: unknown;
  rows: Map<string, SubscriptionRecord>;
  removals: Map<string, SubscriptionRemoval>;
} {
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
  files: Map<string, Buffer>,
  type: SubSourceType,
  raw: unknown,
  rows: ReadonlyMap<string, SubscriptionRecord>,
  removals: ReadonlyMap<string, SubscriptionRemoval>,
): void {
  const def = subDef(type);
  const next = subscriptionsToJson(def, raw, [...rows.values()], [...removals.values()]);
  files.set(def.storage.subscriptionsFile, Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8'));
}

function assertDeviceMatchesModel(device: DeviceName, model: DeviceModel, files: ReadonlyMap<string, Buffer>): void {
  const purgedMap = readPurgedMap(files);

  for (const key of DOC_POOL) {
    const id = documentId(key);
    const activePath = documentPath(key);
    const tPath = trashPath(key);
    const expected = model.docs.get(id);
    const hasActive = files.has(activePath);
    const hasTrash = files.has(tPath);
    const purgedRec = purgedMap.get(id);

    if (!expected) {
      expect(hasActive, `${device} unexpected active ${id}`).toBe(false);
      expect(hasTrash, `${device} unexpected trash ${id}`).toBe(false);
      expect(purgedRec, `${device} unexpected purged ${id}`).toBeUndefined();
    } else if (expected.kind === 'present') {
      expect(hasActive, `${device} missing active ${id}`).toBe(true);
      expect(hasTrash, `${device} stale trash ${id}`).toBe(false);
      expect(purgedRec, `${device} stale purged ${id}`).toBeUndefined();
      const parsed = parseDocument(PRODUCT_SOURCES, files.get(activePath)!.toString('utf8'));
      expect(parsed.title).toBe(expected.title);
      expect(parsed.status).toBe(expected.status);
      expect(parsed.bodyMarkdown).toBe(expected.body);
      expect(parsed.updatedAt).toBe(expected.at);
    } else if (expected.kind === 'trashed') {
      expect(hasActive, `${device} active should be gone for trashed ${id}`).toBe(false);
      expect(hasTrash, `${device} missing trash ${id}`).toBe(true);
      const parsed = parseTrashedDocument(PRODUCT_SOURCES, files.get(tPath)!.toString('utf8'));
      expect(parsed.title).toBe(expected.title);
      expect(parsed.status).toBe(expected.status);
      expect(parsed.bodyMarkdown).toBe(expected.body);
      expect(parsed.deletedAt).toBe(expected.deletedAt);
    } else {
      expect(hasActive, `${device} active should be gone for purged ${id}`).toBe(false);
      expect(hasTrash, `${device} trash should be gone for purged ${id}`).toBe(false);
      expect(purgedRec).toEqual({ sourceType: key.sourceType, sourceId: key.sourceId, purgedAt: expected.purgedAt });
    }
  }

  for (const { type, id } of SUB_POOL) {
    const { rows, removals } = readSubFile(files, type);
    const expected = model.subs.get(subKey(type, id));
    const actualRow = rows.get(id);
    const actualRem = removals.get(id);
    if (!expected) {
      expect(actualRow, `${device} unexpected sub ${type}:${id}`).toBeUndefined();
      expect(actualRem, `${device} unexpected removal ${type}:${id}`).toBeUndefined();
    } else if (expected.kind === 'present') {
      expect(actualRow).toEqual(expected.record);
      expect(actualRem).toBeUndefined();
    } else {
      expect(actualRow).toBeUndefined();
      expect(actualRem).toEqual(expected.removal);
    }
  }
}

function docPortableTime(slot: DocSlot): number {
  return Date.parse(slot.kind === 'present' ? slot.at : slot.kind === 'trashed' ? slot.deletedAt : slot.purgedAt);
}

function docSameContent(left: DocSlot, right: DocSlot): boolean {
  if (left.kind === 'present' && right.kind === 'present') {
    return left.title === right.title && left.status === right.status && left.body === right.body;
  }
  if (left.kind !== 'present' && right.kind !== 'present') {
    return docPortableTime(left) === docPortableTime(right);
  }
  return false;
}

function modelPersonEnabled(record: SubscriptionRecord): boolean {
  return record.enabled || record.autoPausedAt !== null;
}

function modelSubContentEqual(left: SubscriptionRecord, right: SubscriptionRecord): boolean {
  return left.title === right.title
    && left.url === right.url
    && modelPersonEnabled(left) === modelPersonEnabled(right)
    && JSON.stringify(left.settings) === JSON.stringify(right.settings);
}

function modelImportedSubscription(local: SubscriptionRecord | undefined, incoming: SubscriptionRecord): SubscriptionRecord {
  const incomingPersonEnabled = modelPersonEnabled(incoming);
  const incomingAutoPaused = !incoming.enabled && incoming.autoPausedAt !== null;
  const localAutoPaused = local !== undefined && !local.enabled && local.autoPausedAt !== null;
  const autoPausedAt = localAutoPaused && incomingPersonEnabled ? local.autoPausedAt : null;
  const enabled = autoPausedAt !== null ? false : incomingPersonEnabled;

  if (local) {
    return {
      ...local,
      title: incoming.title,
      url: incoming.url,
      settings: incoming.settings,
      updatedAt: incoming.updatedAt,
      enabled,
      nextCheckAt: null,
      lastDispatchedAt: null,
      autoPausedAt,
    };
  }
  return {
    ...incoming,
    enabled,
    checkFailures: incomingAutoPaused ? null : incoming.checkFailures,
    nextCheckAt: null,
    lastDispatchedAt: null,
    autoPausedAt: null,
  };
}

interface ExpectedComparison {
  merge: ChangeCounts;
  replace: ChangeCounts;
  localNewer: number;
}

function computeModelComparison(from: DeviceModel, to: DeviceModel): ExpectedComparison {
  const merge: ChangeCounts = {
    documents: { added: 0, updated: 0, removed: 0 },
    subscriptions: { added: 0, updated: 0, removed: 0 },
  };
  const replace: ChangeCounts = {
    documents: { added: 0, updated: 0, removed: 0 },
    subscriptions: { added: 0, updated: 0, removed: 0 },
  };
  let localNewer = 0;

  const tally = (
    bucket: ChangeCounts['documents'],
    leftPresent: boolean,
    rightPresent: boolean,
    rightDeleted: boolean,
  ): void => {
    if (leftPresent && rightPresent) bucket.updated += 1;
    else if (rightPresent) bucket.added += 1;
    else if (leftPresent || rightDeleted) bucket.removed += 1;
  };

  for (const key of DOC_POOL) {
    const id = documentId(key);
    const left = to.docs.get(id);
    const right = from.docs.get(id);
    if (!left && !right) continue;
    if (left && right && docSameContent(left, right)) continue;
    if (left && left.kind !== 'present' && !right) continue;

    const leftPresent = left?.kind === 'present';
    const rightPresent = right?.kind === 'present';
    const rightDeleted = right !== undefined && right.kind !== 'present';
    tally(replace.documents, leftPresent, rightPresent, rightDeleted);

    const mergeTakes = right !== undefined && (left === undefined || docPortableTime(right) > docPortableTime(left));
    if (mergeTakes) tally(merge.documents, leftPresent, rightPresent, rightDeleted);
    else if (leftPresent || rightPresent) localNewer += 1;
  }

  for (const { type, id } of SUB_POOL) {
    const k = subKey(type, id);
    const left = to.subs.get(k);
    const right = from.subs.get(k);
    if (!left && !right) continue;
    const sameSub = left !== undefined && right !== undefined && left.kind === right.kind && (
      left.kind === 'present' && right.kind === 'present'
        ? modelSubContentEqual(left.record, right.record)
        : left.kind === 'removed' && right.kind === 'removed' && left.removal.removedAt === right.removal.removedAt
    );
    if (sameSub) continue;

    const leftPresent = left?.kind === 'present';
    const rightPresent = right?.kind === 'present';
    const rightDeleted = right?.kind === 'removed';
    tally(replace.subscriptions, leftPresent, rightPresent, rightDeleted);

    const leftTime = left ? Date.parse(left.kind === 'present' ? left.record.updatedAt : left.removal.removedAt) : Number.NEGATIVE_INFINITY;
    const rightTime = right ? Date.parse(right.kind === 'present' ? right.record.updatedAt : right.removal.removedAt) : Number.NEGATIVE_INFINITY;
    const mergeTakes = right !== undefined && (left === undefined || rightTime > leftTime);
    if (mergeTakes) tally(merge.subscriptions, leftPresent, rightPresent, rightDeleted);
    else if (leftPresent || rightPresent) localNewer += 1;
  }

  return { merge, replace, localNewer };
}

function applyModelExchange(from: DeviceModel, to: DeviceModel, mode: ImportMode, now: string): void {
  for (const key of DOC_POOL) {
    const id = documentId(key);
    const left = to.docs.get(id);
    const right = from.docs.get(id);

    if (!left && !right) continue;
    if (left && right && docSameContent(left, right)) continue;
    if (left && left.kind !== 'present' && !right) continue;

    const shouldTake = mode === 'replace'
      ? true
      : right !== undefined && (left === undefined || docPortableTime(right) > docPortableTime(left));
    if (!shouldTake) continue;

    if (right?.kind === 'present') {
      to.docs.set(id, { ...right });
    } else {
      const deletedAt = right ? (right.kind === 'trashed' ? right.deletedAt : right.purgedAt) : now;
      if (left?.kind === 'present') {
        to.docs.set(id, { kind: 'trashed', title: left.title, status: left.status, body: left.body, deletedAt });
      } else if (left?.kind === 'trashed') {
        to.docs.set(id, { ...left, deletedAt });
      } else {
        to.docs.set(id, { kind: 'purged', purgedAt: deletedAt });
      }
    }
  }

  for (const { type, id } of SUB_POOL) {
    const k = subKey(type, id);
    const left = to.subs.get(k);
    const right = from.subs.get(k);

    if (!left && !right) continue;
    const sameSub = left !== undefined && right !== undefined && left.kind === right.kind && (
      left.kind === 'present' && right.kind === 'present'
        ? modelSubContentEqual(left.record, right.record)
        : left.kind === 'removed' && right.kind === 'removed' && left.removal.removedAt === right.removal.removedAt
    );
    if (sameSub) continue;

    const leftTime = left ? Date.parse(left.kind === 'present' ? left.record.updatedAt : left.removal.removedAt) : Number.NEGATIVE_INFINITY;
    const rightTime = right ? Date.parse(right.kind === 'present' ? right.record.updatedAt : right.removal.removedAt) : Number.NEGATIVE_INFINITY;
    const shouldTake = mode === 'replace'
      ? true
      : right !== undefined && (left === undefined || rightTime > leftTime);
    if (!shouldTake) continue;

    if (!right) {
      to.subs.delete(k);
    } else if (right.kind === 'present') {
      const localRecord = left?.kind === 'present' ? left.record : undefined;
      to.subs.set(k, { kind: 'present', record: modelImportedSubscription(localRecord, right.record) });
    } else {
      to.subs.set(k, { kind: 'removed', removal: { ...right.removal } });
    }
  }
}

async function runRealExchange(
  fromFiles: ReadonlyMap<string, Buffer>,
  toFiles: Map<string, Buffer>,
  mode: ImportMode,
  now: string,
): Promise<{
  beforeTo: ItemStates;
  fromStates: ItemStates;
  afterTo: ItemStates;
  comparison: ReturnType<typeof compareItems>;
  chosen: string[];
  changes: FileChanges;
}> {
  const incomingSource = portableSourceFromRaw(fromFiles);
  const localPortableBefore = portableSourceFromRaw(toFiles);
  const beforeTo = await itemStates(PRODUCT_SOURCES, localPortableBefore);
  const fromStates = await itemStates(PRODUCT_SOURCES, incomingSource);
  const comparison = compareItems(beforeTo, fromStates);
  const chosen = chosenKeys(comparison, mode);
  const changes = await planChanges(PRODUCT_SOURCES, rawFilesView(toFiles), incomingSource, chosen, now);
  await applyChangesToMemory(toFiles, incomingSource, changes);
  const afterTo = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(toFiles));
  return { beforeTo, fromStates, afterTo, comparison, chosen, changes };
}

class AddDocCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(
    private readonly device: DeviceName,
    private readonly docIndex: number,
    private readonly title: string,
    private readonly status: DocumentStatus,
    private readonly body: string,
  ) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const key = DOC_POOL[this.docIndex]!;
    const existing = model.devices[this.device].docs.get(documentId(key));
    return existing === undefined || existing.kind === 'purged';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const key = DOC_POOL[this.docIndex]!;
    const id = documentId(key);
    const at = tick(model);
    const files = real.files[this.device];

    files.set(documentPath(key), renderDocument(key, this.title, this.status, this.body, at));
    const purged = readPurgedMap(files);
    if (purged.delete(id)) writePurgedMap(files, purged);

    model.devices[this.device].docs.set(id, { kind: 'present', title: this.title, status: this.status, body: this.body, at });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    return `addDoc(${this.device}, ${documentId(DOC_POOL[this.docIndex]!)}, ${this.status})`;
  }
}

class EditDocCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(
    private readonly device: DeviceName,
    private readonly docIndex: number,
    private readonly title: string,
    private readonly status: DocumentStatus,
  ) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const key = DOC_POOL[this.docIndex]!;
    return model.devices[this.device].docs.get(documentId(key))?.kind === 'present';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const key = DOC_POOL[this.docIndex]!;
    const id = documentId(key);
    const at = tick(model);
    const files = real.files[this.device];
    const file = documentPath(key);

    const edited = editDocumentText(files.get(file)!.toString('utf8'), {
      title: this.title,
      status: this.status,
      updatedAt: at,
    });
    expect(edited).not.toBeNull();
    files.set(file, Buffer.from(edited!, 'utf8'));

    const previous = model.devices[this.device].docs.get(id)!;
    if (previous.kind !== 'present') throw new Error('Expected present doc');
    model.devices[this.device].docs.set(id, { ...previous, title: this.title, status: this.status, at });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    return `editDoc(${this.device}, ${documentId(DOC_POOL[this.docIndex]!)}, ${this.title}, ${this.status})`;
  }
}

class TrashDocCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(private readonly device: DeviceName, private readonly docIndex: number) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const key = DOC_POOL[this.docIndex]!;
    return model.devices[this.device].docs.get(documentId(key))?.kind === 'present';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const key = DOC_POOL[this.docIndex]!;
    const id = documentId(key);
    const deletedAt = tick(model);
    const files = real.files[this.device];
    const activeFile = documentPath(key);

    const trashedText = editDocumentText(files.get(activeFile)!.toString('utf8'), { deletedAt });
    expect(trashedText).not.toBeNull();
    files.set(trashPath(key), Buffer.from(trashedText!, 'utf8'));
    files.delete(activeFile);

    const previous = model.devices[this.device].docs.get(id)!;
    if (previous.kind !== 'present') throw new Error('Expected present doc');
    model.devices[this.device].docs.set(id, {
      kind: 'trashed',
      title: previous.title,
      status: previous.status,
      body: previous.body,
      deletedAt,
    });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    return `trashDoc(${this.device}, ${documentId(DOC_POOL[this.docIndex]!)})`;
  }
}

class RestoreDocCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(private readonly device: DeviceName, private readonly docIndex: number) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const key = DOC_POOL[this.docIndex]!;
    return model.devices[this.device].docs.get(documentId(key))?.kind === 'trashed';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const key = DOC_POOL[this.docIndex]!;
    const id = documentId(key);
    const restoredAt = tick(model);
    const files = real.files[this.device];
    const tPath = trashPath(key);

    const restoredText = editDocumentText(files.get(tPath)!.toString('utf8'), { deletedAt: null, updatedAt: restoredAt });
    expect(restoredText).not.toBeNull();
    files.set(documentPath(key), Buffer.from(restoredText!, 'utf8'));
    files.delete(tPath);

    const previous = model.devices[this.device].docs.get(id)!;
    if (previous.kind !== 'trashed') throw new Error('Expected trashed doc');
    model.devices[this.device].docs.set(id, {
      kind: 'present',
      title: previous.title,
      status: previous.status,
      body: previous.body,
      at: restoredAt,
    });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    return `restoreDoc(${this.device}, ${documentId(DOC_POOL[this.docIndex]!)})`;
  }
}

class PurgeDocCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(private readonly device: DeviceName, private readonly docIndex: number) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const key = DOC_POOL[this.docIndex]!;
    const slot = model.devices[this.device].docs.get(documentId(key));
    return slot !== undefined && slot.kind !== 'purged';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const key = DOC_POOL[this.docIndex]!;
    const id = documentId(key);
    const purgedAt = tick(model);
    const files = real.files[this.device];

    files.delete(documentPath(key));
    files.delete(trashPath(key));
    const purged = readPurgedMap(files);
    purged.set(id, { ...key, purgedAt });
    writePurgedMap(files, purged);

    model.devices[this.device].docs.set(id, { kind: 'purged', purgedAt });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    return `purgeDoc(${this.device}, ${documentId(DOC_POOL[this.docIndex]!)})`;
  }
}

class UpsertSubCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(
    private readonly device: DeviceName,
    private readonly subIndex: number,
    private readonly title: string,
    private readonly enabled: boolean,
    private readonly intervalMinutes: number,
    private readonly documentStatus: DocumentStatus,
    private readonly autoPaused: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const { type, id } = SUB_POOL[this.subIndex]!;
    const k = subKey(type, id);
    const now = tick(model);
    const files = real.files[this.device];
    const { raw, rows, removals } = readSubFile(files, type);

    const existing = rows.get(id);
    const autoPausedAt = this.autoPaused ? now : null;
    const candidate = makeSubscriptionRecord({
      type,
      id,
      title: this.title,
      enabled: this.autoPaused ? false : this.enabled,
      intervalMinutes: this.intervalMinutes,
      documentStatus: this.documentStatus,
      addedAt: existing?.addedAt ?? now,
      updatedAt: existing?.updatedAt ?? now,
      lastCheckedAt: existing?.lastCheckedAt ?? now,
      autoPausedAt,
    });
    const stamped = existing && modelSubContentEqual(existing, candidate)
      ? candidate
      : { ...candidate, updatedAt: now };

    rows.set(id, stamped);
    removals.delete(id);
    writeSubFile(files, type, raw, rows, removals);

    model.devices[this.device].subs.set(k, { kind: 'present', record: stamped });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    const { type, id } = SUB_POOL[this.subIndex]!;
    return `upsertSub(${this.device}, ${type}:${id}, enabled=${this.enabled}, autoPaused=${this.autoPaused})`;
  }
}

class RemoveSubCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(private readonly device: DeviceName, private readonly subIndex: number) {}

  check(model: Readonly<TwoDeviceModel>): boolean {
    const { type, id } = SUB_POOL[this.subIndex]!;
    return model.devices[this.device].subs.get(subKey(type, id))?.kind === 'present';
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const { type, id } = SUB_POOL[this.subIndex]!;
    const k = subKey(type, id);
    const removedAt = tick(model);
    const files = real.files[this.device];
    const { raw, rows, removals } = readSubFile(files, type);

    const existing = rows.get(id)!;
    rows.delete(id);
    const removal: SubscriptionRemoval = { id, title: existing.title, url: existing.url, removedAt };
    removals.set(id, removal);
    writeSubFile(files, type, raw, rows, removals);

    model.devices[this.device].subs.set(k, { kind: 'removed', removal });
    assertDeviceMatchesModel(this.device, model.devices[this.device], files);
  }

  toString(): string {
    const { type, id } = SUB_POOL[this.subIndex]!;
    return `removeSub(${this.device}, ${type}:${id})`;
  }
}

class ExchangeCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  constructor(
    private readonly from: DeviceName,
    private readonly mode: ImportMode,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const to: DeviceName = this.from === 'A' ? 'B' : 'A';
    const now = tick(model);
    const fromFiles = real.files[this.from];
    const toFiles = real.files[to];

    const prevTargetPresentDocs = DOC_POOL.filter((key) => toFiles.has(documentPath(key)));

    const expectedComparison = computeModelComparison(model.devices[this.from], model.devices[to]);
    const { beforeTo, fromStates, afterTo, comparison } = await runRealExchange(fromFiles, toFiles, this.mode, now);
    expect(comparison.merge).toEqual(expectedComparison.merge);
    expect(comparison.replace).toEqual(expectedComparison.replace);
    expect(comparison.localNewer).toBe(expectedComparison.localNewer);
    applyModelExchange(model.devices[this.from], model.devices[to], this.mode, now);

    assertDeviceMatchesModel(to, model.devices[to], toFiles);

    if (this.mode === 'merge') {
      for (const [key, before] of beforeTo) {
        const after = afterTo.get(key);
        expect(after).toBeDefined();
        if (before.at !== null && after?.at !== null && after !== undefined) {
          expect(Date.parse(after.at)).toBeGreaterThanOrEqual(Date.parse(before.at));
        }
        if (key.startsWith('document:') && before.state === 'deleted' && !fromStates.has(key)) {
          expect(after).toEqual(before);
        }
      }
      const secondComp = compareItems(afterTo, fromStates);
      expect(secondComp.mergeKeys).toEqual([]);
      const secondChanges = await planChanges(PRODUCT_SOURCES, rawFilesView(toFiles), portableSourceFromRaw(fromFiles), secondComp.mergeKeys, now);
      expect(secondChanges.size).toBe(0);
    } else {
      for (const key of prevTargetPresentDocs) {
        const id = documentId(key);
        if (!fromFiles.has(documentPath(key))) {
          expect(toFiles.has(documentPath(key))).toBe(false);
          expect(toFiles.has(trashPath(key)), `replace must trash removed doc ${id} instead of dropping it`).toBe(true);
        }
      }
      const secondComp = compareItems(afterTo, fromStates);
      expect(secondComp.replaceKeys).toEqual([]);
      expect(secondComp.mergeKeys).toEqual([]);
    }
  }

  toString(): string {
    const to: DeviceName = this.from === 'A' ? 'B' : 'A';
    return `exchange(${this.from} -> ${to}, ${this.mode})`;
  }
}

class ConvergeMergeCommand implements fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal> {
  check(): boolean {
    return true;
  }

  async run(model: TwoDeviceModel, real: TwoDeviceReal): Promise<void> {
    const t1 = tick(model);
    await runRealExchange(real.files.B, real.files.A, 'merge', t1);
    applyModelExchange(model.devices.B, model.devices.A, 'merge', t1);

    const t2 = tick(model);
    await runRealExchange(real.files.A, real.files.B, 'merge', t2);
    applyModelExchange(model.devices.A, model.devices.B, 'merge', t2);

    assertDeviceMatchesModel('A', model.devices.A, real.files.A);
    assertDeviceMatchesModel('B', model.devices.B, real.files.B);

    const statesA = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(real.files.A));
    const statesB = await itemStates(PRODUCT_SOURCES, portableSourceFromRaw(real.files.B));

    const compAB = compareItems(statesA, statesB);
    const compBA = compareItems(statesB, statesA);
    expect(compAB.mergeKeys).toEqual([]);
    expect(compAB.replaceKeys).toEqual([]);
    expect(compAB.localNewer).toBe(0);
    expect(compBA.mergeKeys).toEqual([]);
    expect(compBA.replaceKeys).toEqual([]);
    expect(compBA.localNewer).toBe(0);

    const thirdChanges = await planChanges(PRODUCT_SOURCES, rawFilesView(real.files.A), portableSourceFromRaw(real.files.B), compAB.mergeKeys, t2);
    expect(thirdChanges.size).toBe(0);
  }

  toString(): string {
    return 'convergeMerge(A <-> B)';
  }
}

const deviceArb = fc.constantFrom<DeviceName>('A', 'B');
const docIndexArb = fc.integer({ min: 0, max: DOC_POOL.length - 1 });
const subIndexArb = fc.integer({ min: 0, max: SUB_POOL.length - 1 });
const titleArb = fc.constantFrom(...TITLES);
const bodyArb = fc.constantFrom(...BODIES);
const statusArb = fc.constantFrom(...STATUSES);
const intervalArb = fc.constantFrom(...INTERVALS);

const weightedVaultCommandArb: fc.Arbitrary<fc.AsyncCommand<TwoDeviceModel, TwoDeviceReal>> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.tuple(deviceArb, docIndexArb, titleArb, statusArb, bodyArb)
      .map(([device, docIdx, title, status, body]) => new AddDocCommand(device, docIdx, title, status, body)),
  },
  {
    weight: 4,
    arbitrary: fc.tuple(deviceArb, docIndexArb, titleArb, statusArb)
      .map(([device, docIdx, title, status]) => new EditDocCommand(device, docIdx, title, status)),
  },
  {
    weight: 3,
    arbitrary: fc.tuple(deviceArb, docIndexArb)
      .map(([device, docIdx]) => new TrashDocCommand(device, docIdx)),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(deviceArb, docIndexArb)
      .map(([device, docIdx]) => new RestoreDocCommand(device, docIdx)),
  },
  {
    weight: 3,
    arbitrary: fc.tuple(deviceArb, docIndexArb)
      .map(([device, docIdx]) => new PurgeDocCommand(device, docIdx)),
  },
  {
    weight: 4,
    arbitrary: fc.tuple(deviceArb, subIndexArb, titleArb, fc.boolean(), intervalArb, statusArb, fc.boolean())
      .map(([device, subIdx, title, enabled, interval, docStatus, autoPaused]) =>
        new UpsertSubCommand(device, subIdx, title, enabled, interval, docStatus, autoPaused)),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(deviceArb, subIndexArb)
      .map(([device, subIdx]) => new RemoveSubCommand(device, subIdx)),
  },
  {
    weight: 5,
    arbitrary: fc.tuple(deviceArb, fc.constantFrom<ImportMode>('merge', 'replace'))
      .map(([from, mode]) => new ExchangeCommand(from, mode)),
  },
  {
    weight: 2,
    arbitrary: fc.constant(new ConvergeMergeCommand()),
  },
);

const vaultCommandArb = fc.commands([weightedVaultCommandArb], { maxCommands: 36, size: 'max' });

function memoryPackageReader(source: FileSource, failOnExtractStep?: number): PackageReader {
  let extractCount = 0;
  return {
    digest: 'memory-package-digest',
    manifest: { format: PACKAGE_FORMAT, formatVersion: FORMAT_VERSION, files: [] },
    has: (file) => source.has(file),
    paths: () => [...source.paths()],
    read: (file) => source.read(file),
    async extract(file, target) {
      extractCount += 1;
      if (failOnExtractStep !== undefined && extractCount === failOnExtractStep) {
        throw new Error(`Injected extract I/O failure at step ${extractCount}`);
      }
      const bytes = await source.read(file);
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    },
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
      if (entry.isDirectory()) {
        await walk(full, relative);
      } else if (entry.isFile()) {
        result.set(relative, await readFile(full));
      }
    }
  }
  await walk(root, '');
  return result;
}

async function diskPortableSource(root: string): Promise<FileSource> {
  const registered = await registeredFiles(root, PRODUCT_SOURCES);
  const map = new Map<string, Buffer>();
  for (const entry of registered.files) {
    map.set(entry.path, 'bytes' in entry ? entry.bytes : await readFile(entry.absolute));
  }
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

function assertDiskFilesValid(files: ReadonlyMap<string, Buffer>): void {
  for (const [relative, bytes] of files) {
    if (documentIdFromPath(PRODUCT_SOURCES, relative)) {
      parseDocument(PRODUCT_SOURCES, bytes.toString('utf8'));
    } else if (documentKeyFromTrashPath(PRODUCT_SOURCES, relative)) {
      parseTrashedDocument(PRODUCT_SOURCES, bytes.toString('utf8'));
    } else if (relative === PURGED_FILE) {
      purgedFromJson(JSON.parse(bytes.toString('utf8')), PRODUCT_SOURCES);
    } else {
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

type FaultDocState = 'absent' | 'present_v1' | 'present_v2' | 'trashed' | 'purged';

const faultScenarioArb = fc.record({
  localDocs: fc.array(fc.constantFrom<FaultDocState>('absent', 'present_v1', 'trashed', 'purged'), {
    minLength: DOC_POOL.length,
    maxLength: DOC_POOL.length,
  }),
  incomingDocs: fc.array(fc.constantFrom<FaultDocState>('absent', 'present_v2', 'purged'), {
    minLength: DOC_POOL.length,
    maxLength: DOC_POOL.length,
  }),
  hasLocalSub: fc.boolean(),
  hasIncomingSub: fc.boolean(),
  mode: fc.constantFrom<ImportMode>('merge', 'replace'),
  failPhase: fc.constantFrom<'extract' | 'place'>('extract', 'place'),
  failStepSeed: fc.integer({ min: 0, max: 20 }),
});

function buildFaultVaultMap(
  docStates: readonly FaultDocState[],
  hasSub: boolean,
  subTitle: string,
  subUpdatedAt: string,
  docBaseAt: string,
  docNewerAt: string,
): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  const purged: PurgedRecord[] = [];
  docStates.forEach((state, idx) => {
    const key = DOC_POOL[idx]!;
    if (state === 'present_v1') {
      map.set(documentPath(key), renderDocument(key, 'Local Title', 'published', 'Local Body', docBaseAt));
    } else if (state === 'present_v2') {
      map.set(documentPath(key), renderDocument(key, 'Incoming Title', 'draft', 'Incoming Body', docNewerAt));
    } else if (state === 'trashed') {
      const base = renderDocument(key, 'Local Title', 'published', 'Local Body', docBaseAt).toString('utf8');
      const trashed = editDocumentText(base, { deletedAt: docBaseAt });
      map.set(trashPath(key), Buffer.from(trashed!, 'utf8'));
    } else if (state === 'purged') {
      purged.push({ ...key, purgedAt: docNewerAt });
    }
  });
  if (purged.length > 0) {
    map.set(PURGED_FILE, Buffer.from(`${JSON.stringify(purgedToJson(purged), null, 2)}\n`, 'utf8'));
  }
  if (hasSub) {
    const def = subDef('youtube');
    const row = makeSubscriptionRecord({
      type: 'youtube',
      id: 'UC_MODEL_01',
      title: subTitle,
      enabled: true,
      intervalMinutes: 60,
      documentStatus: 'published',
      addedAt: docBaseAt,
      updatedAt: subUpdatedAt,
      lastCheckedAt: null,
      autoPausedAt: null,
    });
    map.set(def.storage.subscriptionsFile, Buffer.from(`${JSON.stringify(subscriptionsToJson(def, undefined, [row], []), null, 2)}\n`, 'utf8'));
  }
  return map;
}

describe('vault-merge two-device stateful model', () => {
  it('matches the independent reference model, preserves newer changes and keptDeletion, trashes removed docs on replace, and converges bidirectionally', async () => {
    await fc.assert(
      fc.asyncProperty(vaultCommandArb, async (commands) => {
        await fc.asyncModelRun(
          () => ({
            model: {
              clockSec: 0,
              devices: {
                A: { docs: new Map(), subs: new Map() },
                B: { docs: new Map(), subs: new Map() },
              },
            },
            real: {
              files: {
                A: new Map<string, Buffer>(),
                B: new Map<string, Buffer>(),
              },
            },
          }),
          commands,
        );
      }),
      propertyOptions(60),
    );
  });
});

describe('stageImport fault injection on real temp directory', () => {
  it('always removes staging folders, keeps every remaining file valid without dropping deleted docs, and converges on retry', async () => {
    const options = propertyOptions(15);
    const cappedOptions = { ...options, numRuns: Math.min(options.numRuns ?? 15, 80) };
    await fc.assert(
      fc.asyncProperty(faultScenarioArb, async (scenario) => {
        const root = await mkdtemp(path.join(tmpdir(), 'xr-stage-fault-'));
        const cleanRoot = await mkdtemp(path.join(tmpdir(), 'xr-stage-clean-'));
        try {
          const tOld = '2026-10-01T00:00:00.000Z';
          const tNew = '2026-10-02T00:00:00.000Z';
          const tNow = '2026-10-03T00:00:00.000Z';
          const localMap = buildFaultVaultMap(scenario.localDocs, scenario.hasLocalSub, 'Local Channel', tOld, tOld, tOld);
          const incomingRaw = buildFaultVaultMap(scenario.incomingDocs, scenario.hasIncomingSub, 'Incoming Channel', tNew, tOld, tNew);
          const incomingPortable = portableSourceFromRaw(incomingRaw);

          await writeMemoryFilesToDisk(root, localMap);
          await writeMemoryFilesToDisk(cleanRoot, localMap);

          const beforeSnapshot = await snapshotDiskFiles(root);
          const localBeforeStates = await itemStates(PRODUCT_SOURCES, await diskPortableSource(root));
          const incomingStates = await itemStates(PRODUCT_SOURCES, incomingPortable);
          const comparison = compareItems(localBeforeStates, incomingStates);
          const keys = chosenKeys(comparison, scenario.mode);
          const changes = await planChanges(PRODUCT_SOURCES, vaultFiles(root), incomingPortable, keys, tNow);
          if (changes.size === 0) return;

          const log = recordingLog();
          const cleanReader = memoryPackageReader(incomingPortable);
          const cleanProgress: Array<[number, number]> = [];
          const cleanStaged = await stageImport(cleanRoot, PRODUCT_SOURCES, cleanReader, changes, log);
          await cleanStaged.place((done, total) => cleanProgress.push([done, total]));
          expect(cleanProgress).toEqual(Array.from({ length: changes.size }, (_, idx) => [idx + 1, changes.size]));
          const expectedCleanStates = await itemStates(PRODUCT_SOURCES, await diskPortableSource(cleanRoot));

          const extractSteps = [...changes.values()].filter((change) => change !== null && 'incoming' in change).length;
          const useExtractFault = scenario.failPhase === 'extract' && extractSteps > 0;

          if (useExtractFault) {
            const failAt = (scenario.failStepSeed % extractSteps) + 1;
            const failingReader = memoryPackageReader(incomingPortable, failAt);
            await expect(stageImport(root, PRODUCT_SOURCES, failingReader, changes, log))
              .rejects.toThrow(`Injected extract I/O failure at step ${failAt}`);

            const rootEntries = await readdir(root);
            expect(rootEntries.filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);
            const afterExtractFail = await snapshotDiskFiles(root);
            expect(afterExtractFail).toEqual(beforeSnapshot);

            const retryLocalStates = await itemStates(PRODUCT_SOURCES, await diskPortableSource(root));
            const retryComparison = compareItems(retryLocalStates, incomingStates);
            const retryKeys = chosenKeys(retryComparison, scenario.mode);
            const retryChanges = await planChanges(PRODUCT_SOURCES, vaultFiles(root), incomingPortable, retryKeys, tNow);
            if (retryChanges.size > 0) {
              const retryStaged = await stageImport(root, PRODUCT_SOURCES, memoryPackageReader(incomingPortable), retryChanges, log);
              await retryStaged.place(() => undefined);
            }
            expect((await readdir(root)).filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);
            const finalSnapshot = await snapshotDiskFiles(root);
            assertDiskFilesValid(finalSnapshot);
            expect(await itemStates(PRODUCT_SOURCES, await diskPortableSource(root))).toEqual(expectedCleanStates);
          } else {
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

                const rootEntries = await readdir(stepRoot);
                expect(rootEntries.filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);

                const partialSnapshot = await snapshotDiskFiles(stepRoot);
                assertDiskFilesValid(partialSnapshot);

                for (const key of DOC_POOL) {
                  const activePath = documentPath(key);
                  if (beforeSnapshot.has(activePath)) {
                    const stillActive = existsSync(path.join(stepRoot, ...activePath.split('/')));
                    const inTrash = existsSync(path.join(stepRoot, ...trashPath(key).split('/')));
                    expect(stillActive || inTrash, `document ${documentId(key)} vanished during partial place at step ${failAt}`).toBe(true);
                  }
                }

                const retryLocalStates = await itemStates(PRODUCT_SOURCES, await diskPortableSource(stepRoot));
                const retryComparison = compareItems(retryLocalStates, incomingStates);
                const retryKeys = chosenKeys(retryComparison, scenario.mode);
                const retryChanges = await planChanges(PRODUCT_SOURCES, vaultFiles(stepRoot), incomingPortable, retryKeys, tNow);
                if (retryChanges.size > 0) {
                  const retryStaged = await stageImport(stepRoot, PRODUCT_SOURCES, memoryPackageReader(incomingPortable), retryChanges, log);
                  await retryStaged.place(() => undefined);
                }

                expect((await readdir(stepRoot)).filter((name) => name.startsWith('.xr-collector-import-'))).toEqual([]);
                const finalSnapshot = await snapshotDiskFiles(stepRoot);
                assertDiskFilesValid(finalSnapshot);
                expect(await itemStates(PRODUCT_SOURCES, await diskPortableSource(stepRoot))).toEqual(expectedCleanStates);
              } finally {
                await rm(stepRoot, { recursive: true, force: true });
              }
            }
          }
        } finally {
          await rm(root, { recursive: true, force: true });
          await rm(cleanRoot, { recursive: true, force: true });
        }
      }),
      cappedOptions,
    );
  });
});

