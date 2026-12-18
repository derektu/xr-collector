// Broken, a note the user wrote cannot be read back, breaks the list, source counts or export, or two
// devices' notes overwrite each other when their Vaults are imported into each other.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DocumentService } from '../../../../src/domain/vault/documents/document-service.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { NewNote, SavedDocument } from '../../../../src/shared/documents/document-types.js';
import type { NewJobEvent } from '../../../../src/shared/activity/activity-types.js';
import { cleanUp, exportFile, importFile, machine, open, seed, type Machine } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { recordingLog } from '../../../support/log.js';

afterEach(cleanUp);

const files = (root: string) => new VaultFileWriter(root, PRODUCT_SOURCES);

function documentsAt(root: string, events: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = []) {
  const indexed: SavedDocument[] = [];
  const documents = new DocumentService(memoryCatalogVault(files(root)), { index: async (document) => { indexed.push(document); } }, {
    log: recordingLog(), recordEvent: (entry) => events.push(entry),
  });
  return { documents, indexed };
}

async function noteFiles(root: string): Promise<string[]> {
  return (await readdir(path.join(root, 'documents', 'note'))).sort();
}

async function exportOf(at: Machine): Promise<string> {
  const workspace = await open(at, {}, false);
  try {
    return await exportFile(workspace, path.join(at.exports, `${at.name}.zip`));
  } finally {
    await workspace.close();
  }
}

async function importInto(at: Machine, file: string): Promise<void> {
  const workspace = await open(at, {}, false);
  try {
    expect((await importFile(workspace, file)).status).toMatchObject({ state: 'completed' });
  } finally {
    await workspace.close();
  }
}

describe('notes', () => {
  it('saves a note under documents/note with its own ID and no address or publisher, and reads, lists, counts and indexes it as 筆記', async () => {
    const at = await machine('A');
    await seed(at.vault);
    const events: Array<Omit<NewJobEvent, 'vaultPath' | 'jobId'>> = [];
    const { documents, indexed } = documentsAt(at.vault, events);
    const note: NewNote = { title: '我的筆記', bodyMarkdown: '第一段。\n\n- 一\n- 二\n', status: 'draft' };

    const created = await documents.createNote(note);

    expect(created.id).toMatch(/^note:[0-9a-f]{16}$/u);
    expect(await noteFiles(at.vault)).toEqual([`${created.sourceId}.md`]);
    const text = await readFile(path.join(at.vault, 'documents', 'note', `${created.sourceId}.md`), 'utf8');
    const frontmatter = parse(text.split('\n---\n')[0]!.slice(4)) as Record<string, unknown> & { collector: Record<string, unknown> };
    expect(frontmatter).toMatchObject({ type: 'Note', title: '我的筆記', status: 'draft', collector: { id: created.id, source: 'note', source_id: created.sourceId } });
    expect(frontmatter).not.toHaveProperty('resource');
    expect(frontmatter.collector).not.toHaveProperty('publisher');

    expect(await documents.read(created.id)).toMatchObject({
      title: '我的筆記', bodyMarkdown: '第一段。\n\n- 一\n- 二', status: 'draft', sourceType: 'note', sourceUrl: null, publisher: null,
    });
    expect((await everyDocument(documents)).map((document) => document.id)).toContain(created.id);
    const page = await documents.listDocuments({ sourceType: 'note' }, { offset: 0, limit: 20 });
    expect([page.total, page.statusCounts]).toEqual([1, { draft: 1, published: 0 }]);
    const publishers = await documents.publishers();
    expect(publishers.find((row) => row.sourceType === 'note')).toMatchObject({ sourceType: 'note', publisher: null, count: 1 });
    expect(publishers.reduce((sum, row) => sum + row.count, 0)).toBe(2);
    expect(indexed.map((document) => document.id)).toEqual([created.id]);
    expect(events.map(({ eventType, documentId, detail }) => [eventType, documentId, detail])).toEqual([['document.created', created.id, 'draft']]);
  });

  it('keeps both devices\' notes, unchanged, when two Vaults import each other\'s export', async () => {
    const a = await machine('A');
    const b = await machine('B', a.root);
    await seed(a.vault);
    await seed(b.vault);
    const fromA = await documentsAt(a.vault).documents.createNote({ title: 'A 的筆記', bodyMarkdown: 'A 寫的。', status: 'published' });
    const fromB = await documentsAt(b.vault).documents.createNote({ title: 'B 的筆記', bodyMarkdown: 'B 寫的。', status: 'draft' });
    const textOf = (root: string, note: SavedDocument) => readFile(path.join(root, 'documents', 'note', `${note.sourceId}.md`), 'utf8');
    const written = { a: await textOf(a.vault, fromA), b: await textOf(b.vault, fromB) };

    const exportA = await exportOf(a);
    const exportB = await exportOf(b);
    await importInto(a, exportB);
    await importInto(b, exportA);

    for (const at of [a, b]) {
      expect(await noteFiles(at.vault)).toEqual([`${fromA.sourceId}.md`, `${fromB.sourceId}.md`].sort());
      expect([await textOf(at.vault, fromA), await textOf(at.vault, fromB)]).toEqual([written.a, written.b]);
    }
  });
});
