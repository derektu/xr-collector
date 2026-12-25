// Broken, a status change, title/body edit, or trash/restore drops unknown fields, shifts unrelated lines in App-written files, or alters untouched body bytes.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, parseDocument as parseYamlDocument } from 'yaml';
import { editDocumentText, editFrontmatter } from '../../../../src/domain/vault/documents/document-edit.js';
import { documentRevision, parseDocument, parseTrashedDocument, readEveryDocument, serializeDocument } from '../../../../src/domain/vault/documents/document-file.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { NewDocument } from '../../../../src/shared/documents/document-vault.js';
import { CollectorError } from '../../../../src/shared/lib/collector-error.js';
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { video } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';
import { transcriptDocument } from '../../../support/youtube-documents.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function vaultAt(clock: { now: Date }) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-status-file-'));
  roots.push(root);
  return { root, vault: memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now }) };
}

const stripLines = (text: string, pattern: RegExp) => text.split('\n').filter((line) => !pattern.test(line)).join('\n');
const frontmatterOf = (text: string) => parse(text.match(/^---\n([\s\S]*?)\n---/u)![1]!) as { status?: string; collector: Record<string, unknown> };
const bodyOf = (text: string) => text.slice(text.indexOf('\n---\n') + 5);

const WITH_UNKNOWN_FIELDS = `---
type: Transcript
title: 'It''s "quoted"'
resource: https://www.youtube.com/watch?v=custom00001
tags:
  - 研究
  - 待讀
aliases:
  - 別名
custom_flag: true
collector:
  id: youtube:custom00001
  source: youtube
  source_id: custom00001
  publisher: "頻道：冒號"
  collected_at: 2026-09-01T00:00:00.000Z
  content_extent: full
  subtitle:
    language_code: zh-Hant
    kind: manual
  note: 保留的自訂欄位
  source_tags: []
---

正文第一行
**粗體** 與 \`code\`


最後一行沒有換行`;

const APP_SERIALIZED_CASES: ReadonlyArray<{ label: string; capture: NewDocument }> = [
  {
    label: 'youtube',
    capture: {
      sourceType: 'youtube',
      key: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'YouTube 標題：含冒號',
      publisher: { id: 'UC123', name: '測試頻道' },
      publishedAt: '2026-09-01T08:00:00.000Z',
      contentExtent: 'full',
      details: { languageCode: 'zh-Hant', languageName: 'Chinese (Traditional)', subtitleKind: 'manual' },
      bodyMarkdown: '字幕第一段。\n\n字幕第二段。',
    },
  },
  {
    label: 'rss',
    capture: {
      sourceType: 'rss',
      key: '0123456789abcdef',
      sourceUrl: 'https://blog.example.com/posts/1',
      title: 'RSS 文章',
      publisher: { id: 'fedcba9876543210', name: '範例部落格' },
      publishedAt: '2026-09-02T09:00:00.000Z',
      contentExtent: 'summary',
      details: null,
      bodyMarkdown: '摘要段落。',
    },
  },
  {
    label: 'web',
    capture: {
      sourceType: 'web',
      key: '1122334455667788',
      sourceUrl: 'https://news.example.com/story',
      title: '網頁新聞',
      publisher: { id: 'news.example.com', name: '新聞站' },
      publishedAt: null,
      contentExtent: 'full',
      details: null,
      bodyMarkdown: '網頁正文。',
    },
  },
  {
    label: 'note',
    capture: {
      sourceType: 'note',
      key: 'aabbccddeeff0011',
      sourceUrl: null,
      title: '研究筆記',
      publisher: null,
      publishedAt: null,
      contentExtent: 'full',
      details: null,
      bodyMarkdown: '筆記內容。\n\n第二段。',
    },
  },
  {
    label: 'file',
    capture: {
      sourceType: 'file',
      key: 'ffeeddccbbaa9988',
      sourceUrl: null,
      title: '季度報告',
      publisher: null,
      publishedAt: null,
      contentExtent: 'full',
      details: { fileName: 'q3-report.pdf', originalFormat: '.pdf', sizeBytes: 4096 },
      bodyMarkdown: '報告內文。',
    },
  },
];

describe('frontmatter rewrite on App-written documents', () => {
  it('rewrites only status and updated_at of a collected document, and moves updated_at forward', async () => {
    const clock = { now: new Date('2026-11-01T00:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const saved = await vault.add(transcriptDocument(video('collected01', { bodyMarkdown: '第一段。\n\n第二段  有空白。' })));
    const file = path.join(root, 'documents', 'youtube', 'collected01.md');
    const original = await readFile(file, 'utf8');
    expect(frontmatterOf(original)).toMatchObject({ status: 'published', collector: { collected_at: saved.collectedAt } });

    clock.now = new Date('2026-11-02T00:00:00.000Z');
    const draftedDoc = await vault.writeEdit(saved.id, { status: 'draft' }, { expectedRevision: saved.revision });
    expect(draftedDoc.status).toBe('draft');
    const drafted = await readFile(file, 'utf8');
    expect(draftedDoc.revision).toBe(documentRevision(drafted));
    expect(stripLines(drafted, /^status: |^ {2}updated_at: /u)).toBe(stripLines(original, /^status: |^ {2}updated_at: /u));
    expect(drafted.split('\n').length).toBe(original.split('\n').length + 1);
    expect(frontmatterOf(drafted)).toMatchObject({ status: 'draft', collector: { updated_at: '2026-11-02T00:00:00.000Z' } });
    expect(drafted).toContain(`  collected_at: ${saved.collectedAt}\n  updated_at: 2026-11-02T00:00:00.000Z\n`);

    clock.now = new Date('2026-11-03T00:00:00.000Z');
    const publishedDoc = await vault.writeEdit(saved.id, { status: 'published' }, { expectedRevision: draftedDoc.revision });
    expect(publishedDoc.status).toBe('published');
    const published = await readFile(file, 'utf8');
    expect(publishedDoc.revision).toBe(documentRevision(published));
    expect(stripLines(published, /^status: |^ {2}updated_at: /u)).toBe(stripLines(original, /^status: |^ {2}updated_at: /u));
    expect(published.split('\n').length).toBe(drafted.split('\n').length);
    expect(frontmatterOf(published)).toMatchObject({ status: 'published', collector: { updated_at: '2026-11-03T00:00:00.000Z' } });
    expect((await vault.read(saved.id))!.bodyMarkdown).toBe(saved.bodyMarkdown);
  });

  it.each(APP_SERIALIZED_CASES)('touches only the edited lines for $label documents across status, title, trash and restore', ({ capture }) => {
    const definition = PRODUCT_SOURCES.require(capture.sourceType);
    const id = `${capture.sourceType}:${capture.key}`;
    const collectedAt = '2026-10-01T00:00:00.000Z';
    const original = serializeDocument(definition, capture, id, { status: 'published', collectedAt });

    const statusEdited = editDocumentText(original, { status: 'draft', updatedAt: '2026-10-02T00:00:00.000Z' })!;
    expect(stripLines(statusEdited, /^status: |^ {2}updated_at: /u)).toBe(stripLines(original, /^status: |^ {2}updated_at: /u));
    expect(statusEdited).toContain(`  collected_at: ${collectedAt}\n  updated_at: 2026-10-02T00:00:00.000Z\n  content_extent: ${capture.contentExtent}\n`);
    expect(bodyOf(statusEdited)).toBe(bodyOf(original));

    const titleEdited = editDocumentText(original, { title: '新標題: 冒號', updatedAt: '2026-10-03T00:00:00.000Z' })!;
    expect(stripLines(titleEdited, /^title: |^ {2}updated_at: /u)).toBe(stripLines(original, /^title: |^ {2}updated_at: /u));
    expect(bodyOf(titleEdited)).toBe(bodyOf(original));

    const trashed = editDocumentText(original, { deletedAt: '2026-10-04T00:00:00.000Z' })!;
    expect(stripLines(trashed, /^ {2}deleted_at: /u)).toBe(original);
    expect(trashed).toContain(`  collected_at: ${collectedAt}\n  deleted_at: 2026-10-04T00:00:00.000Z\n  content_extent: ${capture.contentExtent}\n`);

    const restored = editDocumentText(trashed, { deletedAt: null, updatedAt: '2026-10-05T00:00:00.000Z' })!;
    expect(stripLines(restored, /^ {2}updated_at: /u)).toBe(original);
    expect(restored).not.toContain('deleted_at:');
    expect(restored).toContain(`  collected_at: ${collectedAt}\n  updated_at: 2026-10-05T00:00:00.000Z\n  content_extent: ${capture.contentExtent}\n`);
  });

  it('keeps trash and restore formatting consistent through MarkdownVault', async () => {
    const clock = { now: new Date('2026-11-01T00:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const saved = await vault.add(transcriptDocument(video('trashflow01', { bodyMarkdown: '正文一。\n\n正文二。' })));
    const docFile = path.join(root, 'documents', 'youtube', 'trashflow01.md');
    const trashFile = path.join(root, '.trash', 'youtube', 'trashflow01.md');
    const original = await readFile(docFile, 'utf8');

    expect(await vault.trash.put(saved.id, '2026-11-02T00:00:00.000Z')).toBe(true);
    const trashed = await readFile(trashFile, 'utf8');
    expect(stripLines(trashed, /^ {2}deleted_at: /u)).toBe(original);

    const restored = await vault.trash.restore(saved.id, '2026-11-03T00:00:00.000Z');
    expect(restored).toMatchObject({ id: saved.id, status: 'published', updatedAt: '2026-11-03T00:00:00.000Z' });
    const restoredText = await readFile(docFile, 'utf8');
    expect(stripLines(restoredText, /^ {2}updated_at: /u)).toBe(original);
    expect(bodyOf(restoredText)).toBe(bodyOf(original));
  });
});

describe('unknown fields, edge formats and combined edits', () => {
  it('preserves unknown root and collector fields in canonical order and keeps body bytes verbatim', async () => {
    const clock = { now: new Date('2026-11-05T08:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const file = path.join(root, 'documents', 'youtube', 'custom00001.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, WITH_UNKNOWN_FIELDS);

    await vault.writeEdit('youtube:custom00001', { status: 'draft' }, { expectedRevision: documentRevision(WITH_UNKNOWN_FIELDS) });
    const drafted = await readFile(file, 'utf8');
    expect(bodyOf(drafted)).toBe(bodyOf(WITH_UNKNOWN_FIELDS));
    expect(frontmatterOf(drafted)).toEqual({
      type: 'Transcript',
      title: 'It\'s "quoted"',
      resource: 'https://www.youtube.com/watch?v=custom00001',
      tags: ['研究', '待讀'],
      status: 'draft',
      aliases: ['別名'],
      custom_flag: true,
      collector: {
        id: 'youtube:custom00001',
        source: 'youtube',
        source_id: 'custom00001',
        publisher: '頻道：冒號',
        collected_at: '2026-09-01T00:00:00.000Z',
        updated_at: '2026-11-05T08:00:00.000Z',
        content_extent: 'full',
        subtitle: { language_code: 'zh-Hant', kind: 'manual' },
        note: '保留的自訂欄位',
        source_tags: [],
      },
    });
    expect(drafted.indexOf('status: draft')).toBeLessThan(drafted.indexOf('collector:'));
    expect(drafted.indexOf('collector:')).toBeLessThan(drafted.indexOf('aliases:'));
    expect(drafted.indexOf('  note: 保留的自訂欄位')).toBeLessThan(drafted.indexOf('  source_tags: []'));
    expect(await vault.read('youtube:custom00001')).toMatchObject({
      status: 'draft', title: 'It\'s "quoted"', publisher: { name: '頻道：冒號' },
    });
  });

  it('preserves __proto__ and integer-like unknown keys after fixed keys in both root and collector', () => {
    const source = [
      '"1": one',
      '2024: year',
      '__proto__: root_proto',
      'type: Transcript',
      'title: Hello',
      'collector:',
      '  "7": seven',
      '  9: nine',
      '  __proto__: collector_proto',
      '  id: youtube:x',
      '  source: youtube',
      '  source_id: x',
      '  collected_at: 2026-01-01T00:00:00.000Z',
      '  content_extent: full',
      '  source_tags: []',
    ].join('\n');

    const edited = editFrontmatter(source, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' });
    const parsed = parseYamlDocument(edited).toJS({ mapAsMap: true }) as Map<unknown, unknown>;
    const collector = parsed.get('collector') as Map<unknown, unknown>;

    expect([...parsed.keys()]).toEqual(['type', 'title', 'status', 'collector', '1', 2024, '__proto__']);
    expect(parsed.get('1')).toBe('one');
    expect(parsed.get(2024)).toBe('year');
    expect(parsed.get('__proto__')).toBe('root_proto');
    expect([...collector.keys()]).toEqual([
      'id', 'source', 'source_id', 'collected_at', 'updated_at', 'content_extent', '7', 9, '__proto__', 'source_tags',
    ]);
    expect(collector.get('7')).toBe('seven');
    expect(collector.get(9)).toBe('nine');
    expect(collector.get('__proto__')).toBe('collector_proto');
  });

  it('overwrites empty scalar keys and rewrites flow-style frontmatter without losing values', () => {
    const empty = 'type: Transcript\nstatus:\ncollector:\n  id: youtube:x\n  collected_at: 2026-01-01T00:00:00.000Z';
    expect(parse(editFrontmatter(empty, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' }))).toEqual({
      type: 'Transcript',
      status: 'draft',
      collector: { id: 'youtube:x', collected_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z' },
    });

    const flow = '{ type: Transcript, title: t, collector: { id: "youtube:x", collected_at: "2026-01-01T00:00:00.000Z" } }';
    expect(parse(editFrontmatter(flow, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' }))).toEqual({
      type: 'Transcript',
      title: 't',
      status: 'draft',
      collector: { id: 'youtube:x', collected_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z' },
    });
  });

  it('rejects non-mapping or malformed frontmatter instead of writing broken YAML', () => {
    expect(() => editFrontmatter('just a scalar', { status: 'draft' })).toThrow('Frontmatter root must be a mapping');
    expect(() => editFrontmatter('- item1\n- item2', { status: 'draft' })).toThrow('Frontmatter root must be a mapping');
    expect(() => editFrontmatter('title: [unterminated', { status: 'draft' })).toThrow('Invalid document frontmatter');
  });

  it('reads and updates files saved with CRLF line endings', async () => {
    const clock = { now: new Date('2026-11-06T08:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const file = path.join(root, 'documents', 'youtube', 'crlf0000001.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, WITH_UNKNOWN_FIELDS.replaceAll('custom00001', 'crlf0000001').replaceAll('\n', '\r\n'));

    const initial = await vault.read('youtube:crlf0000001');
    expect(initial).toMatchObject({ status: 'published', title: 'It\'s "quoted"' });
    expect((await vault.writeEdit('youtube:crlf0000001', { status: 'draft' }, { expectedRevision: initial!.revision })).status).toBe('draft');
    expect(await vault.read('youtube:crlf0000001')).toMatchObject({ status: 'draft', title: 'It\'s "quoted"' });
  });

  it('edits title, status and body together while keeping untouched body blocks verbatim', async () => {
    const clock = { now: new Date('2026-11-06T00:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const saved = await vault.add(
      transcriptDocument(video('combined001', { bodyMarkdown: '正文第一行\n**粗體** 與 `code`\n\n\n最後一行' })),
      { status: 'draft' },
    );
    const file = path.join(root, 'documents', 'youtube', 'combined001.md');
    const original = await readFile(file, 'utf8');

    clock.now = new Date('2026-11-07T00:00:00.000Z');
    const updated = await vault.writeEdit(saved.id, {
      title: '新的標題: 有冒號',
      status: 'published',
      bodyMarkdown: '正文第一行\n**粗體** 與 `code`\n\n改過的最後一行\n',
    }, { expectedRevision: saved.revision });
    const text = await readFile(file, 'utf8');

    expect(updated).toMatchObject({
      title: '新的標題: 有冒號',
      status: 'published',
      updatedAt: '2026-11-07T00:00:00.000Z',
      bodyMarkdown: '正文第一行\n**粗體** 與 `code`\n\n改過的最後一行',
    });
    expect(frontmatterOf(text)).toMatchObject({
      title: '新的標題: 有冒號',
      status: 'published',
      collector: { updated_at: '2026-11-07T00:00:00.000Z' },
    });
    expect(stripLines(text.slice(0, text.indexOf('\n---\n')), /^title: |^status: |^ {2}updated_at: /u))
      .toBe(stripLines(original.slice(0, original.indexOf('\n---\n')), /^title: |^status: |^ {2}updated_at: /u));
    expect(bodyOf(text)).toBe('\n正文第一行\n**粗體** 與 `code`\n\n改過的最後一行\n');
  });

  it('computes 64-char SHA-256 revision on SavedDocument, omits it on metadata and trash, and verifies revision in a single read inside writeEdit', async () => {
    const clock = { now: new Date('2026-11-08T00:00:00.000Z') };
    const root = await mkdtemp(path.join(tmpdir(), 'xr-revision-lock-'));
    roots.push(root);
    let reads = 0;
    const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), {
      now: () => clock.now,
      readText: async (filePath) => {
        reads += 1;
        return readFile(filePath, 'utf8');
      },
    });
    const saved = await vault.add(transcriptDocument(video('revcheck001', { bodyMarkdown: '原始段落一。\n\n原始段落二。' })));
    const file = path.join(root, 'documents', 'youtube', 'revcheck001.md');
    const raw = await readFile(file, 'utf8');

    expect(saved.revision).toMatch(/^[0-9a-f]{64}$/u);
    expect(saved.revision).toBe(documentRevision(raw));
    expect(parseDocument(PRODUCT_SOURCES, raw).revision).toBe(saved.revision);
    expect(await readEveryDocument(root, PRODUCT_SOURCES)).toSatisfy((list: unknown[]) => list.every((entry) => !('revision' in (entry as object))));

    const trashedText = editDocumentText(raw, { deletedAt: '2026-11-08T01:00:00.000Z' })!;
    expect(parseTrashedDocument(PRODUCT_SOURCES, trashedText)).not.toHaveProperty('revision');

    reads = 0;
    const edited = await vault.writeEdit(saved.id, { title: '單次讀檔編輯' }, { expectedRevision: saved.revision });
    expect(reads).toBe(1);
    expect(edited.revision).not.toBe(saved.revision);
    expect(edited.revision).toBe(documentRevision(await readFile(file, 'utf8')));

    const external = (await readFile(file, 'utf8')).replace('原始段落二。', '外部工具改寫但保留 updated_at。');
    await writeFile(file, external);
    reads = 0;
    await expect(vault.writeEdit(saved.id, { title: '過期寫入' }, { expectedRevision: edited.revision }))
      .rejects.toThrowError(CollectorError);
    await expect(vault.writeEdit(saved.id, { title: '過期寫入' }, { expectedRevision: edited.revision }))
      .rejects.toMatchObject({ code: 'document_changed' });
    expect(reads).toBe(2);
    expect(await readFile(file, 'utf8')).toBe(external);
    expect((await vault.page({}, { offset: 0, limit: 10 })).documents[0]?.title).toBe('單次讀檔編輯');
  });
});
