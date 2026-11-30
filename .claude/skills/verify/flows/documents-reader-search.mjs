// The edges of browsing and deleting synthetic documents at 22 documents: two pages, the page kept
// in the URL across reading a document, a search starting from the first page and clearing it
// returning to browsing, taking a document back to draft from its row menu and publishing it from
// the Reader with the status filter and its counts following, the Documents page a deletion returns
// to with its search kept, the trash page from the sidebar and a trashed document's Reader that cannot be edited, restoring, permanent
// deletion and emptying with their confirmations, the trash retention in Settings, and recollecting
// a purged ID, checked in the Vault, the API and the index. Without it a user loses their place after
// deleting, a deleted document cannot be brought back from the trash or by recollecting, a cancelled
// confirmation still deletes, or a status change leaves the list showing the old status. Filtering,
// searching, reading and the delete confirmation with its data checks are asserted by core-journey;
// search after a rebuild and a restart by search-normalization. Collection only establishes the
// precondition; every behavior this flow proves is driven through the Documents and Reader screens.
import { articles } from '../scripts/lib/synthetic.mjs';
import { collect, idle, subscribe } from '../scripts/lib/seed.mjs';
import { apiIds as listedIds, indexIds, purgedIds, sameIds, trashedIds, vaultIds } from './lib/document-ids.mjs';
import { recordRequests } from './lib/requests.mjs';

export const name = 'documents-reader-search';
export const title = '文件分頁、草稿與正式、刪除後導向、垃圾桶頁、還原與永久刪除、重新收集';
export const covers = ['docs-list', 'docs-search', 'docs-status', 'reader-delete', 'docs-trash', 'reader-recollect'];

const rowHrefs = (page) => page.locator('.document-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('href')));
/** The Documents page summary once it shows `total` loaded results in `mode`. */
const summaryShows = async (page, mode, total) => {
  const element = page.getByTestId('documents-summary');
  return await element.getAttribute('data-loading') === 'false' && await element.getAttribute('data-mode') === mode
    && await element.getAttribute('data-total') === String(total);
};

export async function run({ instance, page, record, waitFor }) {
  // The product page size is 20. A (5) + RSS (16) + one D video gives 22 deterministic documents,
  // so the list has a real second page without making subscription behavior part of this flow.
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

  await record.scenario('DOCS-1', '文件列表與分頁', async ({ expect, shot }) => {
    await waitFor(() => summaryShows(page, 'browse', 22), '22 documents listed');
    const firstCount = await page.locator('.document-row').count();
    expect(firstCount === 20, '第一頁列出 20 份文件', { id: 'list.page1.count', expected: 20, actual: firstCount });
    const preconditionApi = listedIds(precondition);
    const preconditionIndex = indexIds(precondition);
    expect(sameIds(preconditionApi, expectedIds) && sameIds(preconditionIndex, expectedIds), '前置資料的 API、Vault 與索引是同一組 22 個 ID',
      { id: 'list.precondition.ids', expected: expectedIds, actual: { api: preconditionApi, vault: expectedIds, index: preconditionIndex } });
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
    await page.getByTestId('documents-search').fill(targetQuery);
    await page.getByTestId('documents-search').press('Enter');
    await waitFor(async () => await page.getByTestId('documents-summary').getAttribute('data-mode') === 'search'
      && await page.getByTestId('documents-summary').getAttribute('data-loading') === 'false', 'search results');
    const searched = pageParam();
    expect(searched === null, '搜尋從第一頁開始', { id: 'list.search.first-page', expected: null, actual: searched });
    await page.getByRole('button', { name: '清除搜尋', exact: true }).click();
    await waitFor(() => summaryShows(page, 'browse', 22), 'browse restored').catch(() => undefined);
    const cleared = { mode: await page.getByTestId('documents-summary').getAttribute('data-mode'), query: await page.getByTestId('documents-search').inputValue() };
    expect(cleared.mode === 'browse' && cleared.query === '', '清除搜尋回到瀏覽', { id: 'list.search.clear', expected: { mode: 'browse', query: '' }, actual: cleared });
  });

  await record.scenario('DOCS-5', '改回草稿、狀態篩選與從閱讀頁發布', async ({ expect, shot }) => {
    await waitFor(() => summaryShows(page, 'browse', 22), 'browse list before the status change');
    // Collection order decides the newest-first list, so the target is a YouTube document on the
    // first page; the RSS counts below then stay all published.
    const firstPage = await rowHrefs(page);
    const draftHref = firstPage.find((href) => decodeURIComponent(href.slice('/documents/'.length)).startsWith('youtube:'));
    if (!draftHref) throw new Error(`documents-reader-search needs a YouTube document on the first page; got ${JSON.stringify(firstPage)}`);
    const draftId = decodeURIComponent(draftHref.slice('/documents/'.length));
    const draftTitle = (await instance.api(`/api/documents/${encodeURIComponent(draftId)}`)).document.title;
    const row = page.locator('.document-item', { has: page.locator(`a[href="/documents/${encodeURIComponent(draftId)}"]`) });
    const counts = async () => Object.fromEntries(await Promise.all(['all', 'draft', 'published'].map(async (key) =>
      [key, Number(await page.getByTestId(`documents-status-${key}`).locator('.count').innerText())])));
    const countsAre = async (expected) => JSON.stringify(await counts()) === JSON.stringify(expected);
    const stored = async () => {
      const state = await instance.state();
      const file = (state.vault.documents ?? []).find((document) => document.frontmatter?.collector?.id === draftId);
      return { status: file?.frontmatter?.status ?? null, updatedAt: file?.frontmatter?.collector?.updated_at ?? null, contentHash: file?.contentHash ?? null };
    };

    const initial = await counts();
    expect(JSON.stringify(initial) === JSON.stringify({ all: 22, draft: 0, published: 22 }), '收集的文件都是正式',
      { id: 'status.initial.counts', expected: { all: 22, draft: 0, published: 22 }, actual: initial });
    const before = await stored();

    await row.getByTestId('document-more').click();
    const action = page.getByTestId('document-status-action');
    const menuText = await action.innerText();
    await shot('row-menu');
    await action.click();
    await waitFor(async () => await row.getByTestId('document-draft-chip').count() === 1
      && await countsAre({ all: 22, draft: 1, published: 21 }), 'row shows the draft chip and the counts follow');
    const drafted = { api: (await instance.api(`/api/documents/${encodeURIComponent(draftId)}`)).document.status, vault: await stored() };
    expect(menuText.trim() === '改回草稿' && drafted.api === 'draft' && drafted.vault.status === 'draft',
      '正式文件的選單「改回草稿」把文件改成草稿', { id: 'status.row.draft', expected: { menu: '改回草稿', api: 'draft', vault: 'draft' }, actual: { menu: menuText.trim(), api: drafted.api, vault: drafted.vault.status } });
    expect(drafted.vault.contentHash === before.contentHash && drafted.vault.updatedAt !== null && before.updatedAt === null,
      '改狀態只更新狀態與修改時間，正文不變', { id: 'status.row.file', expected: { contentHash: before.contentHash, updatedAt: 'set' }, actual: drafted.vault });
    await shot('row-drafted');

    await page.getByTestId('documents-status-draft').click();
    await waitFor(() => summaryShows(page, 'browse', 1), 'draft filter lists one document');
    const draftRows = await rowHrefs(page);
    expect(draftRows.length === 1 && draftRows[0] === `/documents/${encodeURIComponent(draftId)}` && new URL(page.url()).searchParams.get('status') === 'draft',
      '「草稿」只列草稿，狀態記在網址', { id: 'status.filter.draft', expected: { rows: [draftId], url: 'draft' }, actual: { rows: draftRows, url: new URL(page.url()).searchParams.get('status') } });
    await page.getByTestId('documents-source').selectOption('rss');
    await page.getByTestId('documents-no-results').waitFor();
    const rssCounts = await counts();
    expect(rssCounts.draft === 0 && rssCounts.published === 16, '來源篩選與狀態篩選一起作用，篇數跟著來源',
      { id: 'status.filter.source', expected: { draft: 0, published: 16 }, actual: rssCounts });
    await page.getByTestId('documents-source').selectOption('');
    await page.getByTestId('documents-search').fill(draftTitle);
    await page.getByTestId('documents-search').press('Enter');
    await waitFor(() => summaryShows(page, 'search', 1), 'draft search finds the draft');
    const searched = { rows: await rowHrefs(page), counts: await counts() };
    expect(searched.rows[0] === `/documents/${encodeURIComponent(draftId)}` && searched.counts.draft === 1,
      '搜尋與狀態篩選一起作用', { id: 'status.filter.search', expected: { rows: [draftId], draft: 1 }, actual: searched });
    await shot('draft-filter-search');
    await page.getByRole('button', { name: '清除搜尋', exact: true }).click();
    await waitFor(() => summaryShows(page, 'browse', 1), 'draft filter after clearing the search');

    await row.locator('.document-row').click();
    await page.getByTestId('reader-body').waitFor();
    const statusButton = page.getByTestId('reader-status');
    const draftReader = { chip: await page.getByTestId('reader-draft-chip').count(), text: (await statusButton.innerText()).trim(), primary: (await statusButton.getAttribute('class')).includes('primary') };
    expect(draftReader.chip === 1 && draftReader.text === '發布' && draftReader.primary, '閱讀草稿：草稿標記與主要按鈕「發布」',
      { id: 'status.reader.draft', expected: { chip: 1, text: '發布', primary: true }, actual: draftReader });
    await shot('reader-draft');
    await statusButton.click();
    await waitFor(async () => (await statusButton.innerText()).trim() === '改回草稿' && await page.getByTestId('reader-draft-chip').count() === 0, 'reader shows the published state');
    const publishedReader = { primary: (await statusButton.getAttribute('class')).includes('primary'), api: (await instance.api(`/api/documents/${encodeURIComponent(draftId)}`)).document.status, vault: (await stored()).status };
    expect(!publishedReader.primary && publishedReader.api === 'published' && publishedReader.vault === 'published', '發布後標記消失，按鈕換成一般按鈕「改回草稿」',
      { id: 'status.reader.published', expected: { primary: false, api: 'published', vault: 'published' }, actual: publishedReader });
    await shot('reader-published');

    await page.locator('.reader-bar').getByRole('button', { name: '文件', exact: true }).click();
    await page.getByTestId('documents-no-results').waitFor();
    await waitFor(() => countsAre({ all: 22, draft: 0, published: 22 }), 'list counts after publishing in the reader');
    const returned = await counts();
    expect(JSON.stringify(returned) === JSON.stringify({ all: 22, draft: 0, published: 22 }), '回到列表時篇數已更新',
      { id: 'status.list.after-reader', expected: { all: 22, draft: 0, published: 22 }, actual: returned });
    await shot('list-after-publish');
    await page.getByTestId('documents-status-all').click();
    await waitFor(() => summaryShows(page, 'browse', 22), 'every status listed again');
  });

  await record.scenario('DOCS-3', '從搜尋結果刪除後導向、直接開啟垃圾桶裡的文件', async ({ expect, shot }) => {
    // Searching and opening the result set up the deletion; core-journey asserts both.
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
    expect(new URL(page.url()).pathname === '/documents', '刪除後目前實作導向文件頁',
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

  await record.scenario('DOCS-6', '側欄的垃圾桶頁、還原、永久刪除與清空的確認、設定保留天數', async ({ expect, shot }) => {
    await page.goto(`${instance.url}/documents`);
    await page.getByTestId('nav-trash').click();
    await page.getByTestId('trash-list').waitFor();
    const tab = {
      path: new URL(page.url()).pathname,
      title: (await page.getByTestId('page-trash').locator('h1').innerText()).trim(),
      rows: await page.getByTestId('trash-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id'))),
      empty: await page.getByTestId('empty-trash').count(),
    };
    const expectedTab = { path: '/trash', title: '垃圾桶', rows: [targetId], empty: 1 };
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
    await row.getByTestId('trash-restore').click();
    await page.getByTestId('trash-empty').waitFor();
    const rowRestored = await waitFor(async () => {
      const current = await instance.state();
      return sameIds(indexIds(current), expectedIds) && sameIds(vaultIds(current), expectedIds) ? current : null;
    }, 'row restore puts the document back in the Vault documents and the index').catch(() => instance.state());
    expect(trashedIds(rowRestored).length === 0 && vaultIds(rowRestored).includes(purgedVideo), '垃圾桶頁的「還原」讓文件回到 Vault 與索引',
      { id: 'trash.row-restore', expected: { trash: [], documents: purgedVideo }, actual: { trash: trashedIds(rowRestored), restored: vaultIds(rowRestored).includes(purgedVideo) } });

    await instance.api(`/api/documents/${encodeURIComponent(purgedVideo)}`, { method: 'DELETE' });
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

    await page.getByTestId('nav-settings').click();
    const retention = page.getByTestId('trash-retention');
    await waitFor(async () => await retention.getAttribute('data-days') === '30', 'retention shows the default');
    await page.getByTestId('trash-retention-days').selectOption('7');
    await waitFor(async () => (await instance.api('/api/trash-retention')).retentionDays === 7, 'API reads the new retention');
    const days = { api: (await instance.api('/api/trash-retention')).retentionDays, vault: (await instance.state()).vault.files?.['settings/trash.json']?.retentionDays };
    expect(days.api === 7 && days.vault === 7, '設定頁改保留天數後 API 與 Vault 讀到新值', { id: 'trash.retention', expected: { api: 7, vault: 7 }, actual: days });
    await retention.scrollIntoViewIfNeeded();
    await shot('settings-retention');
  });

  await record.scenario('DOCS-4', '已清除的文件從已刪除狀態重新收集', async ({ expect, shot }) => {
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
}
