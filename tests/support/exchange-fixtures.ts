// Vaults, machines and workspaces for export and import tests, each in its own temporary folder.
import { memoryCatalogVault } from './document-vault-stubs.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonScheduleStore } from '../../src/domain/subscriptions/storage/schedule-store.js';
import { JsonSubscriptionStore } from '../../src/domain/subscriptions/storage/subscription-store.js';
import type { ImportMode } from '../../src/shared/vault/vault-types.js';
import type { SavedDocument } from '../../src/shared/documents/document-types.js';
import type { TranscriptSearch } from '../../src/shared/api/search-types.js';
import type { SubscriptionRecord } from '../../src/shared/subscriptions/subscription-types.js';
import { VaultSelection } from '../../src/domain/vault/vault-selection.js';
import { VaultWorkspace, type WorkspaceOptions } from '../../src/app/runtime/vault-workspace.js';
import { ActivityLog } from '../../src/domain/activity/activity-log.js';
import { Connectivity } from '../../src/domain/jobs/connectivity.js';
import { JobStore } from '../../src/domain/jobs/job-store.js';
import { CollectionPause } from '../../src/shared/jobs/collection-pause.js';
import { ensureMarker } from './package-fixtures.js';
import type { CapturedTranscript } from '../../src/domain/sources/youtube/adapter.js';
import { workspaceWithYouTube, type YouTubeTestSources } from './youtube-sources.js';
import { transcriptDocument } from '../../src/domain/sources/youtube/server.js';
import { VaultFileWriter } from '../../src/domain/vault/vault-files.js';
import type { SourceRegistry } from '../../src/shared/sources/source-registry.js';
import { PRODUCT_SOURCES } from './product-sources.js';
import { recordingLog } from './log.js';

const roots: string[] = [];
const workspaces: VaultWorkspace[] = [];
const connectivities: Connectivity[] = [];

/** Closes the workspaces and removes the folders a test made; call from `afterEach`. */
export async function cleanUp(): Promise<void> {
  for (const connectivity of connectivities.splice(0)) connectivity.close();
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close().catch(() => undefined)));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}

export async function temp(prefix = 'xr-exchange-'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

export const capture: CapturedTranscript = {
  videoId: 'dQw4w9WgXcQ', sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: '跨機測試', channelId: 'UC123', channelTitle: '測試頻道', publishedAt: null,
  languageCode: 'zh-Hant', languageName: '中文', subtitleKind: 'manual',
  bodyMarkdown: '獨立森林觀測資料。',
};

export const video = (videoId: string, overrides: Partial<CapturedTranscript> = {}): CapturedTranscript => ({
  ...capture, videoId, sourceUrl: `https://www.youtube.com/watch?v=${videoId}`, title: `影片 ${videoId}`, bodyMarkdown: `${videoId} 的字幕。`, ...overrides,
});

export const settings = { intervalMinutes: 60, backfillDays: 30, backfillMaxItems: 10, documentStatus: 'published' as const };

export function channel(id: string, overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  const addedAt = overrides.addedAt ?? '2026-09-18T00:00:00.000Z';
  return {
    id, title: `頻道 ${id}`, url: `https://www.youtube.com/channel/${id}`, enabled: true, addedAt, updatedAt: addedAt,
    settings, nextCheckAt: '2099-01-01T00:00:00.000Z', lastDispatchedAt: null, lastCheckedAt: null, checkFailures: null, autoPausedAt: null, ...overrides,
  };
}

/** A Vault with one document, one subscription and automatic collection on. */
export async function seed(root: string): Promise<void> {
  const files = new VaultFileWriter(root, PRODUCT_SOURCES);
  await memoryCatalogVault(files).add(transcriptDocument(capture));
  await new JsonSubscriptionStore(files, 'youtube').add(channel('UC123', { title: '測試頻道' }));
  await new JsonScheduleStore(files).save({ enabled: true });
}

/** A search over the documents of the Vault at `root`, as the types of `sources` read them. */
export function fakeSearch(root: string, sources: SourceRegistry = PRODUCT_SOURCES): TranscriptSearch {
  let docs: SavedDocument[] = [];
  return {
    status: () => ({ state: 'ready', indexedDocuments: docs.length, lastRebuiltAt: null }),
    async index(doc) { docs = [...docs.filter((existing) => existing.id !== doc.id), doc]; },
    async remove(id) { docs = docs.filter((doc) => doc.id !== id); },
    async rebuild() {
      const vault = memoryCatalogVault(new VaultFileWriter(root, sources));
      docs = (await Promise.all((await vault.versions()).map(({ id }) => vault.read(id)))).filter((doc): doc is SavedDocument => !!doc);
    },
    async search({ query }) {
      const hits = docs.filter((doc) => doc.bodyMarkdown.includes(query) || doc.title.includes(query)).map((doc) => ({ ...doc, snippet: doc.bodyMarkdown }));
      return { hits, total: hits.length, statusCounts: { draft: 0, published: 0 }, offset: 0, limit: 50 };
    },
  };
}

/** One machine: its Vault folder, its profile and its export folder. */
export interface Machine { name: string; root: string; vault: string; profile: string; exports: string; backups: string }

export async function machine(name: string, root?: string): Promise<Machine> {
  const base = root ?? await temp();
  const folder = path.join(base, name);
  await mkdir(folder, { recursive: true });
  return { name, root: base, vault: path.join(folder, 'Vault'), profile: path.join(folder, 'profile'), exports: path.join(folder, 'exports'), backups: path.join(folder, 'backups') };
}

/** Workspace options a test opens a Vault with; `createSearch: undefined` starts the real search engine. */
export type OpenOverrides = Omit<Partial<WorkspaceOptions>, 'createSearch'> & YouTubeTestSources & {
  createSearch?: WorkspaceOptions['createSearch'] | undefined;
};

/**
 * Opens the Vault the machine's selection names (its own Vault when none), as the runtime does at
 * startup, with the product's source types unless `overrides` name others.
 */
export async function open(at: Machine, overrides: OpenOverrides = {}, track = true): Promise<VaultWorkspace> {
  const sources = overrides.sources ?? PRODUCT_SOURCES;
  const selection = new VaultSelection(at.profile);
  const selected = await selection.read();
  if (!selected) await ensureMarker(at.vault);
  const { createSearch, ...rest }: OpenOverrides = {
    createSearch: async (destination) => { const search = fakeSearch(destination, sources); return { search, ready: () => search.rebuild(), close: async () => undefined }; },
    ...overrides,
  };
  const log = overrides.log ?? recordingLog();
  const jobStore = overrides.jobStore ?? JobStore.memory(sources, ActivityLog.memory({ log }), log);
  const pause = overrides.pause ?? new CollectionPause();
  const connectivity = overrides.connectivity ?? new Connectivity({ pause });
  if (!overrides.connectivity) connectivities.push(connectivity);
  const workspace = await VaultWorkspace.open(workspaceWithYouTube({
    sources, log, jobStore, pause, connectivity, noteChange: () => undefined, onAutoPaused: () => undefined,
    root: selected ?? at.vault, selection, createdBy: 'XR Collector test',
    exportFolder: at.exports, backupFolder: at.backups, capture: { capture: async (target) => video(target.videoId) },
    channelSource: { resolve: async () => ({ id: 'UC123', title: '測試頻道', url: 'https://www.youtube.com/channel/UC123' }), listVideos: async () => [] },
    searchLexicon: '', searchData: path.join(at.profile, 'search'), catalogData: path.join(at.profile, 'catalog'),
    ...rest,
    ...(createSearch ? { createSearch } : {}),
  }));
  if (track) workspaces.push(workspace);
  return workspace;
}

/** Writes package bytes to a file and returns its path. */
export async function fileOf(folder: string, name: string, bytes: Buffer): Promise<string> {
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, name);
  await writeFile(file, bytes);
  return file;
}

/** Exports the active Vault to `file` and returns the written export path. */
export async function exportFile(workspace: VaultWorkspace, file: string): Promise<string> {
  return (await workspace.operations.exportTo(file)).result.exportPath;
}

/** Previews and applies an import, returning the preview and the final status. */
export async function importFile(workspace: VaultWorkspace, file: string, mode: ImportMode = 'merge') {
  const preview = await workspace.operations.previewImport(file);
  workspace.operations.applyImport(preview.id, mode);
  await workspace.operations.finished();
  return { preview, status: workspace.operations.status() };
}
