// Broken, every existing search index looks stale and rebuilds at the next start.
import { memoryCatalogVault } from '../../support/document-vault-stubs.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { transcriptDocument } from '../../../src/domain/sources/youtube/server.js';
import { documentHash } from '../../../src/shared/documents/document-hash.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it('keeps the content hash an existing index holds for a YouTube document read from the Vault', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xr-indexed-'));
  roots.push(root);
  const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => new Date('2026-10-15T04:00:00.000Z') });
  await vault.add(transcriptDocument({
    videoId: 'aaaaaaaaaa1', sourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaa1', title: '人工字幕',
    channelId: 'UC111', channelTitle: '頻道一', publishedAt: '2026-10-01T08:00:00.000Z',
    languageCode: 'zh-TW', languageName: '中文（台灣）', subtitleKind: 'manual', bodyMarkdown: '第一段。\n\n第二段。',
  }));

  expect(documentHash((await vault.read('youtube:aaaaaaaaaa1'))!)).toBe('cf06cc3912ee0e456a9f3a6fcf26ef9e45a424383343f7de7a94169722580a48');
});
