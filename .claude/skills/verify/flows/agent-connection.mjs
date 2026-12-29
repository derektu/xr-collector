// Broken, users or Agents cannot connect to the local Agent listener from Onboarding or Settings,
// download a working Skill zip, copy active connection details, configure restart-bound ports or
// rotate keys with immediate revocation, or reach the Settings update panel from the sidebar and
// native navigation signal.
import { readFile } from 'node:fs/promises';
import yauzl from 'yauzl';
import { defaultCatalog } from '../scripts/lib/synthetic.mjs';

export const name = 'agent-connection';
export const title = 'AI 助理連線與設定、金鑰重設及設定頁更新區導覽';
export const covers = [
  'agent-connection-summary',
  'agent-connection-help',
  'agent-connection-export',
  'agent-connection-settings',
  'update-navigation',
];
export const vault = 'none';
export const catalog = () => ({ ...defaultCatalog(), updates: { enabled: true, version: '0.1.1', currentVersion: '0.1.0', payloadMode: 'valid' } });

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

  await record.scenario('A44-W1', '設定頁的 AI 助理連線：active 連線與四步說明', async ({ expect, shot }) => {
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
  });

  await record.scenario('A44-W2', '下載 Skill zip 並實打 Agent API，複製輸出 active 連線', async ({ expect }) => {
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
      id: 'a44.download-content',
      actual: { entries: [...files.keys()].sort(), health: health.status, runtimeId: 'runtimeId' in bundled, vaultPath: JSON.stringify(bundled).includes(instance.runDir) },
    });
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value) => { window.__xrCopiedAgentConnection = value; },
    } }));
    await section.getByRole('button', { name: '複製連線資料' }).click();
    await page.waitForFunction(() => window.__xrCopiedAgentConnection !== undefined, null, { timeout: 5_000 }).catch(() => undefined);
    const copied = JSON.parse(await page.evaluate(() => window.__xrCopiedAgentConnection));
    const exported = (await instance.api('/api/device/agent/connection')).connection;
    expect(copied.url === exported.url && copied.token === exported.token, '剪貼簿與 explicit connection API 相同', {
      id: 'a44.copy-active', actual: { sameUrl: copied.url === exported.url, sameToken: copied.token === exported.token },
    });
  });

  await record.scenario('A44-W3', '改固定埠標示待重啟，重設金鑰後舊金鑰 401 新金鑰 200', async ({ expect, shot }) => {
    const section = page.getByTestId('settings-agent-connection');
    const old = (await instance.api('/api/device/agent/connection')).connection;
    await section.getByRole('button', { name: '連線設定…' }).click();
    const dialog = page.locator('dialog.agent-dialog');
    await dialog.getByRole('heading', { name: 'AI 助理連線設定' }).waitFor();
    const fixed = dialog.locator('input[type=radio]').nth(1);
    await fixed.check();
    await dialog.locator('input[type=number]').fill(String(new URL(old.url).port));
    await dialog.getByRole('button', { name: '保存設定' }).click();
    await section.getByTestId('agent-restart-required').waitFor();
    const pending = { shown: (await section.getByTestId('agent-active-url').innerText()).trim(), active: (await instance.api('/api/device/agent/connection')).connection.url };
    expect(pending.shown === old.url && pending.active === old.url, 'pending 設定不熱換 active listener，並提醒重啟', {
      id: 'a44.pending-active', expected: old.url, actual: pending,
    });
    await shot('agent-pending-restart');

    await section.getByRole('button', { name: '連線設定…' }).click();
    await dialog.getByRole('button', { name: '重設連線金鑰' }).click();
    const confirmation = dialog.getByRole('alertdialog', { name: '確定要重設連線金鑰？' });
    await confirmation.getByRole('button', { name: '確認重設' }).click();
    const current = await waitFor(async () => {
      const connection = (await instance.api('/api/device/agent/connection')).connection;
      return connection.token !== old.token ? connection : null;
    }, 'connection key reset').catch(async () => (await instance.api('/api/device/agent/connection')).connection);
    const oldHealth = await fetch(`${old.url}/api/health`, { headers: { authorization: `Bearer ${old.token}` } });
    const newHealth = await fetch(`${current.url}/api/health`, { headers: { authorization: `Bearer ${current.token}` } });
    expect(old.token !== current.token && oldHealth.status === 401 && newHealth.status === 200, '重設後舊金鑰 401、新金鑰 200', {
      id: 'a44.reset-auth', actual: { changed: old.token !== current.token, old: oldHealth.status, current: newHealth.status },
    });
    await dialog.locator('input[type=radio]').first().check();
    await dialog.getByRole('button', { name: '保存設定' }).click();
  });

  await record.scenario('U36-W4', '側欄與原生更新入口導向設定頁的 App 更新區', async ({ expect, shot }) => {
    await instance.api('/api/device/updates/check', { method: 'POST' });
    await waitFor(async () => (await instance.api('/api/device/updates')).update.phase === 'available', 'update available for sidebar entry');
    await page.addInitScript(() => {
      let navigate;
      let readyCalled = false;
      window.xrCollectorDesktop = {
        chooseVaultLocation: async () => null, chooseVault: async () => null, chooseExportFile: async () => null, chooseImportFile: async () => null,
        revealVault: async () => undefined, revealTransferFile: async () => undefined, platform: 'darwin',
        onNavigate: (listener) => { navigate = listener; },
        navigationReady: () => { readyCalled = true; },
      };
      window.__verifyDesktopReady = () => readyCalled && typeof navigate === 'function';
      window.__verifyOpenUpdate = () => navigate('update');
    });
    await page.goto(`${instance.url}/documents`);
    await page.getByTestId('sidebar-update').click();
    await page.getByTestId('software-update').waitFor();
    await waitFor(() => panelIsInViewport(page), 'sidebar update panel in viewport').catch(() => undefined);
    const sidebar = { path: new URL(page.url()).pathname, inView: await panelIsInViewport(page) };
    expect(sidebar.path === '/settings' && sidebar.inView, '側欄的更新入口打開設定並把 App 更新區帶進可視範圍',
      { id: 'u36.sidebar-update-navigation', expected: { path: '/settings', inView: true }, actual: sidebar });

    await page.getByTestId('nav-documents').click();
    await page.getByTestId('page-documents').waitFor();
    await waitFor(() => page.evaluate(() => window.__verifyDesktopReady()), 'desktop navigation handshake');
    await page.evaluate(() => window.__verifyOpenUpdate());
    await page.getByTestId('software-update').waitFor();
    await waitFor(() => panelIsInViewport(page), 'native update panel in viewport').catch(() => undefined);
    const native = { path: new URL(page.url()).pathname, inView: await panelIsInViewport(page) };
    expect(native.path === '/settings' && native.inView, '選單列／系統匣的 update 導覽訊號打開設定的 App 更新區',
      { id: 'u36.native-update-navigation', expected: { path: '/settings', inView: true }, actual: native });
    await shot('update-panel-navigation');
  });
}

async function panelIsInViewport(page) {
  return await page.getByTestId('software-update').evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
  }).catch(() => false);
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
