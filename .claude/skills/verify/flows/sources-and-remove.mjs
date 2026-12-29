// Broken, users cannot discover and subscribe to an RSS feed from a webpage with persisted
// settings, removing a subscription drops its kept documents or breaks reading them, or adding
// a web article fails to store its canonical URL and show it in the documents list.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { articles, idle } from '../scripts/lib/index.mjs';
import { apiIds, indexIds, sameIds, trashedIds, vaultIds } from './lib/document-ids.mjs';

export const name = 'sources-and-remove';
export const title = 'RSS 探索與設定、移除訂閱保留文件與加入網頁文章';
export const covers = ['rss-add-page', 'rss-articles', 'rss-settings', 'sub-remove', 'docs-filter', 'reader-view', 'web-add'];

export async function run({ instance, page, record, waitFor }) {
  const by = (id) => page.getByTestId(id);
  const go = async (route) => {
    await page.goto(instance.url + route);
  };

  let feed;
  let keptIds;

  await record.scenario('CONTENT-3', '經網頁探索訂閱 RSS、收齊文章且設定重整後持久化', async ({ expect, shot }) => {
    const articleCount = 5;
    await instance.updateCatalog((catalog) => {
      catalog.feeds['/workspace.xml'] = {
        kind: 'rss2',
        title: '【合成】工作區',
        articles: articles('工作區', articleCount).map((item, index) => ({
          ...item,
          publishedAt: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
        })),
      };
      catalog.feeds['/workspace-blog'] = { kind: 'page', title: '工作區首頁', feeds: [{ href: '/workspace.xml' }] };
    });

    await go('/');
    await by('add-subscription').click();
    await by('add-item-rss-feed').click();
    await by('add-url').fill(`${instance.feedsOrigin}/workspace-blog`);
    await waitFor(async () => await by('add-confirm').isEnabled(), 'announced feed found');
    const action = await by('add-confirm').getAttribute('data-action');
    expect(action === 'subscribe', '網頁探索產生訂閱動作', { id: 'rss.page-discover', expected: 'subscribe', actual: action });
    await shot('feed-recognition');

    await by('add-confirm').click();
    await by('add-dialog').waitFor({ state: 'detached' });
    await idle(instance);
    feed = (await instance.api('/api/subscriptions')).subscriptions.find((entry) => entry.title === '【合成】工作區');
    expect(feed?.documentCount === articleCount, `新 feed 收進 ${articleCount} 篇`, {
      id: 'rss.articles.count', expected: articleCount, actual: feed?.documentCount ?? null,
    });

    await go(`/sources/rss/${encodeURIComponent(feed.id)}`);
    await by('detail-settings').waitFor();
    await by('detail-settings-intervalMinutes').selectOption('30');
    await by('detail-settings-backfillDays').fill('2');
    await by('detail-settings-backfillMaxItems').fill('25');
    await by('detail-settings-backfillMaxItems').press('Enter');
    await waitFor(async () => {
      const saved = (await instance.api('/api/subscriptions')).subscriptions.find((entry) => entry.id === feed.id)?.settings;
      return saved?.intervalMinutes === 30 && saved.backfillDays === 2 && saved.backfillMaxItems === 25;
    }, 'RSS settings saved to API');
    await by('settings-saved').waitFor();
    await page.reload();
    await by('detail-settings').waitFor();
    const persisted = {
      intervalMinutes: await by('detail-settings-intervalMinutes').inputValue(),
      backfillDays: await by('detail-settings-backfillDays').inputValue(),
      backfillMaxItems: await by('detail-settings-backfillMaxItems').inputValue(),
    };
    const wanted = { intervalMinutes: '30', backfillDays: '2', backfillMaxItems: '25' };
    expect(JSON.stringify(persisted) === JSON.stringify(wanted), '設定刷新後仍正確', {
      id: 'rss.settings.persisted', expected: wanted, actual: persisted,
    });
    await shot('rss-settings');
    const stored = await readFile(path.join(instance.runDir, 'vault/settings/rss-subscriptions.json'), 'utf8');
    expect(stored.includes(feed.id), 'RSS 訂閱寫入 Vault', { id: 'rss.vault-stored', expected: true, actual: stored.includes(feed.id) });
  });

  await record.scenario('REMOVE-2', '以預設保留文件確認移除訂閱：列消失，文件留在 API、Vault 與索引', async ({ expect, shot }) => {
    const before = await waitFor(async () => {
      const state = await instance.state();
      const ids = vaultIds(state);
      return ids.length === feed.documentCount && ids.length > 0 && sameIds(apiIds(state), ids) && sameIds(indexIds(state), ids) ? state : null;
    }, 'feed documents in API, Vault and index');
    keptIds = vaultIds(before);

    await by('nav-sources').click();
    const row = by(`source-row-${feed.id}`);
    await row.waitFor();
    await waitFor(async () => (await row.locator('.numeric').innerText()).trim() === String(keptIds.length), `list shows ${keptIds.length} documents`);
    await waitFor(async () => (await by('notice').count()) === 0, 'no toast over the page', { timeout: 15_000 });
    await page.getByRole('button', { name: `${feed.title} 的更多動作`, exact: true }).click();
    await page.getByRole('menuitem', { name: '移除', exact: true }).click();
    const dialog = by('confirm-remove');
    await dialog.waitFor();

    const choices = {
      keep: await by('remove-keep').isChecked(),
      delete: await by('remove-delete').isChecked(),
      documents: Number(await dialog.getAttribute('data-documents')),
    };
    const expectedChoices = { keep: true, delete: false, documents: keptIds.length };
    expect(JSON.stringify(choices) === JSON.stringify(expectedChoices), '確認框預設勾選保留文件，並寫出份數', {
      id: 'remove.default-keep', expected: expectedChoices, actual: choices,
    });
    await shot('remove-confirm');

    await by('confirm-remove-button').click();
    await dialog.waitFor({ state: 'detached', timeout: 15_000 });
    await row.waitFor({ state: 'detached', timeout: 15_000 }).catch(() => undefined);
    const notice = await by('notice').getAttribute('data-tone', { timeout: 5_000 }).catch(() => null);
    expect(notice === 'ok', '顯示移除成功的提示', { id: 'remove.notice', expected: 'ok', actual: notice });

    const listed = (await instance.api('/api/subscriptions')).subscriptions.some((entry) => entry.id === feed.id);
    const gone = { row: await row.count(), subscribed: listed };
    expect(gone.row === 0 && !gone.subscribed, '列消失，API 不再有這個訂閱', {
      id: 'remove.gone', expected: { row: 0, subscribed: false }, actual: gone,
    });

    const state = await instance.state();
    const stored = state.vault.files?.['settings/rss-subscriptions.json'];
    const file = {
      subscribed: stored?.subscriptions?.some((entry) => entry.id === feed.id) ?? null,
      removed: stored?.removed?.some((entry) => entry.id === feed.id) ?? null,
    };
    expect(file.subscribed === false && file.removed === true, 'Vault 的訂閱檔不再訂閱它，並記下移除', {
      id: 'remove.vault-subscription', expected: { subscribed: false, removed: true }, actual: stored ? file : 'rss-subscriptions.json 不存在',
    });
    const kept = { api: apiIds(state), vault: vaultIds(state), index: indexIds(state) };
    expect(sameIds(kept.api, keptIds) && sameIds(kept.vault, keptIds) && sameIds(kept.index, keptIds), '文件在 API、Vault 與索引一份不少', {
      id: 'remove.documents-kept', expected: keptIds, actual: kept,
    });
    const trashed = trashedIds(state);
    expect(trashed.length === 0, '沒有文件進垃圾桶', { id: 'remove.nothing-trashed', expected: [], actual: trashed });
    await shot('removed');
  });

  await record.scenario('REMOVE-3', '文件頁標示已移除的來源，保留的文件仍可閱讀', async ({ expect, shot }) => {
    await by('nav-documents').click();
    await by('page-documents').waitFor();
    const summary = by('documents-summary');
    await waitFor(async () => await summary.getAttribute('data-loading') === 'false' && await summary.getAttribute('data-total') === String(keptIds.length),
      'documents listed', { timeout: 15_000 }).catch(() => undefined);
    const value = `rss:${feed.id}`;
    const source = (await instance.api('/api/documents/sources')).sources?.groups?.flatMap((group) => group.publishers).find((entry) => entry.id === feed.id) ?? null;
    const option = await by('documents-source').locator(`option[value="${value}"]`).count();
    expect(option === 1 && source?.removed === true && source.count === keptIds.length, '來源選項列出已移除的訂閱，API 標示已移除與份數', {
      id: 'remove.source-option',
      expected: { option: 1, removed: true, count: keptIds.length },
      actual: { option, removed: source?.removed ?? null, count: source?.count ?? null },
    });
    if (option !== 1) return;

    await by('documents-source').selectOption(value);
    await waitFor(async () => (await page.locator('.document-row').count()) === keptIds.length, 'removed source lists its documents', { timeout: 15_000 }).catch(() => undefined);
    const rows = await page.locator('.document-row').count();
    expect(rows === keptIds.length, '篩選已移除的來源列出全部文件', { id: 'remove.filter', expected: keptIds.length, actual: rows });

    await page.locator('.document-row').first().click();
    await by('reader-body').waitFor();
    const body = await by('reader-body').innerText();
    const publisher = { text: (await by('reader-publisher').innerText()).trim(), href: await by('reader-publisher').getAttribute('href') };
    expect(body.includes('工作區'), '保留的文件仍可閱讀', { id: 'remove.reader', expected: '包含工作區', actual: body.slice(0, 80) });
    expect(publisher.text === feed.title && publisher.href === null, '發布者顯示名稱，不再連到已移除的訂閱', {
      id: 'remove.publisher', expected: { text: feed.title, href: null }, actual: publisher,
    });
    await shot('removed-reader');
  });

  await record.scenario('CONTENT-7', '加入一篇網頁文章，去掉追蹤參數並出現在文件列表', async ({ expect, shot }) => {
    await go('/documents');
    await by('add-document').click();
    await by('add-item-url').click();
    await by('add-url').fill(`${instance.feedsOrigin}/news/web-1?utm_source=verify`);
    await waitFor(async () => await by('add-confirm').isEnabled(), 'recognition ready');
    await by('add-confirm').click();
    await by('add-dialog').waitFor({ state: 'detached' });
    await idle(instance);

    const web = await waitFor(
      async () => (await instance.api('/api/documents?sourceType=web')).documents.find((doc) => doc.title === '【合成】網頁文章') ?? null,
      'web page collected',
    );
    expect(web.sourceUrl === `${instance.feedsOrigin}/news/web-1`, '網頁文件的來源是去掉追蹤參數的 canonical 網址', {
      id: 'web.source-url', expected: `${instance.feedsOrigin}/news/web-1`, actual: web.sourceUrl,
    });
    await go('/documents');
    const row = page.locator(`a.document-row[href="/documents/${encodeURIComponent(web.id)}"]`);
    await row.waitFor();
    const count = await row.count();
    expect(count === 1, '網頁文件出現在文件列表', { id: 'web.listed', expected: 1, actual: count });
    await shot('web-listed');
  });
}
