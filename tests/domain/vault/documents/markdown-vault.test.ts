// Broken, saving the same video again writes a second document or overwrites the first.
import { everyDocument, memoryCatalogVault } from '../../../support/document-vault-stubs.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownVault } from '../../../../src/domain/vault/documents/markdown-vault.js';
import type { CapturedTranscript } from '../../../../src/domain/sources/youtube/adapter.js';
import { transcriptDocument } from '../../../../src/domain/sources/youtube/server.js';
import { VaultFileWriter } from '../../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../../support/product-sources.js';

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
    expect(markdown.match(/https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/g)).toHaveLength(1);
    expect(markdown).not.toContain('&t=');
    expect(saved.bodyMarkdown).toBe('第一段字幕 第二段字幕');
  });

  it('does not create another document for the same source ID', async () => {
    const { vault } = await makeVault();
    const first = await vault.add(transcriptDocument(capture));
    const second = await vault.add(transcriptDocument({ ...capture, title: '不應覆寫' }));

    expect(second.title).toBe(first.title);
    expect(await everyDocument(vault)).toHaveLength(1);
  });
});
