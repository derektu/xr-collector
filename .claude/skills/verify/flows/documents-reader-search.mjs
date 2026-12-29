// Broken, document pagination loses the page on reader return, status toggling fails between list
// and reader, deletion does not preserve search or open the read-only trash reader, trash restore
// or purge or empty breaks Vault and index consistency, recollecting a purged YouTube document
// fails, or rebuilding the search index from Settings drops searchable results.
import { articles } from '../scripts/lib/synthetic.mjs';
import { collect, idle, subscribe } from '../scripts/lib/seed.mjs';
import { apiIds as listedIds, indexIds, purgedIds, sameIds, trashedIds, vaultIds } from './lib/document-ids.mjs';
import { recordRequests } from './lib/requests.mjs';

export const name = 'documents-reader-search';
export const title = '文件分頁、草稿發布、刪除與垃圾桶、重新收集與重建索引';
export const covers = ['docs-list', 'docs-search', 'docs-status', 'reader-delete', 'docs-trash', 'reader-recollect'];

const rowHrefs = (page) => page.locator('.document-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('href')));
const summaryShows = async (page, mode, total) => {
  const element = page.getByTestId('documents-summary');
  return await element.getAttribute('data-loading') === 'false' && await element.getAttribute('data-mode') === mode
    && await element.getAttribute('data-total') === String(total);
};

export async function run({ instance, page, record, waitFor }) {
  const fixtureNow = Date.now();
  await instance.updateCatalog((catalog) => {
    catalog.youtube.captureDelayMs = 25;
    catalog.feeds['/feed.xml'].articles = articles('RSS 部落格', 16, fixtureNow).map((article, index) => ({
      ...article,
      publishedAt: new Date(fixtureNow - (index + 1) * 60 * 60_000).toISOString(),
    }));
  });
  const catalog = await instance.catalog();
  const channelA = catalog.youtube.channels.find((source) => source.handle === 'verify-a');
  const channelD = catalog.youtube.channels.find((source) => source.handle === 'verify-d');
  const targetVideo = channelA.videos[2];
  const targetId = `youtube:${targetVideo.id}`;
  const targetQuery = '頻道 A 第 3 集';

  await subscribe(instance, `https://www.youtube.com/@${channelA.handle}`);
  await subscribe(instance, `${instance.feedsOrigin}/feed.xml`);
  await collect(instance, `https://www.youtube.com/watch?v=${channelD.videos[0].id}`);
  await idle(instance);
  const precondition = await waitFor(async () => {
    const state = await instance.state();
    const ids = vaultIds(state);
    return ids.length === 22 && sameIds(listedIds(state), ids) && sameIds(indexIds(state), ids) ? state : null;
  }, '22 precondition documents persisted in API, Vault and index');
  const expectedIds = vaultIds(precondition);
  if (expectedIds.length !== 22) throw new Error(`documents-reader-search precondition needs 22 Vault documents; got ${expectedIds.length}`);
  const expectedAfterDelete = expectedIds.filter((id) => id !== targetId);

  await page.getByTestId('nav-documents').click();
  await page.getByTestId('page-documents').waitFor();

  await record.scenario('DOCS-1', '文件列表分頁，翻頁閱讀後返回原頁', async ({ expect, shot }) => {
    await waitFor(() => summaryShows(page, 'browse', 22), '22 documents listed');
    const firstCount = await page.locator('.document-row').count();
    expect(firstCount === 20, '第一頁列出 20 份文件', { id: 'list.page1.count', expected: 20, actual: firstCount });
    const first = await rowHrefs(page);
    const pagination = await page.getByTestId('documents-pagination').count();
    expect(pagination === 1, '超過 20 份文件時顯示分頁', { id: 'list.pagination.visible', expected: 1, actual: pagination });

    await page.getByRole('button', { name: '下一頁', exact: true }).click();
    await waitFor(async () => await page.locator('.document-row').count() === 2, 'second page has two documents');
    const second = await rowHrefs(page);
    const pageUnion = new Set([...first, ...second]);
    expect(second.length === 2, '第二頁列出剩餘 2 份文件', { id: 'list.page2.count', expected: 2, actual: second.length });
    expect(pageUnion.size === 22, '兩頁文件不重複且合計 22 份', { id: 'list.pages.complete', expected: 22, actual: pageUnion.size });
    await shot('page-2');

    const pageParam = () => new URL(page.url()).searchParams.get('page');
    const urlPage = pageParam();
    await page.locator('.document-row').first().click();
    await page.getByTestId('reader-body').waitFor();
    await page.locator('.reader-bar').getByRole('button', { name: '文件', exact: true }).click();
    await waitFor(async () => JSON.stringify(await rowHrefs(page)) === JSON.stringify(second), 'reader returns to the second page').catch(() => undefined);
    const back = { page: pageParam(), rows: await rowHrefs(page) };
    expect(urlPage === '2' && back.page === '2' && JSON.stringify(back.rows) === JSON.stringify(second), '頁碼記在網址，閱讀後返回同一頁',
      { id: 'list.page2.return', expected: { url: '2', page: '2', rows: second }, actual: { url: urlPage, ...back } });
  });

  await record.scenario('DOCS-5', '列表改回草稿與閱讀頁發布', async ({ expect, shot }) => {
    await page.goto(`${instance.url}/documents`);
    await waitFor(() => summaryShows(page, 'browse', 22), 'browse list before the status change');
    const firstPage = await rowHrefs(page);
    const draftHref = firstPage.find((href) => decodeURIComponent(href.slice('/documents/'.length)).startsWith('youtube:'));
    if (!draftHref) throw new Error(`documents-reader-search needs a YouTube document on the first page; got ${JSON.stringify(firstPage)}`);
    const draftId = decodeURIComponent(draftHref.slice('/documents/'.length));
    const row = page.locator('.document-item', { has: page.locator(`a[href="/documents/${encodeURIComponent(draftId)}"]`) });
    const stored = async () => {
      const state = await instance.state();
      const file = (state.vault.documents ?? []).find((document) => document.frontmatter?.collector?.id === draftId);
      return { status: file?.frontmatter?.status ?? null, contentHash: file?.contentHash ?? null };
    };
    const before = await stored();

    await row.getByTestId('document-more').click();
    await page.getByTestId('document-status-action').click();
    await waitFor(async () => await row.getByTestId('document-draft-chip').count() === 1, 'row shows the draft chip');
    const drafted = { api: (await instance.api(`/api/documents/${encodeURIComponent(draftId)}`)).document.status, vault: await stored() };
    expect(drafted.api === 'draft' && drafted.vault.status === 'draft' && drafted.vault.contentHash === before.contentHash,
      '列表選單改回草稿後狀態更新且正文不變', { id: 'status.row.draft', expected: { api: 'draft', vault: 'draft', contentHash: before.contentHash }, actual: drafted });

    await row.locator('.document-row').click();
    await page.getByTestId('reader-body').waitFor();
    const statusButton = page.getByTestId('reader-status');
    const draftChip = await page.getByTestId('reader-draft-chip').count();
    expect(draftChip === 1, '閱讀草稿時顯示草稿標記', { id: 'status.reader.draft', expected: 1, actual: draftChip });
    await shot('reader-draft');
    await statusButton.click();
    await waitFor(async () => await page.getByTestId('reader-draft-chip').count() === 0, 'reader shows the published state');
    const published = { api: (await instance.api(`/api/documents/${encodeURIComponent(draftId)}`)).document.status, vault: (await stored()).status };
    expect(published.api === 'published' && published.vault === 'published', '閱讀頁發布後回到正式狀態',
      { id: 'status.reader.published', expected: { api: 'published', vault: 'published' }, actual: published });
    await page.locator('.reader-bar').getByRole('button', { name: '文件', exact: true }).click();
    await waitFor(() => summaryShows(page, 'browse', 22), 'back to browse list');
  });

  await record.scenario('DOCS-3', '從搜尋結果刪除後導向、直接開啟垃圾桶裡的文件', async ({ expect, shot }) => {
    await page.getByTestId('documents-search').fill(targetQuery);
    await page.getByTestId('documents-search').press('Enter');
    await waitFor(() => summaryShows(page, 'search', 1), 'target search has one result');
    await page.locator('.document-row').click();
    await page.getByTestId('reader-body').waitFor();
    await page.getByTestId('reader-delete').click();
    const dialog = page.getByTestId('confirm-delete-document');
    await dialog.waitFor();
    await shot('delete-confirmation');
    await dialog.getByRole('button', { name: '刪除', exact: true }).click();
    await page.getByTestId('page-documents').waitFor();
    await page.getByTestId('documents-no-results').waitFor();
    const retainedQuery = await page.getByTestId('documents-search').inputValue();
    expect(retainedQuery === targetQuery, '刪除後回文件頁並保留搜尋詞', { id: 'delete.redirect.query', expected: targetQuery, actual: retainedQuery });
    expect(new URL(page.url()).pathname === '/documents', '刪除後導向文件頁',
      { id: 'delete.redirect.path', expected: '/documents', actual: new URL(page.url()).pathname });
    await shot('delete-returned-to-documents');

    await page.goto(`${instance.url}/documents/${encodeURIComponent(targetId)}`);
    await page.getByTestId('reader-restore').waitFor();
    const reader = {
      deletedAt: await page.getByTestId('reader-deleted-at').count(), purge: await page.getByTestId('reader-purge').count(),
      remove: await page.getByTestId('reader-delete').count(), sidebar: await page.getByTestId('nav-trash').getAttribute('aria-current'),
      editable: await page.locator('[contenteditable="true"], [data-testid="reader-title-input"]').count(),
    };
    await page.getByTestId('reader-back').click();
    await page.getByTestId('page-trash').waitFor();
    const trashReader = { ...reader, back: new URL(page.url()).pathname };
    const expectedReader = { deletedAt: 1, purge: 1, remove: 0, sidebar: 'page', editable: 0, back: '/trash' };
    expect(JSON.stringify(trashReader) === JSON.stringify(expectedReader), '直接開刪除的文件顯示垃圾桶裡的閱讀頁，不能編輯，側欄標示垃圾桶，返回到垃圾桶頁',
      { id: 'delete.direct-url.trashed', expected: expectedReader, actual: trashReader });
    const state = await waitFor(async () => {
      const current = await instance.state();
      return sameIds(indexIds(current), expectedAfterDelete) ? current : null;
    }, 'physical index contains exactly the remaining IDs');
    expect(sameIds(trashedIds(state), [targetId]) && sameIds(vaultIds(state), expectedAfterDelete), '刪除的文件只在 Vault 的垃圾桶',
      { id: 'delete.vault.trash', expected: { trash: [targetId], documents: expectedAfterDelete.length }, actual: { trash: trashedIds(state), documents: vaultIds(state).length } });
  });

  const purgedVideo = expectedIds.find((id) => id !== targetId && channelA.videos.some((video) => `youtube:${video.id}` === id));
  const emptied = expectedIds.filter((id) => id.startsWith('rss:')).slice(0, 2);

  await record.scenario('DOCS-6', '側欄垃圾桶頁、還原、永久刪除與清空的確認', async ({ expect, shot }) => {
    await page.goto(`${instance.url}/documents`);
    await page.getByTestId('nav-trash').click();
    await page.getByTestId('trash-list').waitFor();
    const tab = {
      path: new URL(page.url()).pathname,
      rows: await page.getByTestId('trash-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id'))),
      empty: await page.getByTestId('empty-trash').count(),
    };
    const expectedTab = { path: '/trash', rows: [targetId], empty: 1 };
    expect(JSON.stringify(tab) === JSON.stringify(expectedTab), '側欄「垃圾桶」開啟垃圾桶頁，列出刪除的文件與「清空垃圾桶」',
      { id: 'trash.page', expected: expectedTab, actual: tab });
    await shot('trash-page');

    await page.getByTestId('trash-row').locator('.document-row').click();
    await page.getByTestId('reader-restore').waitFor();
    await shot('trash-reader');
    await page.getByTestId('reader-restore').click();
    await page.getByTestId('trash-empty').waitFor();
    const restored = await waitFor(async () => {
      const current = await instance.state();
      return sameIds(indexIds(current), expectedIds) && sameIds(vaultIds(current), expectedIds) ? current : null;
    }, 'restored document back in the Vault documents and the index');
    const back = { path: new URL(page.url()).pathname, emptyButton: await page.getByTestId('empty-trash').count(), trash: trashedIds(restored), api: listedIds(restored).includes(targetId) };
    expect(back.path === '/trash' && back.emptyButton === 0 && back.trash.length === 0 && back.api, '閱讀頁還原後回到垃圾桶頁（空的時沒有「清空垃圾桶」），文件回到列表、Vault 與索引',
      { id: 'trash.restore', expected: { path: '/trash', emptyButton: 0, trash: [], api: true }, actual: back });
    await shot('trash-empty-state');

    await instance.api(`/api/documents/${encodeURIComponent(purgedVideo)}`, { method: 'DELETE' });
    const row = page.getByTestId('trash-row');
    await row.waitFor();
    const purges = recordRequests(page, 'DELETE', '/api/trash');
    await row.getByTestId('trash-more').click();
    await page.getByTestId('trash-purge').click();
    const confirm = page.getByTestId('confirm-purge');
    await confirm.waitFor();
    await shot('purge-confirm');
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
    const cancelled = { sent: await purges.sent(), trash: trashedIds(await instance.state()) };
    expect(cancelled.sent.length === 0 && sameIds(cancelled.trash, [purgedVideo]), '永久刪除按取消不送出，Vault 不變',
      { id: 'trash.purge.cancel', expected: { sent: [], trash: [purgedVideo] }, actual: cancelled });
    await row.locator('.document-row').click();
    await page.getByTestId('reader-purge').click();
    await confirm.getByRole('button', { name: '永久刪除', exact: true }).click();
    await page.getByTestId('trash-empty').waitFor();
    purges.stop();
    const purged = { path: new URL(page.url()).pathname, ...await instance.state().then((state) => ({ trash: trashedIds(state), purged: purgedIds(state).includes(purgedVideo) })) };
    expect(purged.path === '/trash' && purged.trash.length === 0 && purged.purged, '閱讀頁永久刪除後回到垃圾桶頁，檔案移除並留下已清除紀錄',
      { id: 'trash.purge.data', expected: { path: '/trash', trash: [], purged: true }, actual: purged });

    for (const id of emptied) await instance.api(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await waitFor(async () => await page.getByTestId('trash-row').count() === 2, 'two documents in the trash');
    const empties = recordRequests(page, 'DELETE', '/api/trash');
    await page.getByTestId('empty-trash').click();
    await confirm.waitFor();
    const emptyDialog = { kind: await confirm.getAttribute('data-kind'), count: await confirm.getAttribute('data-count') };
    await shot('empty-confirm');
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
    const kept = { sent: await empties.sent(), trash: trashedIds(await instance.state()) };
    expect(emptyDialog.kind === 'all' && emptyDialog.count === '2' && kept.sent.length === 0 && sameIds(kept.trash, [...emptied].sort()), '清空的確認帶出份數，按取消時 Vault 不變',
      { id: 'trash.empty.cancel', expected: { kind: 'all', count: '2', sent: [], trash: emptied }, actual: { ...emptyDialog, ...kept } });
    await page.getByTestId('empty-trash').click();
    await confirm.getByRole('button', { name: '清空', exact: true }).click();
    await page.getByTestId('trash-empty').waitFor();
    empties.stop();
    const after = await instance.state();
    expect(trashedIds(after).length === 0 && emptied.every((id) => purgedIds(after).includes(id)), '清空後垃圾桶沒有檔案，每份都有已清除紀錄',
      { id: 'trash.empty.data', expected: { trash: [], purged: emptied }, actual: { trash: trashedIds(after), purged: purgedIds(after) } });
  });

  await record.scenario('DOCS-4', '已清除的 YouTube 文件從已刪除狀態重新收集', async ({ expect, shot }) => {
    const expectedAfterRecollect = expectedIds.filter((id) => !emptied.includes(id));
    await page.goto(`${instance.url}/documents/${encodeURIComponent(purgedVideo)}`);
    await page.getByTestId('reader-deleted').waitFor();
    await shot('purged-direct-url');
    await page.getByTestId('reader-recollect').click();
    await page.getByTestId('reader-body').waitFor({ timeout: 60_000 });
    await waitFor(async () => sameIds(indexIds(await instance.state()), expectedAfterRecollect), 'recollected document persisted in index');
    const state = await instance.state();
    const api = listedIds(state);
    const vault = vaultIds(state);
    const index = indexIds(state);
    const purged = purgedIds(state);
    expect(sameIds(api, expectedAfterRecollect), '重新收集後 API 有這份文件',
      { id: 'recollect.api.restored', expected: expectedAfterRecollect, actual: api });
    expect(sameIds(vault, expectedAfterRecollect), '重新收集後 Vault 有這份文件',
      { id: 'recollect.vault.restored', expected: expectedAfterRecollect, actual: vault });
    expect(sameIds(index, expectedAfterRecollect), '重新收集後索引有這份文件',
      { id: 'recollect.index.restored', expected: expectedAfterRecollect, actual: index ?? state.index });
    expect(!purged.includes(purgedVideo), '重新收集後已清除紀錄移除目標',
      { id: 'recollect.purged.cleared', expected: { targetPresent: false }, actual: { ids: purged } });
    await shot('recollected-reader');
  });

  await record.scenario('NORM-7', '設定頁重建搜尋索引後仍搜得到同一批文件且不改寫 Vault', async ({ expect, shot }) => {
    const query = '頻道 A';
    const beforeVault = (await instance.state()).vault.documents;
    const beforeHits = (await instance.api(`/api/search?q=${encodeURIComponent(query)}&limit=50`)).hits.map(({ id }) => id).sort();
    const beforeRebuiltAt = (await instance.api('/api/search/status')).status.lastRebuiltAt ?? null;

    await page.getByTestId('nav-settings').click();
    const card = page.getByTestId('settings-search-index');
    await card.waitFor();
    const beforeCardText = await card.innerText();
    await page.getByTestId('search-rebuild').click();
    const rebuiltStatus = await waitFor(async () => {
      const status = (await instance.api('/api/search/status')).status;
      return status.state === 'ready' && typeof status.lastRebuiltAt === 'string' && status.lastRebuiltAt !== beforeRebuiltAt ? status : null;
    }, 'rebuilt index status updated', { timeout: 30_000 }).catch(async () => (await instance.api('/api/search/status')).status);
    await waitFor(async () => {
      const state = await page.getByTestId('search-index-state').getAttribute('data-state');
      const text = await card.innerText();
      return state === 'ready' && !text.includes('尚未重建') && text !== beforeCardText;
    }, 'rebuilt index card updated', { timeout: 15_000 }).catch(() => undefined);
    const afterCardText = await card.innerText();
    expect(rebuiltStatus.state === 'ready' && typeof rebuiltStatus.lastRebuiltAt === 'string'
      && rebuiltStatus.lastRebuiltAt !== beforeRebuiltAt && !afterCardText.includes('尚未重建'),
    '設定頁重建索引後狀態回到就緒並顯示新的重建時間', {
      id: 'search.rebuild.timestamp',
      expected: { state: 'ready', lastRebuiltAtChanged: true, shownTime: true },
      actual: { state: rebuiltStatus.state, beforeRebuiltAt, afterRebuiltAt: rebuiltStatus.lastRebuiltAt ?? null, cardShowsNever: afterCardText.includes('尚未重建') },
    });
    await card.scrollIntoViewIfNeeded();
    await shot('rebuilt-index');

    const afterHits = (await instance.api(`/api/search?q=${encodeURIComponent(query)}&limit=50`)).hits.map(({ id }) => id).sort();
    const afterVault = (await instance.state()).vault.documents;
    expect(beforeHits.length > 0 && sameIds(afterHits, beforeHits), '重建索引後搜得到同一批文件', {
      id: 'search.rebuild.results', expected: beforeHits, actual: afterHits,
    });
    expect(JSON.stringify(beforeVault) === JSON.stringify(afterVault), '重建索引不改寫 Vault 文件', {
      id: 'search.rebuild.vault', expected: 'unchanged', actual: JSON.stringify(beforeVault) === JSON.stringify(afterVault),
    });
  });
}
