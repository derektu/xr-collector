// Broken, a saved edit does not reach the file or search, an edit overwrites a change made meanwhile, a
// publish saves the content but not the status or the other way round, a trashed document changes, or an
// unauthorized request edits a document.
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import type { Change } from '../../../../src/shared/api/changes.js';
import type { SavedDocument } from '../../../../src/shared/documents/document-types.js';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { transcriptDocument } from '../../../support/youtube-documents.js';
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
    expect(loaded.revision).toMatch(/^[0-9a-f]{64}$/u);
    const before = await readFile(file, 'utf8');

    const refused = await http.inject({ method: 'PATCH', url: documentUrl(ID), payload: { title: '未授權', revision: loaded.revision } });
    expect([refused.statusCode, refused.json().error.code]).toEqual([401, 'unauthorized']);
    expect(await readFile(file, 'utf8')).toBe(before);

    clock.now = new Date('2026-11-02T00:00:00.000Z');
    const long = `${'長段落。'.repeat(20_000)}`;
    const saved = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent,
      payload: { title: '  新標題  ', bodyMarkdown: `\\>> 第一段 \\[music]。\n\n${long}\n`, revision: loaded.revision },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().document).toMatchObject({ id: ID, title: '新標題', updatedAt: '2026-11-02T00:00:00.000Z', bodyMarkdown: `\\>\\> 第一段 \\[music\\]。\n\n${long}` });
    expect(saved.json().document.revision).toMatch(/^[0-9a-f]{64}$/u);
    expect(saved.json().document.revision).not.toBe(loaded.revision);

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
      payload: { title: loaded.title, bodyMarkdown: '\\>> 第一段 \\[music]。\n\n第二段。\n', revision: loaded.revision },
    });
    expect(resent.statusCode).toBe(200);
    expect(resent.json().document.updatedAt).toBe(loaded.updatedAt);
    expect(resent.json().document.revision).toBe(loaded.revision);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect([indexed, changes, events]).toEqual([[], [], []]);
  });

  it('refuses an edit started from an older version with document_changed and leaves the file as the newer change wrote it', async () => {
    const { http, clock, documents, file } = await setup();
    const loaded = await documents.read(ID);
    clock.now = new Date('2026-11-02T00:00:00.000Z');
    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', revision: loaded.revision });
    const newer = await readFile(file, 'utf8');

    const stale = await http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { bodyMarkdown: '舊版本的修改。', revision: loaded.revision } });
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'document_changed']);
    expect(await readFile(file, 'utf8')).toBe(newer);
  });

  it('rejects edits after an external disk modification even when updated_at stays unchanged or the edit matches current content', async () => {
    const { http, documents, file, events, indexed } = await setup();
    const loaded = await documents.read(ID);
    const external = (await readFile(file, 'utf8')).replace('第二段。', '外部直接改寫的第二段。');
    await writeFile(file, external);

    const changedEdit = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent,
      payload: { bodyMarkdown: '\\>\\> 第一段 \\[music\\]。\n\n舊版修改。', revision: loaded.revision },
    });
    expect([changedEdit.statusCode, changedEdit.json().error.code]).toEqual([409, 'document_changed']);

    const noopEdit = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent,
      payload: { title: loaded.title, status: loaded.status, revision: loaded.revision },
    });
    expect([noopEdit.statusCode, noopEdit.json().error.code]).toEqual([409, 'document_changed']);
    expect(await readFile(file, 'utf8')).toBe(external);
    expect([events, indexed]).toEqual([[], []]);
  });

  it('allows only the first concurrent edit with the same revision and rejects the second with document_changed', async () => {
    const { http, documents, file } = await setup();
    const loaded = await documents.read(ID);

    const [first, second] = await Promise.all([
      http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: '並發修改一', revision: loaded.revision } }),
      http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: '並發修改二', revision: loaded.revision } }),
    ]);

    const sorted = [first, second].sort((a, b) => a.statusCode - b.statusCode);
    expect(sorted[0]!.statusCode).toBe(200);
    expect(sorted[0]!.json().document.revision).not.toBe(loaded.revision);
    expect([sorted[1]!.statusCode, sorted[1]!.json().error.code]).toEqual([409, 'document_changed']);
    const winnerTitle = sorted[0]!.json().document.title as string;
    expect(await readFile(file, 'utf8')).toContain(`\ntitle: ${winnerTitle}\n`);
  });

  it('writes content and status in one write when an edit publishes, recording the edit and the status change', async () => {
    const { http, clock, documents, events, indexed, file } = await setup();
    const initial = await documents.read(ID);
    await documents.setStatus(ID, 'draft', initial.revision);
    events.length = 0;
    indexed.length = 0;
    const draft = await documents.read(ID);
    clock.now = new Date('2026-11-03T00:00:00.000Z');

    const published = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: '發布的標題', status: 'published', revision: draft.revision },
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
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { title: loaded.title, status: 'draft', revision: loaded.revision },
    });

    expect(drafted.json().document).toMatchObject({ status: 'draft', updatedAt: '2026-11-03T00:00:00.000Z' });
    const after = await readFile(file, 'utf8');
    expect(after.split('\n---\n')[1]).toBe(before.split('\n---\n')[1]);
    expect(after).toContain('\nstatus: draft\n');
    expect(events.map(({ eventType }) => eventType)).toEqual(['document.status_changed']);
  });

  it('leaves content and status alone when an edit that publishes started from an older version', async () => {
    const { http, clock, documents, file } = await setup();
    const initial = await documents.read(ID);
    await documents.setStatus(ID, 'draft', initial.revision);
    const loaded = await documents.read(ID);
    clock.now = new Date('2026-11-04T00:00:00.000Z');
    await documents.updateContent(ID, { bodyMarkdown: '別處的修改。', revision: loaded.revision });
    const newer = await readFile(file, 'utf8');

    const stale = await http.inject({
      method: 'PATCH', url: documentUrl(ID), headers: agent, payload: { bodyMarkdown: '舊版本的修改。', status: 'published', revision: loaded.revision },
    });

    expect([stale.statusCode, stale.json().error.code]).toEqual([409, 'document_changed']);
    expect(await readFile(file, 'utf8')).toBe(newer);
    expect((await documents.read(ID)).status).toBe('draft');
  });

  it('names a trashed or missing document and refuses an edit without a version or content', async () => {
    const { http, documents } = await setup();
    const trashed = await documents.read('youtube:edit0000002');
    await documents.delete(trashed.id);
    const deleted = await http.inject({ method: 'PATCH', url: documentUrl(trashed.id), headers: agent, payload: { title: '改', revision: trashed.revision } });
    expect([deleted.statusCode, deleted.json().error.code]).toEqual([404, 'document_deleted']);
    const missing = await http.inject({ method: 'PATCH', url: documentUrl('youtube:zzzzzzzzzzz'), headers: agent, payload: { title: '改', revision: trashed.revision } });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'document_not_found']);

    const { revision } = await documents.read(ID);
    for (const payload of [
      { title: '改' },
      { title: '改', revision: '' },
      { title: '改', revision: '   ' },
      { title: '改', revision: 123 },
      { title: '改', updatedAt: '2026-11-01T00:00:00.000Z' },
      { revision },
      { title: ' ', revision },
      { title: '兩\n行', revision },
      { title: 1, revision },
      { bodyMarkdown: null, revision },
      { status: 'final', revision },
    ]) {
      const response = await http.inject({ method: 'PATCH', url: documentUrl(ID), headers: agent, payload });
      expect([response.statusCode, response.json().error.code], JSON.stringify(payload)).toEqual([400, 'invalid_request']);
    }
  });
});
