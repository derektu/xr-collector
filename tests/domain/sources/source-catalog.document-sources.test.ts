// Broken, the Documents source filter names a channel without a subscription by an older name,
// loses subscribed/removed status, or misorders unknown publishers.
import { memoryCatalogVault } from '../../support/document-vault-stubs.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { documentSources } from '../../../src/domain/sources/index.js';
import { VaultFileWriter } from '../../../src/domain/vault/vault-files.js';
import { transcriptDocument } from '../../support/youtube-documents.js';
import { video } from '../../support/exchange-fixtures.js';
import { PRODUCT_SOURCES } from '../../support/product-sources.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('documentSources', () => {
  it('names a publisher without a subscription after its newest document, because the Vault lists newest first', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'xr-sources-'));
    roots.push(root);
    const clock = { now: new Date('2026-10-01T00:00:00.000Z') };
    const vault = memoryCatalogVault(new VaultFileWriter(root, PRODUCT_SOURCES), { now: () => clock.now });
    await vault.add(transcriptDocument(video('aaaaaaaaaa1', { channelId: 'renamed-channel', channelTitle: '舊名稱' })));
    clock.now = new Date('2026-10-02T00:00:00.000Z');
    await vault.add(transcriptDocument(video('zzzzzzzzzz1', { channelId: 'renamed-channel', channelTitle: '新名稱' })));

    const sources = documentSources(PRODUCT_SOURCES, await vault.publishers(), { youtube: { subscriptions: [] } });

    expect(sources.groups).toEqual([expect.objectContaining({
      sourceType: 'youtube',
      publishers: [expect.objectContaining({ id: 'renamed-channel', name: '新名稱', count: 2, subscribed: false })],
    })]);
  });

  it('marks subscribed, removed, unsubscribed and unknown publishers, orders same-named publishers by ID, and places unknown publishers last', () => {
    const sources = documentSources(
      PRODUCT_SOURCES,
      [
        { sourceType: 'youtube', publisher: { id: null, name: '' }, count: 1, latestCollectedAt: '2026-10-01T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: 'UC-removed', name: '舊移除頻道' }, count: 2, latestCollectedAt: '2026-10-02T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: 'UC-sub-b', name: '文件名稱 B' }, count: 1, latestCollectedAt: '2026-10-03T00:00:00.000Z' },
        { sourceType: 'youtube', publisher: { id: 'UC-sub-a', name: '文件名稱 A' }, count: 3, latestCollectedAt: '2026-10-03T00:00:00.000Z' },
        { sourceType: 'note', publisher: null, count: 4, latestCollectedAt: '2026-10-04T00:00:00.000Z' },
      ],
      {
        youtube: {
          subscriptions: [
            { id: 'UC-sub-b', title: '同名頻道' },
            { id: 'UC-sub-a', title: '同名頻道' },
          ],
          removals: [{ id: 'UC-removed', title: '已移除標題' }],
        },
      },
    );

    expect(sources).toEqual({
      total: 11,
      groups: [
        {
          sourceType: 'youtube',
          label: 'YouTube',
          count: 7,
          publishers: [
            { id: 'UC-removed', name: '已移除標題', count: 2, subscribed: false, removed: true },
            { id: 'UC-sub-a', name: '同名頻道', count: 3, subscribed: true, removed: false },
            { id: 'UC-sub-b', name: '同名頻道', count: 1, subscribed: true, removed: false },
            { id: null, name: '未知頻道', count: 1, subscribed: null, removed: false },
          ],
        },
        {
          sourceType: 'note',
          label: '筆記',
          count: 4,
          publishers: [],
        },
      ],
    });
  });
});
