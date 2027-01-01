// Broken, saving the same video again writes a second document or overwrites the first.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentFileError, listTrash, MarkdownVault, parseDocument, readEveryDocument } from '../../../../src/domain/vault/documents/markdown-vault.js';
import { documentMetadata } from '../../../../src/shared/documents/document-hash.js';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
import { transcriptDocument } from '../../../support/youtube-documents.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import type { SourceDefinition } from '../../../../src/shared/sources/source-contract.js';
import { PRODUCT_SOURCES, productSourcesWith } from '../../../support/product-sources.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeVault(): Promise<{ root: string; vault: MarkdownVault }> {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-collector-vault-test-'));
  temporaryRoots.push(root);
  return { root, vault: memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES)) };
}

const capture: CapturedTranscript = {
  videoId: 'dQw4w9WgXcQ',
  sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: '標題含有：冒號',
  channelId: 'UC123',
  channelTitle: '測試頻道',
  publishedAt: '2026-09-01T08:00:00+08:00',
  languageCode: 'zh-Hant',
  languageName: 'Chinese (Traditional)',
  subtitleKind: 'manual',
  bodyMarkdown: '第一段字幕 第二段字幕',
};

describe('MarkdownVault', () => {
  it('writes portable frontmatter and a clean transcript body', async () => {
    const { root, vault } = await makeVault();
    const saved = await vault.add(transcriptDocument(capture));
    const markdown = await readFile(
      path.join(root, 'documents', 'youtube', 'dQw4w9WgXcQ.md'),
      'utf8',
    );

    expect(markdown).toContain('id: youtube:dQw4w9WgXcQ');
    expect(markdown).toMatch(/\ntags: \[\]\nstatus: published\ncollector:\n/u);
    expect(markdown.match(/https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/g)).toHaveLength(1);
    expect(markdown).not.toContain('&t=');
    expect(saved.status).toBe('published');
    expect(saved.bodyMarkdown).toBe('第一段字幕 第二段字幕');
  });

  it('does not create another document for the same source ID', async () => {
    const { vault } = await makeVault();
    const first = await vault.add(transcriptDocument(capture));
    const second = await vault.add(transcriptDocument({ ...capture, title: '不應覆寫' }));

    expect(second.title).toBe(first.title);
    expect(await everyDocument(vault)).toHaveLength(1);
  });

  it('treats a document file without status frontmatter as published', () => {
    const withoutStatus = [
      '---',
      'type: Transcript',
      'title: "手寫 文件"',
      'resource: https://www.youtube.com/watch?v=handwritten',
      'tags: []',
      'collector:',
      '  id: youtube:handwritten',
      '  source: youtube',
      '  source_id: handwritten',
      '  publisher: 手寫頻道',
      '  publisher_id: UC-hand',
      '  collected_at: 2026-09-01T00:00:00.000Z',
      '  content_extent: full',
      '  subtitle: { language_code: zh-Hant, kind: manual }',
      '  source_tags: []',
      '---',
      '',
      '手寫的正文。',
    ].join('\n');

    expect(parseDocument(PRODUCT_SOURCES, withoutStatus)).toMatchObject({
      id: 'youtube:handwritten',
      status: 'published',
    });
  });

  it('rejects malformed frontmatter missing required fields or holding wrong types', () => {
    const valid = [
      '---',
      'type: Transcript',
      'title: Hello',
      'collector:',
      '  id: youtube:dQw4w9WgXcQ',
      '  source: youtube',
      '  source_id: dQw4w9WgXcQ',
      '  collected_at: 2026-09-01T08:00:00.000Z',
      '  subtitle:',
      '    language_code: en',
      '    kind: manual',
      '---',
      '',
      'Body',
    ].join('\n');
    expect(parseDocument(PRODUCT_SOURCES, valid).id).toBe('youtube:dQw4w9WgXcQ');

    for (const broken of [
      '---\njust a scalar\n---\n\nBody',
      '---\n- array\n---\n\nBody',
      valid.replace('title: Hello\n', ''),
      valid.replace('title: Hello', 'title: 123'),
      valid.replace('  id: youtube:dQw4w9WgXcQ\n', ''),
      valid.replace('  source_id: dQw4w9WgXcQ\n', ''),
      valid.replace('  collected_at: 2026-09-01T08:00:00.000Z\n', ''),
    ]) {
      expect(() => parseDocument(PRODUCT_SOURCES, broken)).toThrow();
    }
  });

  it('prevents a source frontmatter codec from overwriting or injecting reserved collector keys', async () => {
    const collidingSource: SourceDefinition = {
      id: 'custom',
      label: 'Custom',
      icon: 'custom',
      item: { noun: '條目', measureWord: '則', keyPattern: /^[a-z0-9]+$/u, documentType: 'CustomDoc' },
      frontmatter: {
        write: () => ({
          id: 'forged:id',
          source: 'youtube',
          source_id: 'forged',
          publisher: 'Forged Pub',
          publisher_id: 'forged-pub',
          published_at: '1999-01-01T00:00:00.000Z',
          collected_at: '1999-01-01T00:00:00.000Z',
          updated_at: '1999-01-01T00:00:00.000Z',
          content_extent: 'summary',
          source_tags: ['forged'],
          deleted_at: '1999-01-01T00:00:00.000Z',
          custom_field: 'kept',
        }),
        read: (collector) => (typeof collector.custom_field === 'string' ? { customField: collector.custom_field } : null),
      },
    };
    const sources = productSourcesWith(collidingSource);
    const root = await mkdtemp(path.join(tmpdir(), 'xr-collector-reserved-'));
    temporaryRoots.push(root);
    const vault = memoryCatalogVault(new VaultFileWriter(root, sources), { now: () => new Date('2026-10-20T00:00:00.000Z') });

    const saved = await vault.add({
      sourceType: 'custom',
      key: 'abc123',
      sourceUrl: 'https://example.test/abc123',
      title: 'Original Title',
      publisher: { id: 'real-pub', name: 'Real Pub' },
      publishedAt: '2026-10-19T00:00:00.000Z',
      contentExtent: 'full',
      details: { customField: 'kept' },
      bodyMarkdown: 'Body text',
    });

    const raw = await readFile(path.join(root, 'documents', 'custom', 'abc123.md'), 'utf8');
    expect(raw).not.toContain('deleted_at:');
    expect(raw).not.toContain('updated_at:');
    expect(saved).toMatchObject({
      id: 'custom:abc123',
      sourceType: 'custom',
      sourceId: 'abc123',
      publisher: { id: 'real-pub', name: 'Real Pub' },
      publishedAt: '2026-10-19T00:00:00.000Z',
      collectedAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:00:00.000Z',
      contentExtent: 'full',
      details: { customField: 'kept' },
    });
  });

  it('moves documents through trash, restore and purge without leaving stale entries', async () => {
    const { vault } = await makeVault();
    const saved = await vault.add(transcriptDocument(capture));

    expect(await vault.trash.put(saved.id, '2026-10-21T00:00:00.000Z')).toBe(true);
    expect(await vault.read(saved.id)).toBeNull();
    expect((await vault.trash.list()).map((doc) => doc.id)).toEqual([saved.id]);
    expect(await vault.trash.read(saved.id)).toMatchObject({ id: saved.id, deletedAt: '2026-10-21T00:00:00.000Z' });

    const restored = await vault.trash.restore(saved.id, '2026-10-22T00:00:00.000Z');
    expect(restored).toMatchObject({ id: saved.id, updatedAt: '2026-10-22T00:00:00.000Z' });
    expect(await vault.trash.list()).toEqual([]);
    expect(await vault.read(saved.id)).not.toBeNull();

    expect(await vault.trash.put(saved.id, '2026-10-23T00:00:00.000Z')).toBe(true);
    expect(await vault.trash.purge(saved.id, '2026-10-24T00:00:00.000Z')).toBe(true);
    expect(await vault.trash.list()).toEqual([]);
    expect(await vault.trash.deletedAt(saved.id)).toBe('2026-10-24T00:00:00.000Z');
  });

  it('projects folder listings positively to document metadata without leaking body, updatedAt or revision, and checks file IDs', async () => {
    const { root, vault } = await makeVault();
    const saved = await vault.add(transcriptDocument(capture));

    const listed = await readEveryDocument(root, PRODUCT_SOURCES);
    expect(listed).toEqual([documentMetadata(saved)]);
    expect(Object.keys(listed[0]!).sort()).toEqual(Object.keys(documentMetadata(saved)).sort());
    expect(listed[0]).not.toHaveProperty('bodyMarkdown');
    expect(listed[0]).not.toHaveProperty('updatedAt');
    expect(listed[0]).not.toHaveProperty('revision');

    await vault.trash.put(saved.id, '2026-10-21T00:00:00.000Z');
    const trashed = await listTrash(root, PRODUCT_SOURCES);
    expect(trashed).toEqual([{ ...documentMetadata(saved), deletedAt: '2026-10-21T00:00:00.000Z' }]);
    expect(trashed[0]).not.toHaveProperty('bodyMarkdown');
    expect(trashed[0]).not.toHaveProperty('updatedAt');
    expect(trashed[0]).not.toHaveProperty('revision');

    const mismatchedPath = path.join(root, 'documents', 'youtube', 'wrongId1234.md');
    const validText = await readFile(path.join(root, '.trash', 'youtube', `${capture.videoId}.md`), 'utf8');
    await writeFile(mismatchedPath, validText, 'utf8');
    await expect(readEveryDocument(root, PRODUCT_SOURCES)).rejects.toBeInstanceOf(DocumentFileError);
  });
});
