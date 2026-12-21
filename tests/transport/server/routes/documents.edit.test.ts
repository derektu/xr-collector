// Broken, a saved edit does not reach the file or search, an edit overwrites a change made meanwhile, a
// publish saves the content but not the status or the other way round, a trashed document changes, or an
// unauthorized request edits a document.
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import type { Change } from '../../../../src/shared/api/changes.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { transcriptDocument } from '../../../../src/domain/sources/youtube/server.js';
import { createTestHttpApp } from '../../../support/api-routes.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { video } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { acceptsBearer } from '../../../support/agent-access.js';
import { recordingLog } from '../../../support/log.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TOKEN = 'edit-secret';
const agent = { authorization: `Bearer ${TOKEN}` };
const documentUrl = (id: string) => `/api/documents/${encodeURIComponent(id)}`;
const ID = 'youtube:edit0000001';

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-document-edit-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const clock = { now: new Date('2026-11-01T00:00:00.000Z') };
  const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now });
  await vault.add(transcriptDocument(video('edit0000001', { bodyMarkdown: '\\>\\> 第一段 \\[music\\]。\n\n第二段。' })));
  await vault.add(transcriptDocument(video('edit0000002', { bodyMarkdown: '會被刪除的文件。' })));
  const events: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = [];
  const changes: Change[] = [];
  const indexed: SavedDocument[] = [];
  const documents = new DocumentService(vault, { index: async (document) => { indexed.push(document); } }, {
    log: recordingLog(), recordEvent: (entry) => events.push(entry), noteChange: (change) => changes.push(change),
  });
  const http = await createTestHttpApp({ sources: PRODUCT_SOURCES, vault: { documents }, listener: { agentAuthorize: acceptsBearer(TOKEN) } });
  cleanup.push(() => http.close());
  const file = path.join(root, 'documents', 'youtube', 'edit0000001.md');
  return { http, clock, documents, events, changes, indexed, file };
}

describe('editing a document over HTTP', () => {
  it('writes the title and body an authorized Agent sends, stamps updated_at, indexes the new text and records the edit', async () => {
    const { http, clock, events, changes, indexed, file } = await setup();
    const loaded = (await http.inject({ url: documentUrl(ID), headers: agent })).json().document as SavedDocument;
    expect(loaded.updatedAt).toBe(loaded.collectedAt);
    const before = await readFile(file, 'utf8');

    const refused = await http.inject({ method: 'PATCH', url: documentUrl(ID), payload: { title: '未授權', updatedAt: loaded.updatedAt } });
    expect([refused.statusCode, refused.json().error.code]).toEqual([401, 'unauthorized']);
    expect(await readFile(file, 'utf8')).toBe(before);

    clock.now = new Date('2026-11-02T00:00:00.000Z');
    const long = `${'長段落。'.repeat(20_000)}`;
    const saved = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent,
      payload: { title: '  新標題  ', bodyMarkdown: `\\>> 第一段 \\[music]。\n\n${long}\n`, updatedAt: loaded.updatedAt },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().document).toMatchObject({ id: ID, title: '新標題', updatedAt: '2026-11-02T00:00:00.000Z', bodyMarkdown: `\\>\\> 第一段 \\[music\\]。\n\n${long}` });

    const text = await readFile(file, 'utf8');
    expect(text).toContain('\ntitle: 新標題\n');
    expect(text).toContain('  updated_at: 2026-11-02T00:00:00.000Z\n');
    expect(text.endsWith(`\n\n\\>\\> 第一段 \\[music\\]。\n\n${long}\n`)).toBe(true);
    expect((await http.inject({ url: documentUrl(ID), headers: agent })).json().document).toMatchObject({ title: '新標題', updatedAt: '2026-11-02T00:00:00.000Z' });
    expect(indexed.map((document) => [document.id, document.title, document.bodyMarkdown.endsWith(long)])).toEqual([[ID, '新標題', true]]);
    expect(changes).toEqual([{ kind: 'document', id: ID }]);
    expect(events.map(({ eventType, documentId }) => [eventType, documentId])).toEqual([['document.edited', ID]]);
  });

  it('leaves the file, updated_at, search and activity alone when the title and body sent say what the document already says', async () => {
    const { http, clock, events, changes, indexed, file } = await setup();
    const loaded = (await http.inject({ url: documentUrl(ID), headers: agent })).json().document as SavedDocument;
    const before = await readFile(file, 'utf8');
    clock.now = new Date('2026-11-02T00:00:00.000Z');

    const resent = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent,
      payload: { title: loaded.title, bodyMarkdown: '\\>> 第一段 \\[music]。\n\n第二段。\n', updatedAt: loaded.updatedAt },
    });
    expect(resent.statusCode).toBe(200);
    expect(resent.json().document.updatedAt).toBe(loaded.updatedAt);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect([indexed, changes, events]).toEqual([[], [], []]);
  });

  it('refuses an edit started from an older version with document_changed and leaves the file as the newer change wrote it', async () => {
    const { http, clock, documents, file } = await setup();
    const loaded = await documents.read(ID);
    clock.now = new Date('2026-11-02T00:00:00.000Z');
    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', updatedAt: loaded.updatedAt });
    const newer = await readFile(file, 'utf8');

    const stale = await http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { bodyMarkdown: '舊版本的修改。', updatedAt: loaded.updatedAt } });
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'document_changed']);
    expect(await readFile(file, 'utf8')).toBe(newer);
  });

  it('writes content and status in one write when an edit publishes, recording the edit and the status change', async () => {
    const { http, clock, documents, events, indexed, file } = await setup();
    await documents.setStatus(ID, 'draft');
    events.length = 0;
    indexed.length = 0;
    const draft = await documents.read(ID);
    clock.now = new Date('2026-11-03T00:00:00.000Z');

    const published = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: '發布的標題', status: 'published', updatedAt: draft.updatedAt },
    });

    expect(published.statusCode).toBe(200);
    expect(published.json().document).toMatchObject({ title: '發布的標題', status: 'published', updatedAt: '2026-11-03T00:00:00.000Z' });
    const text = await readFile(file, 'utf8');
    expect([text.includes('\ntitle: 發布的標題\n'), text.includes('\nstatus: published\n')]).toEqual([true, true]);
    expect(indexed.map((document) => [document.title, document.status])).toEqual([['發布的標題', 'published']]);
    expect(events.map(({ eventType, detail }) => [eventType, detail])).toEqual([['document.edited', undefined], ['document.status_changed', 'published']]);
  });

  it('changes only the status when the content sent is what the document already says', async () => {
    const { http, clock, events, file } = await setup();
    const loaded = (await http.inject({ url: documentUrl(ID), headers: agent })).json().document as SavedDocument;
    const before = await readFile(file, 'utf8');
    clock.now = new Date('2026-11-03T00:00:00.000Z');

    const drafted = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: loaded.title, status: 'draft', updatedAt: loaded.updatedAt },
    });

    expect(drafted.json().document).toMatchObject({ status: 'draft', updatedAt: '2026-11-03T00:00:00.000Z' });
    const after = await readFile(file, 'utf8');
    expect(after.split('\n---\n')[1]).toBe(before.split('\n---\n')[1]);
    expect(after).toContain('\nstatus: draft\n');
    expect(events.map(({ eventType }) => eventType)).toEqual(['document.status_changed']);
  });

  it('leaves content and status alone when an edit that publishes started from an older version', async () => {
    const { http, clock, documents, file } = await setup();
    await documents.setStatus(ID, 'draft');
    const loaded = await documents.read(ID);
    clock.now = new Date('2026-11-04T00:00:00.000Z');
    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', updatedAt: loaded.updatedAt });
    const newer = await readFile(file, 'utf8');

    const stale = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { bodyMarkdown: '舊版本的修改。', status: 'published', updatedAt: loaded.updatedAt },
    });

    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'document_changed']);
    expect(await readFile(file, 'utf8')).toBe(newer);
    expect((await documents.read(ID)).status).toBe('draft');
  });

  it('names a trashed or missing document and refuses an edit without a version or content', async () => {
    const { http, documents } = await setup();
    const trashed = await documents.read('youtube:edit0000002');
    await documents.delete(trashed.id);
    const deleted = await http.inject({ method: 'PATCH', url: documentUrl(trashed.id), headers: agent, payload: { title: '改', updatedAt: trashed.updatedAt } });
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);
    const missing = await http.inject({ method: 'PATCH', url: documentUrl('youtube:zzzzzzzzzzz'), headers: agent, payload: { title: '改', updatedAt: trashed.updatedAt } });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);

    const { updatedAt } = await documents.read(ID);
    for (const payload of [{ title: '改' }, { updatedAt }, { title: ' ', updatedAt }, { title: '兩\n行', updatedAt }, { title: 1, updatedAt }, { bodyMarkdown: null, updatedAt }, { status: 'final', updatedAt }]) {
      const response = await http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload });
      expect([response.statusCode, response.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
  });
});
