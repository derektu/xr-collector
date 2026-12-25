// Broken, an Agent cannot create a note, a created note is missing from reads, the list or search, a blank
// title creates a note, or an unauthorized request creates one.
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { fakeSearch } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TOKEN = 'note-secret';
const agent = { authorization: `Bearer ${TOKEN}` };

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-document-notes-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => new Date('2026-11-01T00:00:00.000Z') });
  const search = fakeSearch(root);
  const events: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = [];
  const documents = new DocumentService(vault, search, { log: recordingLog(), recordEvent: (entry) => events.push(entry) });
  const http = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents, search }, listener: { agentAuthorize: acceptsBearer(TOKEN) } });
  cleanup.push(() => http.close());
  const noteFiles = async () => {
    try { return await readdir(path.join(root, 'documents', 'note')); } catch { return []; }
  };
  return { http, events, noteFiles };
}

describe('creating a note over HTTP', () => {
  it('creates a draft note an authorized Agent sends, which reads, lists and searches like any document', async () => {
    const { http, events } = await setup();

    const created = await http.inject({ method: 'POST', url: '/api/documents', headers: agent, payload: { title: '  會議筆記  ', bodyMarkdown: '討論了獨特字詞。' } });

    expect(created.statusCode).toBe(201);
    const document = created.json().document as SavedDocument;
    expect(document).toMatchObject({
      type: 'Note', sourceType: 'note', title: '會議筆記', bodyMarkdown: '討論了獨特字詞。', status: 'draft', sourceUrl: null, publisher: null,
      collectedAt: '2026-11-01T00:00:00.000Z', details: null,
    });
    expect(document.id).toBe(`note:${document.sourceId}`);
    expect(document.revision).toMatch(/^[0-9a-f]{64}$/u);
    const read = await http.inject({ url: `/api/documents/${encodeURIComponent(document.id)}`, headers: agent });
    expect(read.json().document).toEqual(document);
    const listed = await http.inject({ url: '/api/documents?sourceType=note', headers: agent });
    expect(listed.json().documents.map((entry: { id: string }) => entry.id)).toEqual([document.id]);
    expect(listed.json().documents[0]).not.toHaveProperty('revision');
    const found = await http.inject({ url: `/api/search?q=${encodeURIComponent('獨特字詞')}`, headers: agent });
    expect(found.json().hits.map((hit: { id: string }) => hit.id)).toEqual([document.id]);
    expect(events.map(({ eventType, documentId }) => [eventType, documentId])).toEqual([['document.created', document.id]]);
  });

  it('saves the status the request names', async () => {
    const { http } = await setup();
    const created = await http.inject({ method: 'POST', url: '/api/documents', headers: agent, payload: { title: '正式筆記', bodyMarkdown: '', status: 'published' } });
    expect(created.json().document).toMatchObject({ status: 'published', bodyMarkdown: '' });
  });

  it('creates nothing for an unauthorized request, a blank or multi-line title, a missing title or body, or an unknown status', async () => {
    const { http, noteFiles } = await setup();

    const refused = await http.inject({ method: 'POST', url: '/api/documents', payload: { title: '未授權', bodyMarkdown: '' } });
    expect([refused.statusCode, refused.json().error.code]).toEqual([401, 'unauthorized']);
    for (const payload of [{ title: ' ', bodyMarkdown: '' }, { title: '兩\n行', bodyMarkdown: '' }, { bodyMarkdown: '' }, { title: '標題' },
      { title: '標題', bodyMarkdown: '', status: 'final' }]) {
      const response = await http.inject({ method: 'POST', url: '/api/documents', headers: agent, payload });
      expect([response.statusCode, response.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
    expect(await noteFiles()).toEqual([]);
  });
});
