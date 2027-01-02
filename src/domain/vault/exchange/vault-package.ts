import { createHash } from 'node:crypto';
import { close as closeFile, createReadStream, createWriteStream, existsSync, open as openFile } from 'node:fs';
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import yazl from 'yazl';
import type { SourceRegistry } from '../../../shared/sources/source-registry.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import { errorCode } from '../../../shared/lib/errors.js';
import { isRecord } from '../../../shared/lib/records.js';
import { PURGED_FILE, purgedFromJson, purgedToJson } from '../documents/purged-documents.js';
import type { PurgedRecord } from '../../../shared/documents/document-types.js';
import { documentId } from '../../../shared/documents/document-id.js';
import { documentKeyFromPath, documentPath, documentPathFromId } from '../documents/document-paths.js';
import { listTrash, parseDocument, readEveryDocument } from '../documents/markdown-vault.js';
import { FORMAT_VERSION } from '../vault-directory.js';
import type { FileSource, LocalFiles } from './vault-merge.js';

export const PACKAGE_FORMAT = 'xr-collector-package';
export const MANIFEST = 'manifest.json';

function settingsFiles(sources: SourceRegistry): string[] {
  return [...sources.subscriptionDefinitions.map((definition) => definition.urlCollection.subscription.storage.subscriptionsFile), sources.schedule.file, PURGED_FILE];
}

export interface PackageSummary { documents: number; subscriptions: number; deletions: number }
export interface ManifestFile { path: string; size: number; sha256: string }
export interface PackageSource { vaultId: string; machine: string; folderName?: string }
export interface PackageManifest {
  format: typeof PACKAGE_FORMAT;
  formatVersion: number;
  exportedAt?: string;
  createdBy?: string;
  source?: PackageSource;
  summary?: PackageSummary;
  files: ManifestFile[];
}

function invalid(message: string): never {
  throw new CollectorError('invalid_request', message);
}

export function machineName(): string {
  const configured = process.env.XR_COLLECTOR_MACHINE_NAME?.trim();
  return configured || hostname().replace(/\.local$/iu, '') || '這台電腦';
}

export function packagePath(sources: SourceRegistry, value: string): boolean {
  return documentKeyFromPath(sources, value) !== null || settingsFiles(sources).includes(value);
}

export type RegisteredFile = { path: string; absolute: string } | { path: string; bytes: Buffer };

export interface RegisteredFiles {
  files: RegisteredFile[];
  summary: PackageSummary;
}

export async function registeredFiles(root: string, sources: SourceRegistry): Promise<RegisteredFiles> {
  const documents = await readEveryDocument(root, sources);
  const deletions = await portableDeletions(root, sources, new Set(documents.map((document) => document.id)));
  const files: RegisteredFile[] = [];
  for (const document of documents) {
    const file = documentPathFromId(sources, document.id);
    if (!file) continue;
    const absolute = await regularFile(root, file);
    if (absolute) files.push({ path: file, absolute });
  }
  let subscriptions: number | null = null;
  const subscriptionFiles = new Map(sources.exchange.files().map((exchange) => [exchange.file, exchange]));
  for (const file of settingsFiles(sources)) {
    if (file === PURGED_FILE) {
      if (deletions.length) files.push({ path: file, bytes: Buffer.from(`${JSON.stringify(purgedToJson(deletions), null, 2)}\n`) });
      continue;
    }
    const absolute = await regularFile(root, file);
    if (!absolute) continue;
    const exchange = subscriptionFiles.get(file);
    if (exchange) subscriptions = (subscriptions ?? 0) + exchange.read(JSON.parse(await readFile(absolute, 'utf8'))).subscriptions.length;
    files.push({ path: file, absolute });
  }
  return {
    files,
    summary: { documents: documents.length, subscriptions: subscriptions ?? 0, deletions: deletions.length },
  };
}

async function portableDeletions(root: string, sources: SourceRegistry, present: Set<string>): Promise<PurgedRecord[]> {
  const records = new Map<string, PurgedRecord>();
  const purgedFile = await regularFile(root, PURGED_FILE);
  const purged = purgedFile ? purgedFromJson(JSON.parse(await readFile(purgedFile, 'utf8')), sources) : [];
  for (const record of purged) records.set(documentId(record), record);
  for (const document of await listTrash(root, sources)) {
    records.set(document.id, { sourceType: document.sourceType, sourceId: document.sourceId, purgedAt: document.deletedAt });
  }
  return [...records].filter(([id]) => !present.has(id)).map(([, record]) => record);
}

export function vaultFiles(root: string): LocalFiles {
  const absolute = (file: string) => path.join(root, ...file.split('/'));
  return { has: (file) => existsSync(absolute(file)), read: (file) => readFile(absolute(file)) };
}

async function regularFile(root: string, relative: string): Promise<string | null> {
  const absolute = path.join(root, relative);
  try {
    if (!(await lstat(absolute)).isFile()) invalid(`知識庫檔案不是一般檔案，無法匯出：${relative}`);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  return absolute;
}

class Measure extends Transform {
  readonly hash = createHash('sha256');
  size = 0;
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.size += chunk.length;
    this.hash.update(chunk);
    done(null, chunk);
  }
}

export async function writePackage(
  root: string, sources: SourceRegistry, file: string, info: { createdBy?: string; exportedAt?: Date; source?: PackageSource } = {},
): Promise<void> {
  const registered = await registeredFiles(root, sources);
  const zip = new yazl.ZipFile();
  const output = zip.outputStream;
  if (!(output instanceof Readable)) throw new Error('yazl outputStream is not a Readable stream');
  const handle = await open(file, 'wx', 0o600);
  zip.on('error', (error: Error) => output.destroy(error));
  const mtime = info.exportedAt ?? new Date();
  const rows: ManifestFile[] = [];
  for (const entry of registered.files) {
    zip.addReadStreamLazy(entry.path, { mtime }, (done) => {
      const measure = new Measure();
      measure.on('end', () => rows.push({ path: entry.path, size: measure.size, sha256: measure.hash.digest('hex') }));
      const source = 'bytes' in entry ? Readable.from([entry.bytes]) : createReadStream(entry.absolute);
      source.on('error', (error: Error) => measure.destroy(
        new CollectorError('invalid_request', `知識庫檔案在匯出途中無法讀取，請稍後再試：${entry.path}`, { cause: error })));
      // External: yazl does not listen for errors of the streams it reads: https://github.com/thejoshwolfe/yazl/blob/3.3.1/index.js#L59-L79
      measure.on('error', (error: Error) => output.destroy(error));
      done(null, source.pipe(measure));
    });
  }
  zip.addReadStreamLazy(MANIFEST, { mtime }, (done) => {
    const manifest: PackageManifest = {
      format: PACKAGE_FORMAT, formatVersion: FORMAT_VERSION,
      ...(info.exportedAt ? { exportedAt: info.exportedAt.toISOString() } : {}), ...(info.createdBy ? { createdBy: info.createdBy } : {}),
      ...(info.source ? { source: info.source } : {}),
      summary: registered.summary, files: rows,
    };
    done(null, Readable.from([Buffer.from(JSON.stringify(manifest))]));
  });
  zip.end();
  try {
    await pipeline(output, handle.createWriteStream());
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface PackageReader {
  digest: string;
  manifest: PackageManifest;
  has(file: string): boolean;
  paths(): string[];
  read(file: string): Promise<Buffer>;
  extract(file: string, target: string): Promise<void>;
  close(): void;
}

function openFd(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    openFile(file, 'r', (error, fd) => {
      if (error) reject(error);
      else resolve(fd);
    });
  });
}

function closeFd(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    closeFile(fd, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function fdSha256(fd: number): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream('', { fd, start: 0, autoClose: false }), async (source: AsyncIterable<Buffer>) => {
    for await (const chunk of source) hash.update(chunk);
  });
  return hash.digest('hex');
}

export async function openPackage(file: string, sources: SourceRegistry): Promise<PackageReader> {
  const fd = await openFd(file);
  let digest: string;
  let zip: yauzl.ZipFile;
  try {
    digest = await fdSha256(fd);
    try {
      zip = await yauzl.fromFdPromise(fd, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true });
    } catch {
      invalid('這不是 XR Collector 的匯出檔（無法以 zip 讀取）。');
    }
  } catch (error) {
    await closeFd(fd).catch(() => undefined);
    throw error;
  }
  try {
    const entries = new Map<string, yauzl.Entry>();
    try {
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName;
        if (name.endsWith('/') || entry.isEncrypted() || !entry.canDecodeFileData()) invalid('匯出檔含有無法處理的項目。');
        entries.set(name, entry);
      }
    } catch (error) {
      if (error instanceof CollectorError) throw error;
      invalid('匯出檔已損壞或含有不安全的路徑。');
    }
    const manifestEntry = entries.get(MANIFEST);
    if (!manifestEntry) invalid('這不是 XR Collector 的匯出檔（缺少 manifest.json）。');
    const manifest = parseManifest(await readEntry(zip, manifestEntry), sources);
    const rows = new Map<string, { row: ManifestFile; entry: yauzl.Entry }>();
    for (const row of manifest.files) {
      const entry = entries.get(row.path);
      if (!entry) invalid(`匯出檔缺少 manifest 列出的檔案：${row.path}`);
      if (entry.uncompressedSize !== row.size) invalid(`匯出檔的內容與 manifest 不一致：${row.path}`);
      rows.set(row.path, { row, entry });
    }
    for (const name of entries.keys()) {
      if (name !== MANIFEST && !rows.has(name)) invalid(`匯出檔含有 manifest 沒有列出的項目：${name}`);
    }
    const open = async (name: string): Promise<{ stream: Readable; measure: Measure; row: ManifestFile }> => {
      const listed = rows.get(name);
      if (!listed) throw new Error(`Not in the package: ${name}`);
      const { row, entry } = listed;
      const stream = await zip.openReadStreamPromise(entry);
      const measure = new Measure();
      return { stream, measure, row };
    };
    const verify = (measure: Measure, row: ManifestFile) => {
      if (measure.size !== row.size || measure.hash.digest('hex') !== row.sha256) invalid(`匯出檔的內容與 manifest 不一致：${row.path}`);
    };
    return {
      digest,
      manifest,
      has: (name) => rows.has(name),
      paths: () => [...rows.keys()],
      async read(name) {
        const { stream, measure, row } = await open(name);
        const chunks: Buffer[] = [];
        try {
          await pipeline(stream, measure, async (source: AsyncIterable<Buffer>) => { for await (const chunk of source) chunks.push(chunk); });
        } catch (error) {
          if (error instanceof CollectorError) throw error;
          invalid(`匯出檔已損壞：${name}`);
        }
        verify(measure, row);
        return Buffer.concat(chunks);
      },
      async extract(name, target) {
        const { stream, measure, row } = await open(name);
        try {
          await pipeline(stream, measure, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
          verify(measure, row);
        } catch (error) {
          await rm(target, { force: true }).catch(() => undefined);
          if (error instanceof CollectorError || errorCode(error)) throw error;
          invalid(`匯出檔已損壞：${name}`);
        }
      },
      close: () => zip.close(),
    };
  } catch (error) {
    zip.close();
    throw error;
  }
}

async function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of await zip.openReadStreamPromise(entry) as AsyncIterable<Buffer>) chunks.push(chunk);
  } catch {
    invalid('匯出檔已損壞。');
  }
  return Buffer.concat(chunks);
}

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function parseManifest(bytes: Buffer, sources: SourceRegistry): PackageManifest {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { invalid('匯出檔的 manifest.json 格式無效。'); }
  if (!isRecord(value) || value.format !== PACKAGE_FORMAT) invalid('這不是 XR Collector 的匯出檔。');
  const formatVersion = value.formatVersion;
  if (!isSafeInteger(formatVersion) || formatVersion < 1 || formatVersion > FORMAT_VERSION) invalid('不支援這個匯出檔的格式版本。');
  if (!Array.isArray(value.files)) invalid('匯出檔的 manifest.json 格式無效。');
  const files: ManifestFile[] = [];
  for (const row of value.files) {
    if (!isRecord(row) || typeof row.path !== 'string' || !packagePath(sources, row.path)) {
      invalid(`匯出檔含有不支援的路徑：${isRecord(row) && typeof row.path === 'string' ? row.path : '(無效)'}`);
    }
    if (!isSafeInteger(row.size) || row.size < 0) invalid(`匯出檔中的檔案大小無效：${row.path}`);
    if (typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(row.sha256)) invalid(`匯出檔中的校驗碼無效：${row.path}`);
    files.push({ path: row.path, size: row.size, sha256: row.sha256 });
  }
  const source = value.source;
  const summary = value.summary;
  return {
    format: PACKAGE_FORMAT, formatVersion,
    ...(typeof value.exportedAt === 'string' ? { exportedAt: value.exportedAt } : {}),
    ...(typeof value.createdBy === 'string' ? { createdBy: value.createdBy } : {}),
    ...(isRecord(source) && typeof source.vaultId === 'string' && typeof source.machine === 'string'
      ? { source: {
        vaultId: source.vaultId, machine: source.machine, ...(typeof source.folderName === 'string' ? { folderName: source.folderName } : {}),
      } } : {}),
    ...(isRecord(summary) && isSafeInteger(summary.documents) && isSafeInteger(summary.subscriptions) && isSafeInteger(summary.deletions)
      ? { summary: { documents: summary.documents, subscriptions: summary.subscriptions, deletions: summary.deletions } } : {}),
    files,
  };
}

export async function checkPackageContent(reader: PackageReader, sources: SourceRegistry): Promise<void> {
  const json = async (file: string) => (reader.has(file) ? JSON.parse((await reader.read(file)).toString('utf8')) as unknown : undefined);
  let records;
  try { records = purgedFromJson(await json(PURGED_FILE), sources); } catch (error) {
    if (error instanceof CollectorError) throw error;
    invalid('匯出檔中的刪除紀錄格式無效。');
  }
  if (records.some((record) => reader.has(documentPath(record)))) invalid('匯出檔中同一份文件同時有內容與刪除紀錄。');
  const exchange = sources.exchange;
  const types = [];
  try {
    for (const { file, read } of exchange.files()) types.push(read(await json(file)));
    exchange.checkSchedule(await json(sources.schedule.file));
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    invalid('匯出檔中的訂閱或排程設定格式無效。');
  }
  for (const { subscriptions, removals } of types) {
    const ids = new Set<string>();
    for (const subscription of subscriptions) {
      if (ids.has(subscription.id)) invalid(`匯出檔中的訂閱 ID 重複：${subscription.id}`);
      ids.add(subscription.id);
    }
    const removed = new Set<string>();
    for (const record of removals) {
      if (ids.has(record.id) || removed.has(record.id)) invalid(`匯出檔中的訂閱與移除紀錄重複：${record.id}`);
      removed.add(record.id);
    }
  }
  for (const file of reader.paths()) {
    const key = documentKeyFromPath(sources, file);
    if (!key) continue;
    const bytes = await reader.read(file);
    let document;
    try { document = parseDocument(sources, bytes.toString('utf8')); } catch { invalid(`匯出檔中的文件格式無效：${file}`); }
    if (document.id !== documentId(key) || document.sourceType !== key.sourceType || document.sourceId !== key.sourceId
      || typeof document.title !== 'string' || (document.publisher !== null && typeof document.publisher.name !== 'string')
      || typeof document.collectedAt !== 'string' || (document.sourceUrl !== null && typeof document.sourceUrl !== 'string')) {
      invalid(`匯出檔中的文件格式無效：${file}`);
    }
  }
}

export async function unpackPackage(
  reader: PackageReader, destination: string, progress: (done: number, total: number) => void,
): Promise<void> {
  const files = reader.paths();
  for (const [index, file] of files.entries()) {
    const target = path.join(destination, file);
    await mkdir(path.dirname(target), { recursive: true });
    await reader.extract(file, target);
    progress(index + 1, files.length);
  }
}

export function registeredSource(registered: RegisteredFiles): FileSource {
  const files = new Map(registered.files.map((file) => [file.path, file]));
  return {
    paths: () => files.keys(),
    has: (file) => files.has(file),
    read: async (file) => {
      const entry = files.get(file);
      if (!entry) throw new Error(`Not a registered file: ${file}`);
      return 'bytes' in entry ? entry.bytes : readFile(entry.absolute);
    },
  };
}
