// Broken, a status change or an edit of the title and body drops a field another tool wrote, reformats
// the file, or loses the time an import merge decides by.
import { memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { transcriptDocument } from '../../../../src/domain/sources/youtube/server.js';
import { editFrontmatter } from '../../../../src/domain/vault/documents/document-edit.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { video } from '../../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function vaultAt(clock: { now: Date }) {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-status-file-'));
  roots.push(root);
  return { root, vault: memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now }) };
}

const withoutStatusLines = (text: string) => text.split('\n').filter((line) => !/^status: |^ {2}updated_at: /u.test(line)).join('\n');
const frontmatterOf = (text: string) => parse(text.match(/^---\n([\s\S]*?)\n---/u)![1]!) as { status?: string; collector: { updated_at?: string } };

const FOREIGN = `---
type: Transcript
# 由其他工具寫入
title: 'It''s "quoted"'
resource: https://www.youtube.com/watch?v=foreign0001
tags: [研究, 待讀]
aliases:
  - 別名
collector:
  id: youtube:foreign0001   # 文件 ID
  source: youtube
  source_id: foreign0001
  publisher: "頻道：冒號"
  collected_at: 2026-09-01T00:00:00.000Z
  content_extent: full
  subtitle: { language_code: zh-Hant, kind: manual }
  source_tags: []
  note: 其他工具的欄位
---

正文第一行
**粗體** 與 \`code\`


最後一行沒有換行`;

describe('a status change in the document file', () => {
  it('rewrites only status and updated_at of a collected document, and moves updated_at forward', async () => {
    const clock = { now: new Date('2026-11-01T00:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const saved = await vault.add(transcriptDocument(video('collected01', { bodyMarkdown: '第一段。\n\n第二段  有空白。' })));
    const file = path.join(root, 'documents', 'youtube', 'collected01.md');
    const original = await readFile(file, 'utf8');
    expect(frontmatterOf(original)).toMatchObject({ status: 'published', collector: { collected_at: saved.collectedAt } });

    clock.now = new Date('2026-11-02T00:00:00.000Z');
    expect((await vault.writeEdit(saved.id, { status: 'draft' })).status).toBe('draft');
    const drafted = await readFile(file, 'utf8');
    expect(withoutStatusLines(drafted)).toBe(withoutStatusLines(original));
    expect(drafted.split('\n').length).toBe(original.split('\n').length + 1);
    expect(frontmatterOf(drafted)).toMatchObject({ status: 'draft', collector: { updated_at: '2026-11-02T00:00:00.000Z' } });
    expect(drafted).toContain(`  collected_at: ${saved.collectedAt}\n  updated_at: 2026-11-02T00:00:00.000Z\n`);

    clock.now = new Date('2026-11-03T00:00:00.000Z');
    expect((await vault.writeEdit(saved.id, { status: 'published' })).status).toBe('published');
    const published = await readFile(file, 'utf8');
    expect(withoutStatusLines(published)).toBe(withoutStatusLines(original));
    expect(published.split('\n').length).toBe(drafted.split('\n').length);
    expect(frontmatterOf(published)).toMatchObject({ status: 'published', collector: { updated_at: '2026-11-03T00:00:00.000Z' } });
    expect((await vault.read(saved.id))!.bodyMarkdown).toBe(saved.bodyMarkdown);
  });

  it('keeps every other byte of a file another tool wrote without status', async () => {
    const clock = { now: new Date('2026-11-05T08:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const file = path.join(root, 'documents', 'youtube', 'foreign0001.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, FOREIGN);
    expect((await vault.read('youtube:foreign0001'))!.status).toBe('published');

    await vault.writeEdit('youtube:foreign0001', { status: 'draft' });
    const drafted = await readFile(file, 'utf8');
    expect(withoutStatusLines(drafted)).toBe(FOREIGN);
    expect(drafted).toContain('  note: 其他工具的欄位\n---');
    expect(drafted).toContain('aliases:\n  - 別名\nstatus: draft\ncollector:\n');
    expect(drafted).toContain('  collected_at: 2026-09-01T00:00:00.000Z\n  updated_at: 2026-11-05T08:00:00.000Z\n  content_extent: full\n');
    expect(await vault.read('youtube:foreign0001')).toMatchObject({ status: 'draft', title: 'It\'s "quoted"', publisher: { name: '頻道：冒號' } });

    clock.now = new Date('2026-11-05T09:00:00.000Z');
    await vault.writeEdit('youtube:foreign0001', { status: 'published' });
    const published = await readFile(file, 'utf8');
    expect(withoutStatusLines(published)).toBe(FOREIGN);
    expect(frontmatterOf(published)).toMatchObject({ status: 'published', collector: { updated_at: '2026-11-05T09:00:00.000Z' } });
  });

  it('replaces existing values in place, keeping their comments, and writes an empty value without a second key', () => {
    const existing = 'type: Transcript\nstatus: published  # 狀態\ncollector:\n  id: youtube:x\n  updated_at: "2026-01-01T00:00:00.000Z"\n  note: n';
    expect(editFrontmatter(existing, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' }))
      .toBe('type: Transcript\nstatus: draft  # 狀態\ncollector:\n  id: youtube:x\n  updated_at: 2026-11-01T00:00:00.000Z\n  note: n');
    const empty = 'type: Transcript\nstatus:\ncollector:\n  id: youtube:x\n  collected_at: 2026-01-01T00:00:00.000Z';
    expect(parse(editFrontmatter(empty, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' }))).toEqual({
      type: 'Transcript', status: 'draft', collector: { id: 'youtube:x', collected_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z' },
    });
  });

  it('writes the same values into frontmatter in flow style', () => {
    const flow = '{ type: Transcript, title: t, collector: { id: "youtube:x", collected_at: "2026-01-01T00:00:00.000Z" } }';
    expect(parse(editFrontmatter(flow, { status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' }))).toEqual({
      type: 'Transcript', title: 't', status: 'draft',
      collector: { id: 'youtube:x', collected_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z' },
    });
  });

  it('reads and updates files saved with CRLF line endings', async () => {
    const clock = { now: new Date('2026-11-06T08:00:00.000Z') };
    const { root, vault } = await vaultAt(clock);
    const file = path.join(root, 'documents', 'youtube', 'crlf0000001.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, FOREIGN.replaceAll('youtube:foreign0001', 'youtube:crlf0000001').replaceAll('\n', '\r\n'));

    expect(await vault.read('youtube:crlf0000001')).toMatchObject({ status: 'published', title: 'It\'s "quoted"' });
    expect((await vault.writeEdit('youtube:crlf0000001', { status: 'draft' })).status).toBe('draft');
    expect(await vault.read('youtube:crlf0000001')).toMatchObject({ status: 'draft', title: 'It\'s "quoted"' });
  });
});

describe('an edit of the title and body in the document file', () => {
  const withoutUpdatedAt = (text: string) => text.split('\n').filter((line) => !/^ {2}updated_at: /u.test(line)).join('\n');
  const bodyOf = (text: string) => text.slice(text.indexOf('\n---\n') + 5);

  async function foreignFile(clock: { now: Date }) {
    const { root, vault } = await vaultAt(clock);
    const file = path.join(root, 'documents', 'youtube', 'foreign0001.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, FOREIGN);
    return { vault, file };
  }

  it('changes only the title value and updated_at when only the title is edited', async () => {
    const { vault, file } = await foreignFile({ now: new Date('2026-11-06T00:00:00.000Z') });
    const saved = await vault.writeEdit('youtube:foreign0001', { title: '新的標題: 有冒號' });
    const text = await readFile(file, 'utf8');
    expect(withoutUpdatedAt(text)).toBe(FOREIGN.replace(`title: 'It''s "quoted"'`, 'title: "新的標題: 有冒號"'));
    expect(saved).toMatchObject({ title: '新的標題: 有冒號', updatedAt: '2026-11-06T00:00:00.000Z' });
    expect(bodyOf(text)).toBe(bodyOf(FOREIGN));
  });

  it('keeps the frontmatter and the untouched blocks when one paragraph is edited, spacing the edited one as submitted', async () => {
    const { vault, file } = await foreignFile({ now: new Date('2026-11-06T00:00:00.000Z') });
    const saved = await vault.writeEdit('youtube:foreign0001', { bodyMarkdown: '正文第一行\n**粗體** 與 `code`\n\n改過的最後一行\n' });
    const text = await readFile(file, 'utf8');
    expect(withoutUpdatedAt(text)).toBe(FOREIGN.replace('\n\n\n最後一行沒有換行', '\n\n改過的最後一行'));
    expect(saved.bodyMarkdown).toBe('正文第一行\n**粗體** 與 `code`\n\n改過的最後一行');
  });
});
