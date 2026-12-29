// Broken, losing the network hides the offline banner, leaves network-only actions enabled, lets
// manual checks queue jobs while offline, shows false failure phases on subscription rows, or
// fails to recover and complete downloads once connectivity returns.
import { collect, idle, subscribe } from '../scripts/lib/index.mjs';
import { subscriptionStatuses } from './lib/status-sequence.mjs';
import { watch, watched } from './lib/watch.mjs';

export const name = 'offline-recover';
export const title = '斷網橫幅、停用聯網動作與恢復收尾';
export const covers = ['sub-status', 'sub-check', 'sub-offline'];

const ERROR_PHASES = ['failing', 'retrying', 'auto_paused'];

export async function run({ instance, page, openPage, record, waitFor }) {
  const catalog = await instance.catalog();
  const [a, d] = ['verify-a', 'verify-d'].map((handle) => catalog.youtube.channels.find((source) => source.handle === handle));
  const rowOf = (source) => `source-row-${source.id}`;
  const apiStatus = async (source) => (await instance.api('/api/subscriptions')).subscriptions.find((entry) => entry.id === source.id)?.checkStatus ?? null;
  const connectivity = async () => (await instance.api('/api/health')).connectivity ?? null;
  const jobCount = async () => (await instance.api('/api/jobs?state=all&limit=100')).jobs.length;
  const disabled = async (target, testId) => target.getByTestId(testId).first().isDisabled();
  let jobsPage;
  let documentsPage;

  await record.scenario('OFF-1', '準備：A 下載中，工作頁有一個失敗項目', async ({ expect }) => {
    const failing = d.videos[1].id;
    await instance.updateCatalog((current) => { current.youtube.failVideo = failing; });
    await collect(instance, `https://www.youtube.com/watch?v=${failing}`);
    await idle(instance);
    await instance.updateCatalog((current) => { current.youtube.holdCaptures = true; });
    await subscribe(instance, `https://www.youtube.com/@${a.handle}`);
    await waitFor(async () => (await apiStatus(a))?.state === 'downloading'
      && Object.keys(await instance.held()).some((key) => key.startsWith('capture:')), 'A downloading with a capture held', { timeout: 60_000 });
    await page.getByTestId('nav-sources').click();
    await page.getByTestId('page-sources').waitFor();
    await watch(page, 'status', subscriptionStatuses);
    const state = await connectivity();
    expect(state?.state === 'online', '開始時 health 的 connectivity 為 online', { id: 'start.online', expected: 'online', actual: state });
  });

  await record.scenario('OFF-2', '斷網：顯示全域橫幅、停用聯網按鈕、立即檢查被拒絕', async ({ expect, shot }) => {
    await instance.updateCatalog((current) => { current.network = 'offline'; current.youtube.holdCaptures = false; });
    const banner = page.getByTestId('offline-banner');
    await banner.waitFor({ timeout: 30_000 });
    const state = await connectivity();
    expect(state?.state === 'offline' && typeof state.checkedAt === 'string', 'health 的 connectivity 為 offline 並有確認時間',
      { id: 'offline.health', expected: 'offline', actual: state });
    const checkedAt = await banner.getAttribute('data-checked-at');
    expect(checkedAt !== null && checkedAt === state?.checkedAt, '頁面上方顯示沒有網路的訊息，確認時間與 health 相同',
      { id: 'offline.banner', expected: state?.checkedAt ?? '確認時間', actual: checkedAt });

    const addDisabled = await disabled(page, 'add-subscription');
    expect(addDisabled, '「新增訂閱」停用', { id: 'offline.add-subscription', expected: true, actual: addDisabled });
    const checkEnabled = !(await disabled(page, 'check-all'));
    expect(checkEnabled, '「立即檢查」保持可按', { id: 'offline.check-all.enabled', expected: true, actual: checkEnabled });
    await shot('sources-offline');

    documentsPage = await openPage('/documents');
    await documentsPage.getByTestId('offline-banner').waitFor({ timeout: 15_000 });
    await documentsPage.getByTestId('add-document').click();
    const documentAdd = {
      menu: await disabled(documentsPage, 'add-document'),
      url: await documentsPage.getByTestId('add-item-url').getAttribute('aria-disabled'),
      note: await documentsPage.getByTestId('add-item-note').getAttribute('aria-disabled'),
    };
    await documentsPage.keyboard.press('Escape');
    expect(JSON.stringify(documentAdd) === JSON.stringify({ menu: false, url: 'true', note: null }), '文件頁「新增」只停用需要網路的「網址」，「寫筆記」可用',
      { id: 'offline.add-document', expected: { menu: false, url: 'true', note: null }, actual: documentAdd });
    await shot('documents-offline', documentsPage);

    jobsPage = await openPage('/jobs');
    await jobsPage.getByTestId('offline-banner').waitFor({ timeout: 15_000 });
    await jobsPage.getByTestId('job-retry').first().waitFor({ timeout: 15_000 });
    const retry = await disabled(jobsPage, 'job-retry');
    expect(retry, '工作頁失敗項目的「重試」停用', { id: 'offline.job-retry', expected: true, actual: retry });
    await shot('jobs-offline', jobsPage);

    const before = await jobCount();
    await waitFor(async () => (await page.getByTestId('notice').count()) === 0, 'no toast over the page', { timeout: 15_000 });
    await page.getByTestId('check-all').click();
    const notice = page.getByTestId('notice');
    await notice.waitFor({ timeout: 15_000 });
    const tone = await notice.getAttribute('data-tone');
    expect(tone === 'error', '按「立即檢查」顯示錯誤提示', { id: 'offline.check-all.refused', expected: 'error', actual: tone });
    const after = await jobCount();
    expect(after === before, '立即檢查沒有開始工作', { id: 'offline.check-all.no-job', expected: before, actual: after });
    await shot('check-all-refused');
  });

  await record.scenario('OFF-3', '恢復：橫幅消失、按鈕恢復可按、A 完成且訂閱列未出現錯誤', async ({ expect, shot, note }) => {
    await instance.updateCatalog((current) => { current.network = 'online'; });
    await page.getByTestId('offline-banner').waitFor({ state: 'detached', timeout: 30_000 });
    const state = await connectivity();
    expect(state?.state === 'online', 'health 的 connectivity 回到 online', { id: 'online.health', expected: 'online', actual: state });
    const addEnabled = !(await disabled(page, 'add-subscription'));
    expect(addEnabled, '「新增訂閱」恢復可按', { id: 'online.add-subscription', expected: true, actual: addEnabled });

    await waitFor(async () => (await apiStatus(a))?.state === 'scheduled', 'A scheduled', { timeout: 120_000 });
    await idle(instance);

    const documentsOf = async () => (await page.getByTestId(rowOf(a)).locator('[role="cell"].numeric').innerText()).trim();
    const count = await waitFor(async () => {
      const value = await documentsOf();
      return value === String(a.videos.length) ? value : null;
    }, 'A row documents', { timeout: 15_000 }).catch(documentsOf);
    expect(count === String(a.videos.length), `A 的列顯示 ${a.videos.length} 份文件`, { id: 'online.a.documents', expected: String(a.videos.length), actual: count });

    const statuses = await watched(page, 'status');
    const errors = Object.fromEntries(Object.entries(statuses).map(([row, samples]) => [row, samples.map((sample) => sample.value).filter((value) => ERROR_PHASES.includes(value.split(' ')[0]))]));
    note('statusSequences', Object.fromEntries(Object.entries(statuses).map(([row, samples]) => [row, samples.map((sample) => sample.value)])));
    const shown = Object.values(errors).flat();
    expect(shown.length === 0, '整段期間訂閱列沒有出現錯誤', { id: 'rows.no-error', expected: [], actual: errors });
    await shot('recovered');
    await jobsPage?.close();
    await documentsPage?.close();
  });
}
