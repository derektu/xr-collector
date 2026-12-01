// Broken, a trashed document still shows in the list, the source counts, search or an Agent's reads, a restored one
// cannot be found, or an Agent cannot manage the trash while an unauthorized request can.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Collector } from '../../../../src/domain/vault/documents/collector.js';
import type { SearchResponse, TranscriptSearch } from '../../../../src/shared/api/search-types.js';
import { transcriptDocument } from '../../../../src/domain/sources/youtube/server.js';
import { ManagedTranscriptSearch } from '../../../../src/domain/search/managed-transcript-search.js';
import { MeilisearchBackend } from '../../../../src/domain/search/meilisearch-backend.js';
import { startMeilisearchProcess } from '../../../../src/domain/search/meilisearch-process.js';
import { loadSearchLexicon } from '../../../../src/domain/search/search-lexicon.js';
import { createHttpApp } from '../../../../src/transport/server/app.js';
import { MarkdownVault } from '../../../../src/domain/vault/documents/markdown-vault.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { video } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { bundledLexicon, bundledMeilisearch, REAL_ENGINE_TAG } from '../../../support/real-engine.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';
import { eventually } from '../../../support/wait.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TOKEN = 'trash-secret';
const agent = { authorization: `Bearer ${TOKEN}` };
const IDS = ['trashaaaaa1', 'trashaaaaa2', 'trashaaaaa3'] as const;
const encoded = (sourceId: string) => encodeURIComponent(`youtube:${sourceId}`);

async function setup(search?: { current: TranscriptSearch | null }) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-trash-routes-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const vault = new MarkdownVault(new VaultFileWriter(root, PRODUCT_SOURCES));
  for (const id of IDS) await vault.add(transcriptDocument(video(id, { channelId: 'UC-trash', bodyMarkdown: `${id} 談果園觀測站 orchard。` })));
  const collector = new Collector(vault, search ? {
    index: (document) => search.current!.index(document), remove: (id) => search.current!.remove(id),
  } : undefined, { log: recordingLog() });
  return { root, vault, collector };
}

async function app(collector: Collector, search?: TranscriptSearch) {
  const created = await createHttpApp({ sources: PRODUCT_SOURCES, collector, ...(search ? { search } : {}), agentAuthorize: acceptsBearer(TOKEN) });
  cleanup.push(() => created.close());
  return created;
}

describe('the trash for an Agent (#8)', () => {
  it('lists, reads, restores, purges and empties the trash and reads and writes the retention, and refuses each without the key', async () => {
    const { collector } = await setup();
    const http = await app(collector);
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = agent) => {
      const response = await http.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      return { status: response.statusCode, body: response.json() as Record<string, unknown> & { error?: { code: string } } };
    };
    const unauthorized = [
      ['GET', '/api/trash'], ['GET', `/api/trash/${encoded(IDS[0])}`], ['POST', `/api/trash/${encoded(IDS[0])}/restore`],
      ['DELETE', `/api/trash/${encoded(IDS[0])}`], ['DELETE', '/api/trash'], ['GET', '/api/trash-retention'], ['PUT', '/api/trash-retention'],
    ] as const;
    for (const id of IDS) expect((await call('DELETE', `/api/documents/${encoded(id)}`)).status).toBe(200);
    for (const [method, url] of unauthorized) {
      expect((await call(method, url, method === 'PUT' ? { retentionDays: 7 } : undefined, {})).status, `${method} ${url}`).toBe(401);
    }

    const listed = await call('GET', '/api/trash');
    expect((listed.body.documents as Array<{ id: string; deletedAt: string }>).map((document) => document.id).sort()).toEqual(IDS.map((id) => `youtube:${id}`));
    expect((await call('GET', `/api/trash/${encoded(IDS[0])}`)).body).toMatchObject({ document: { id: `youtube:${IDS[0]}`, bodyMarkdown: expect.stringContaining('果園'), deletedAt: expect.any(String) } });
    expect((await call('GET', `/api/documents/${encoded(IDS[0])}`)).body.error?.code).toBe('document_deleted');

    expect((await call('POST', `/api/trash/${encoded(IDS[0])}/restore`)).body).toMatchObject({ document: { id: `youtube:${IDS[0]}`, status: 'published' } });
    expect((await call('GET', '/api/documents')).body.total).toBe(1);
    expect((await call('POST', `/api/trash/${encoded(IDS[0])}/restore`)).body.error?.code).toBe('document_not_found');

    expect((await call('DELETE', `/api/trash/${encoded(IDS[1])}`)).body).toMatchObject({ purged: { id: `youtube:${IDS[1]}`, purgedAt: expect.any(String) } });
    expect((await call('GET', `/api/trash/${encoded(IDS[1])}`)).body.error?.code).toBe('document_not_found');
    expect((await call('GET', `/api/documents/${encoded(IDS[1])}`)).body.error?.code).toBe('document_deleted');
    expect((await call('DELETE', '/api/trash')).body).toEqual({ purged: 1 });
    expect((await call('GET', '/api/trash')).body).toEqual({ documents: [] });

    expect((await call('GET', '/api/trash-retention')).body).toEqual({ retentionDays: 30 });
    expect((await call('PUT', '/api/trash-retention', { retentionDays: 90 })).body).toEqual({ retentionDays: 90 });
    expect((await call('GET', '/api/trash-retention')).body).toEqual({ retentionDays: 90 });
    for (const retentionDays of [14, '30', null]) {
      expect((await call('PUT', '/api/trash-retention', { retentionDays })).body.error?.code, String(retentionDays)).toBe('invalid_request');
    }
    expect((await call('GET', '/api/trash-retention')).body).toEqual({ retentionDays: 90 });
  });
});

describe('a trashed document in reads and search (#2)', { tags: [REAL_ENGINE_TAG] }, () => {
  it('leaves the list, the source counts, search and Agent reads while in the trash, and search finds it again once restored', async () => {
    const searchRef: { current: TranscriptSearch | null } = { current: null };
    const { root, vault, collector } = await setup(searchRef);
    const databasePath = path.join(root, '..', `${path.basename(root)}-search`);
    cleanup.push(() => rm(databasePath, { recursive: true, force: true }));
    const engine = await startMeilisearchProcess({ binaryPath: bundledMeilisearch, databasePath });
    cleanup.push(() => engine.close());
    const search = new ManagedTranscriptSearch(
      new MeilisearchBackend({ sources: PRODUCT_SOURCES, baseUrl: engine.url, apiKey: engine.apiKey, lexicon: await loadSearchLexicon(bundledLexicon) }),
      async () => Promise.all((await vault.list()).map(async (document) => (await vault.read(document.id))!)),
      recordingLog(),
      { load: async () => ({ lastRebuiltAt: null }), save: async () => undefined },
    );
    await search.start();
    searchRef.current = search;
    const http = await app(collector, search);
    const get = async <T>(url: string) => (await http.inject({ url, headers: agent })).json() as T;
    const hits = async () => (await get<SearchResponse>('/api/search?q=果園')).hits.map((hit) => hit.id).sort();
    const target = `youtube:${IDS[0]}`;
    expect(await hits()).toEqual(IDS.map((id) => `youtube:${id}`));

    expect((await http.inject({ method: 'DELETE', url: `/api/documents/${encoded(IDS[0])}`, headers: agent })).statusCode).toBe(200);

    expect((await get<{ documents: Array<{ id: string }>; total: number }>('/api/documents')).documents.map((document) => document.id)).not.toContain(target);
    expect((await get<{ sources: { total: number } }>('/api/documents/sources')).sources.total).toBe(2);
    expect((await get<{ status: { vaultDocuments: number } }>('/api/search/status')).status.vaultDocuments).toBe(2);
    expect(await hits()).not.toContain(target);
    expect((await get<{ error: { code: string } }>(`/api/documents/${encoded(IDS[0])}`)).error.code).toBe('document_deleted');

    expect((await http.inject({ method: 'POST', url: `/api/trash/${encoded(IDS[0])}/restore`, headers: agent })).statusCode).toBe(200);

    await eventually(async () => expect(await hits()).toContain(target));
    expect((await get<{ total: number }>('/api/documents')).total).toBe(3);
  });
});
