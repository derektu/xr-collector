// Broken, users or Agents cannot connect to the local Agent listener, export the active Skill and
// connection details, or rotate keys and configure restart-bound ports; bug reports name the wrong
// build because Settings disagrees with /api/device/build-info; a development executable could
// register itself as an OS login item or show a login-startup state the platform never accepted;
// or Settings could mistakenly expose a notifications section. Pure single-component error alerts
// (build-info 503 retry, key-reset 500 modal retry) live in component tests under
// tests/transport/web/settings/.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import yauzl from 'yauzl';
import { writeJson } from './lib/files.mjs';
import { recordRequests } from './lib/requests.mjs';

export const name = 'agent-connection';
export const title = '裝置設定：AI 助理連線與設定、建置資訊、登入自啟與設定頁不顯示通知區';
export const covers = [
  'agent-connection-summary',
  'agent-connection-help',
  'agent-connection-export',
  'agent-connection-settings',
  'build-info-settings',
  'build-info-api',
  'login-startup-setting',
  'login-startup-unavailable',
  'notification-settings',
];
export const vault = 'none';

export async function run({ instance, page, record, waitFor }) {
  await record.scenario('A44-W0', '尚未建立知識庫也能使用同一個 AI 助理連線面板', async ({ expect, shot }) => {
    const launcher = page.getByRole('button', { name: 'AI 助理連線', exact: true });
    await launcher.click();
    const panel = page.getByTestId('onboarding-agent-panel');
    await panel.getByTestId('settings-agent-connection').waitFor();
    await panel.getByTestId('agent-active-url').waitFor();
    expect(await panel.getByRole('button', { name: '下載 Skill' }).isEnabled(), 'Not Ready 時可下載 Skill', { id: 'a44.onboarding-download' });
    expect(await panel.getByRole('button', { name: '複製連線資料' }).isEnabled(), 'Not Ready 時可複製連線資料', { id: 'a44.onboarding-copy' });
    expect(await panel.getByRole('button', { name: '連線設定…' }).isEnabled(), 'Not Ready 時可開啟連線設定', { id: 'a44.onboarding-settings' });
    await shot('onboarding-agent-panel');
    await instance.api('/api/vault/setup', { method: 'POST', body: JSON.stringify({ action: 'create', location: instance.runDir, name: 'vault' }) });
    await page.getByTestId('nav-settings').waitFor({ timeout: 10_000 });
  });

  await record.scenario('A44-W1', '設定頁的精簡 AI 助理連線：active 連線與四步說明', async ({ expect, shot }) => {
    await page.getByTestId('nav-settings').click();
    const section = page.getByTestId('settings-agent-connection');
    await section.waitFor();
    const active = (await instance.api('/api/device/agent/connection')).connection.url;
    const shown = (await section.getByTestId('agent-active-url').innerText()).trim();
    expect(shown === active && active.startsWith('http://127.0.0.1:'), '摘要顯示 API 的 active loopback URL', { id: 'a44.active-url', expected: active, actual: shown });
    const help = section.getByRole('button', { name: 'AI 助理連線步驟' });
    await help.click();
    const tooltip = page.getByRole('tooltip');
    await tooltip.waitFor({ timeout: 5_000 }).catch(() => undefined);
    const steps = await tooltip.locator('li').count();
    expect(steps === 4, '點擊說明顯示四步', { id: 'a44.help', expected: 4, actual: steps });
    await shot('settings-agent-help');
    await page.keyboard.press('Escape');
    const closed = await page.getByRole('tooltip').count();
    expect(closed === 0, 'Escape 收起說明', { id: 'a44.help-escape', expected: 0, actual: closed });
    await shot('settings-agent-compact');
  });

  await record.scenario('BINFO-W1', '設定頁的版本與種類就是裝置 API 回報的受測 build', async ({ expect, themed }) => {
    const card = page.getByTestId('build-info');
    const info = (await instance.api('/api/device/build-info')).buildInfo;
    const pkg = JSON.parse(await readFile(path.join(instance.checkout, 'package.json'), 'utf8'));
    const identity = { version: info.version, commit: info.commit, kind: info.kind };
    const wanted = { version: pkg.version, commit: instance.commit, kind: 'development' };
    expect(JSON.stringify(identity) === JSON.stringify(wanted), '裝置 API 回報受測 checkout 的版本與 commit',
      { id: 'settings.source-identity', expected: wanted, actual: identity });
    await waitFor(async () => await card.getByTestId('build-info-kind').count() === 1, 'build info card loaded').catch(() => undefined);
    const shown = {
      version: (await card.getByTestId('build-info-version').innerText().catch(() => null))?.trim() ?? null,
      kind: await card.getByTestId('build-info-kind').getAttribute('data-kind').catch(() => null),
    };
    expect(shown.version === info.version && shown.kind === info.kind, '設定頁卡片的版本與種類與裝置 API 相同',
      { id: 'settings.card', expected: { version: info.version, kind: info.kind }, actual: shown });
    await card.scrollIntoViewIfNeeded();
    await themed('build-info');
  });

  const fixturePath = path.join(instance.runDir, 'login-startup-fixture.json');
  const loginSection = () => page.getByTestId('settings-login-startup');
  const switchInput = () => page.getByTestId('login-startup-switch').locator('input');
  const shownLoginStartup = async () => ({
    state: await loginSection().getAttribute('data-state'),
    supported: await loginSection().getAttribute('data-supported'),
    checked: await switchInput().isChecked(),
    disabled: await switchInput().isDisabled(),
  });
  const settledLoginStartup = (state, label) => waitFor(
    async () => { const now = await shownLoginStartup(); return now.state === state && !now.disabled ? now : null; },
    label,
  ).catch(() => shownLoginStartup());

  await record.scenario('LS-W1', 'Web／開發版的登入自啟開關停用，設定頁沒有通知區塊', async ({ expect, shot }) => {
    await loginSection().waitFor();
    await waitFor(async () => await loginSection().getAttribute('data-state') === 'unavailable', 'unavailable state read').catch(() => undefined);
    const actual = await shownLoginStartup();
    expect(actual.state === 'unavailable' && actual.supported === 'false' && actual.disabled, '開發版讀到不支援，開關停用',
      { id: 'w1.ui-disabled', expected: { state: 'unavailable', supported: 'false', disabled: true }, actual });
    const notifications = await page.getByTestId('settings-notifications').count();
    expect(notifications === 0, '設定頁沒有通知區塊', { id: 'w1.no-notifications', expected: 0, actual: notifications });
    await shot('login-startup-unavailable');
  });

  await record.scenario('LS-W1-F1', '受控平台 fixture：實際切換成功並採用 OS read-back', async ({ expect, note, shot }) => {
    await writeJson(fixturePath, { mode: 'normal', enabled: false });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const ready = await settledLoginStartup('disabled', 'fixture read back off');
    expect(ready.state === 'disabled' && !ready.checked && !ready.disabled, 'fixture 可操作且 read-back 為關閉',
      { id: 'w1.fixture-ready', expected: { state: 'disabled', checked: false, disabled: false }, actual: ready });
    await page.getByTestId('login-startup-switch').click();
    const on = await settledLoginStartup('enabled', 'switch on after read-back');
    const stored = JSON.parse(await readFile(fixturePath, 'utf8'));
    expect(on.state === 'enabled' && on.checked && stored.enabled === true, '點開後開關與平台 read-back 都是開啟',
      { id: 'w1.enable-success', expected: { state: 'enabled', checked: true, fixture: true }, actual: { ...on, fixture: stored.enabled } });
    note('fixture', '此段只驗 UI 與平台 adapter 的串接，不證明真實 OS 已註冊。');
    await shot('login-startup-enabled-fixture');
  });

  await record.scenario('A44-W2', '下載與複製只輸出 active 連線', async ({ expect }) => {
    const section = page.getByTestId('settings-agent-connection');
    const download = page.waitForEvent('download');
    await section.getByRole('button', { name: '下載 Skill' }).click();
    const saved = await download;
    expect(saved.suggestedFilename() === 'xr-collector-agent.zip', '下載檔名是 xr-collector-agent.zip', { id: 'a44.download-name', actual: saved.suggestedFilename() });
    const downloaded = await saved.path();
    const files = await zipContents(await readFile(downloaded));
    const bundled = JSON.parse(files.get('xr-collector-agent/connection.json').toString());
    const skill = files.get('xr-collector-agent/SKILL.md').toString();
    const health = await fetch(`${bundled.url}/api/health`, { headers: { authorization: `Bearer ${bundled.token}` } });
    expect([...files.keys()].sort().join(',') === 'xr-collector-agent/SKILL.md,xr-collector-agent/connection.json'
      && health.status === 200 && !('runtimeId' in bundled) && !JSON.stringify(bundled).includes(instance.runDir)
      && skill.includes('`GET /api/health`'), 'ZIP 含通用 Skill 與可用的 active 連線，不含 runtime 或 Vault 定位', {
      id: 'a44.download-content', actual: { entries: [...files.keys()].sort(), health: health.status, runtimeId: 'runtimeId' in bundled, vaultPath: JSON.stringify(bundled).includes(instance.runDir) },
    });
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value) => { window.__xrCopiedAgentConnection = value; },
    } }));
    await section.getByRole('button', { name: '複製連線資料' }).click();
    await page.waitForFunction(() => window.__xrCopiedAgentConnection !== undefined, null, { timeout: 5_000 }).catch(() => undefined);
    const copied = JSON.parse(await page.evaluate(() => window.__xrCopiedAgentConnection));
    const exported = (await instance.api('/api/device/agent/connection')).connection;
    expect(copied.url === exported.url && copied.token === exported.token, '剪貼簿與 explicit connection API 相同', { id: 'a44.copy-active', actual: { sameUrl: copied.url === exported.url, sameToken: copied.token === exported.token } });
  });

  await record.scenario('A44-W3', '連線設定延後套用，金鑰重設立即換權限', async ({ expect, shot }) => {
    const section = page.getByTestId('settings-agent-connection');
    const old = (await instance.api('/api/device/agent/connection')).connection;
    await section.getByRole('button', { name: '連線設定…' }).click();
    const dialog = page.locator('dialog.agent-dialog');
    await dialog.getByRole('heading', { name: 'AI 助理連線設定' }).waitFor();
    const fixed = dialog.locator('input[type=radio]').nth(1);
    await fixed.check();
    await dialog.locator('input[type=number]').fill('0');
    await dialog.getByRole('button', { name: '保存設定' }).click();
    const saveAlert = dialog.getByRole('alert');
    await saveAlert.waitFor();
    const saveVisible = await saveAlert.isVisible();
    await shot('agent-dialog-save-error');
    expect(saveVisible, '保存失敗顯示在 modal 內', { id: 'a44.save-error-visible', actual: {
      text: await saveAlert.innerText(), dialogOpen: await dialog.evaluate((element) => element.open),
      dialogVisible: await dialog.isVisible(), alertVisible: saveVisible,
    } });
    await dialog.locator('input[type=number]').fill(String(Number(new URL(old.url).port) + 5));
    await dialog.getByRole('button', { name: '取消' }).click();
    await section.getByRole('button', { name: '連線設定…' }).click();
    expect(await dialog.locator('input[type=radio]').first().isChecked(), '取消後重開會還原已保存的自動模式', { id: 'a44.cancel-restores-draft' });
    // The saved setting is the dialog's state when 保存 is pressed; the stored mode is read once the save answered.
    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/device/agent/port');
    await dialog.getByRole('button', { name: '保存設定' }).click();
    const save = await saving;
    const sent = JSON.parse(save.request().postData() ?? 'null');
    const stored = (await instance.api('/api/device/agent')).agent.configured.mode;
    expect(save.ok() && sent?.mode === 'auto' && stored === 'auto', '取消的 fixed 草稿不會被後續保存',
      { id: 'a44.cancel-not-saved', expected: { status: 200, sent: 'auto', stored: 'auto' }, actual: { status: save.status(), sent, stored } });
    await section.getByRole('button', { name: '連線設定…' }).click();
    await fixed.check();
    await dialog.locator('input[type=number]').fill(String(new URL(old.url).port));
    await dialog.getByRole('button', { name: '保存設定' }).click();
    await section.getByTestId('agent-restart-required').waitFor();
    const pending = { shown: (await section.getByTestId('agent-active-url').innerText()).trim(), active: (await instance.api('/api/device/agent/connection')).connection.url };
    expect(pending.shown === old.url && pending.active === old.url, 'pending 設定不熱換 active listener，並提醒重啟', { id: 'a44.pending-active', expected: old.url, actual: pending });
    await section.getByRole('button', { name: '連線設定…' }).click();
    await dialog.getByRole('button', { name: '重設連線金鑰' }).click();
    const confirmation = dialog.getByRole('alertdialog', { name: '確定要重設連線金鑰？' });
    const resets = recordRequests(page, 'POST', '/api/device/agent/key/reset');
    await confirmation.getByRole('button', { name: '取消' }).click();
    const resetRequests = await resets.sent();
    resets.stop();
    const afterCancel = (await instance.api('/api/device/agent/connection')).connection;
    expect(resetRequests.length === 0 && afterCancel.token === old.token, '取消確認不送出重設，金鑰不變',
      { id: 'a44.reset-cancel', expected: { sent: [], unchanged: true }, actual: { sent: resetRequests, unchanged: afterCancel.token === old.token } });
    await dialog.getByRole('button', { name: '重設連線金鑰' }).click();
    await confirmation.getByRole('button', { name: '確認重設' }).click();
    const current = await waitFor(async () => {
      const connection = (await instance.api('/api/device/agent/connection')).connection;
      return connection.token !== old.token ? connection : null;
    }, 'connection key reset').catch(async () => (await instance.api('/api/device/agent/connection')).connection);
    const oldHealth = await fetch(`${old.url}/api/health`, { headers: { authorization: `Bearer ${old.token}` } });
    const newHealth = await fetch(`${current.url}/api/health`, { headers: { authorization: `Bearer ${current.token}` } });
    expect(old.token !== current.token && oldHealth.status === 401 && newHealth.status === 200, '重設後舊金鑰 401、新金鑰 200', { id: 'a44.reset-auth', actual: { changed: old.token !== current.token, old: oldHealth.status, current: newHealth.status } });
    await dialog.locator('input[type=radio]').first().check();
    await dialog.getByRole('button', { name: '保存設定' }).click();
  });
}

async function zipContents(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true });
  const result = new Map();
  for await (const entry of zip.eachEntry()) {
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    result.set(entry.fileName, Buffer.concat(chunks));
  }
  zip.close();
  return result;
}
