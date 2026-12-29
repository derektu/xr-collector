// Broken, users without a Vault cannot see the three onboarding entries, create a Vault with
// conflict detection, recover when the previous Vault goes missing or is replaced by a non-Vault
// folder, or initialize a Vault from an export package with working search.
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { collect, idle, subscribe } from '../scripts/lib/index.mjs';
import { renameRetry } from '../scripts/lib/platform.mjs';

export const name = 'onboarding';
export const title = '開始使用：建立、開啟既有（含原庫遺失）與從匯出檔建立';
export const vault = 'none';
export const covers = ['onboarding-home', 'onboarding-create', 'onboarding-open', 'onboarding-missing', 'onboarding-from-export'];

export async function run({ instance, page, record, waitFor }) {
  const button = (id) => page.getByTestId(id);
  const documents = path.join(instance.runDir, 'documents');
  const first = path.join(documents, 'XR Collector');
  const moved = path.join(documents, 'XR Collector (moved)');
  const exportFile = path.join(instance.runDir, 'exports', 'my-vault.zip');
  const home = async () => { await button('onboarding-home').waitFor(); };
  const restartAtRoot = async () => {
    await page.goto(instance.url);
    await instance.restart({ page });
  };
  const previewState = async () => ({
    path: await button('new-vault-preview').getAttribute('data-path'),
    problem: await button('new-vault-preview').getAttribute('data-problem') === 'true',
  });
  const preview = (expected) => waitFor(async () => JSON.stringify(await previewState()) === JSON.stringify(expected), `preview ${JSON.stringify(expected)}`)
    .catch(() => undefined);
  const at = (folder) => ({ path: folder, problem: false });
  const refused = { path: null, problem: true };
  const vaultPath = async () => (await instance.api('/api/vault/status')).vaultPath;
  const submitRefused = async (confirm, error, route) => {
    const answer = page.waitForResponse((response) => new URL(response.url()).pathname === route && response.request().method() === 'POST');
    await button(confirm).click();
    const status = (await answer).status();
    await waitFor(async () => await button(confirm).isEnabled(), 'form usable again').catch(() => undefined);
    return { status, problem: (await previewState()).problem, error: await button(error).count() };
  };
  const documentCount = async () => (await instance.api('/api/documents')).documents.length;
  const subscriptionCount = async () => (await instance.api('/api/subscriptions')).subscriptions.length;

  await home();

  await record.scenario('OB-W1', '沒有知識庫時看到三個入口', async ({ expect, themed }) => {
    const entries = ['onboarding-create', 'onboarding-open', 'onboarding-from-export'];
    const shown = await button('onboarding-entries').locator('[data-testid]').evaluateAll((elements, ids) => elements
      .map((element) => element.dataset.testid).filter((id) => ids.includes(id)), entries);
    expect(JSON.stringify(shown) === JSON.stringify(entries), '建立、開啟既有、從匯出檔建立三個入口依序出現', { id: 'ob.entries', expected: entries, actual: shown });
    expect(await button('onboarding-original-failure').count() === 0, '首次啟動沒有原知識庫提示', { id: 'ob.no-warning' });
    expect(await page.getByRole('button', { name: 'AI 助理連線', exact: true }).isVisible(), 'AI 助理連線入口保留', { id: 'ob.agent-entry' });
    await themed('home');
  });

  await record.scenario('OB-W2', '建立表單：同名衝突預覽與拒絕；用預設值建立後進入 App', async ({ expect, shot, themed }) => {
    await mkdir(path.join(documents, 'Taken'));
    await button('onboarding-create').click();
    await button('onboarding-create-form').waitFor();
    const nameInput = button('new-vault-name');
    const location = button('new-vault-location-input');
    expect(await nameInput.inputValue() === 'XR Collector', '名稱預設 XR Collector', { id: 'ob.create.default-name', actual: await nameInput.inputValue() });
    expect(await location.inputValue() === documents, '位置預設為文件資料夾', { id: 'ob.create.default-location', expected: documents, actual: await location.inputValue() });
    await preview(at(first));
    const ready = await previewState();
    expect(ready.path === first && !ready.problem, '預設值預覽 文件/XR Collector', { id: 'ob.create.default-preview', expected: at(first), actual: ready });
    await themed('create');

    await nameInput.fill('Taken');
    await preview(refused);
    const conflictState = await previewState();
    expect(conflictState.problem, '同名資料夾於預覽說明原因', { id: 'ob.create.conflict', expected: refused, actual: conflictState });
    await shot('create-conflict');
    const answer = await submitRefused('onboarding-create-confirm', 'onboarding-error', '/api/vault/setup');
    const refusedCreate = { ...answer, vaultState: (await instance.api('/api/vault/setup')).vault.state };
    expect(refusedCreate.status >= 400 && refusedCreate.problem && refusedCreate.error === 0 && refusedCreate.vaultState !== 'ready',
      '按下建立時伺服器拒絕同名的資料夾，原因只在預覽顯示一次', {
        id: 'ob.create.server-refuses', expected: { status: '4xx', problem: true, error: 0, vaultState: '不是 ready' }, actual: refusedCreate,
      });

    await nameInput.fill('XR Collector');
    await preview(at(first));
    await button('onboarding-back').click();
    await home();
    expect(await button('onboarding-error').count() === 0, '返回首頁不帶錯誤', { id: 'ob.create.back' });
    await button('onboarding-create').click();
    await preview(at(first));
    await button('onboarding-create-confirm').click();
    await button('nav-settings').waitFor({ timeout: 30_000 });
    expect(await vaultPath() === first, '用預設值建立的資料夾是 文件/XR Collector', { id: 'ob.create.path', expected: first, actual: await vaultPath() });
    const entries = await readdir(first);
    expect(entries.includes('xr-collector-vault.json'), '新資料夾是知識庫', { id: 'ob.create.marker', actual: entries });
    expect(JSON.stringify(await readdir(path.join(documents, 'Taken'))) === '[]', '同名的既有資料夾沒有被動到', { id: 'ob.create.taken-untouched' });
  });

  await collect(instance, 'https://www.youtube.com/watch?v=vD000000001');
  await subscribe(instance, 'https://www.youtube.com/@verify-a');
  await idle(instance);
  const exported = { documents: await documentCount(), subscriptions: await subscriptionCount() };
  await mkdir(path.dirname(exportFile), { recursive: true });
  await instance.api('/api/vault/export', { method: 'POST', body: JSON.stringify({ path: exportFile }) });
  await waitFor(async () => (await instance.api('/api/vault/status')).state === 'completed', 'export completed');

  await record.scenario('OB-W4', '原知識庫改名後重開：提示原路徑，開啟一般資料夾顯示錯誤，開啟新名稱後正常使用', async ({ expect, shot }) => {
    await renameRetry(first, moved);
    await restartAtRoot();
    await home();
    const warning = await button('onboarding-original-failure').getAttribute('data-path', { timeout: 5_000 }).catch(() => null);
    expect(warning === first, '提示框說明原知識庫無法開啟並顯示原路徑', { id: 'ob.missing.warning', expected: first, actual: warning });
    await shot('missing-vault');

    await button('onboarding-open').click();
    await button('onboarding-open-path').fill(path.join(documents, 'Taken'));
    await button('onboarding-open-confirm').click();
    await button('onboarding-error').waitFor();
    const error = await button('onboarding-error').count();
    expect(error === 1, '選到一般資料夾時說明原因', { id: 'ob.open.not-a-vault', expected: 1, actual: error });
    expect(await button('onboarding-home').isVisible(), '仍在首頁', { id: 'ob.open.stays-home' });
    await shot('open-not-a-vault');

    await button('onboarding-open-path').fill(moved);
    await button('onboarding-open-confirm').click();
    await button('nav-settings').waitFor({ timeout: 30_000 });
    expect(await vaultPath() === moved && await documentCount() === exported.documents, '開啟改名後的知識庫，文件還在',
      { id: 'ob.open.moved', expected: { vaultPath: moved, documents: exported.documents }, actual: { documents: await documentCount() } });
  });

  await record.scenario('OB-W5', '從匯出檔建立：顯示匯出內容，名稱預設為來源資料夾名稱，建立後文件與訂閱一致', async ({ expect, shot }) => {
    await rm(path.join(instance.runDir, 'profile', 'vault-selection.json'), { force: true });
    await restartAtRoot();
    await home();
    await button('onboarding-from-export').click();
    await button('onboarding-import-form').waitFor();
    expect(await button('onboarding-import-confirm').isDisabled(), '尚未選擇匯出檔時不能建立', { id: 'ob.export.needs-file' });
    await button('onboarding-package-input').fill(exportFile);
    await button('onboarding-package-read').click();
    await waitFor(async () => (await button('onboarding-package-summary').count()) === 1, 'package described');
    const summary = button('onboarding-package-summary');
    const described = {
      documents: Number(await summary.getAttribute('data-documents')),
      subscriptions: Number(await summary.getAttribute('data-subscriptions')),
      exportedAt: Boolean(await summary.getAttribute('data-exported-at')),
    };
    const wanted = { ...exported, exportedAt: true };
    expect(JSON.stringify(described) === JSON.stringify(wanted), '顯示匯出日期、文件數與訂閱數', { id: 'ob.export.summary', expected: wanted, actual: described });
    const defaultName = await button('new-vault-name').inputValue();
    expect(defaultName === 'XR Collector', '名稱預設為匯出時的資料夾名稱', { id: 'ob.export.default-name', expected: 'XR Collector', actual: defaultName });
    await preview(at(first));
    await shot('from-export');
    await button('onboarding-import-confirm').click();
    await button('nav-settings').waitFor({ timeout: 30_000 });
    const result = { vaultPath: await vaultPath(), documents: await documentCount(), subscriptions: await subscriptionCount() };
    expect(result.vaultPath === first && result.documents === exported.documents && result.subscriptions === exported.subscriptions, '建立的知識庫有匯出前的文件與訂閱',
      { id: 'ob.export.contents', expected: { vaultPath: first, ...exported }, actual: result });
    expect((await readdir(moved)).includes('xr-collector-vault.json'), '來源知識庫沒有被動到', { id: 'ob.export.source-untouched' });
    await waitFor(async () => (await instance.api('/api/search/status')).status.state === 'ready', 'search ready');
    const found = await instance.api(`/api/search?q=${encodeURIComponent('合成')}`);
    expect(found.total > 0, '搜尋找得到匯入的文件', { id: 'ob.export.search', expected: '> 0', actual: found.total });
  });
}
