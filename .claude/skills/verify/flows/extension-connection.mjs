// Broken, the browser extension cannot be installed from the settings page or set up from its popup, keeps
// working with a reset key, misses that the App is closed, or reaches the UI listener without a key.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

export const name = 'extension-connection';
export const title = '瀏覽器擴充功能：安裝、連線設定與重設金鑰';
export const covers = ['extension-install', 'extension-popup-setup', 'extension-key-reset', 'extension-ui-entry'];

const EXTENSION_ID = 'idbkhhmpekinoomhidobcjhcfcaihmaf';

export async function run({ instance, page, record }) {
  execFileSync(path.join(instance.checkout, 'node_modules', '.bin', 'vite'), ['build', '--config', 'vite.extension.config.ts',
    '--outDir', path.join(instance.runDir, 'extension'), '--emptyOutDir', '--logLevel', 'warn'], { cwd: instance.checkout, stdio: ['ignore', 'inherit', 'inherit'] });
  const card = page.getByTestId('settings-extension');
  let installed = '';

  await record.scenario('EXT-W1', '設定頁安裝 Extension 到預設資料夾並顯示兩種瀏覽器的步驟', async ({ expect, shot }) => {
    await page.getByTestId('nav-settings').click();
    await card.waitFor();
    await card.getByTestId('extension-install').click();
    const offered = await page.getByTestId('extension-folder-path').inputValue();
    installed = path.join(instance.runDir, 'documents', 'XR Collector Extension');
    expect(offered === installed, '預設資料夾是「文件」下的 XR Collector Extension', { id: 'ext.default-folder', expected: installed, actual: offered });
    await page.getByTestId('extension-folder-confirm').click();
    const steps = page.getByTestId('extension-steps');
    await steps.waitFor();
    const manifest = JSON.parse(readFileSync(path.join(installed, 'manifest.json'), 'utf8'));
    const shown = (await card.getByTestId('extension-folder').innerText()).trim();
    expect(manifest.permissions.join(',') === 'activeTab,scripting,storage' && manifest.host_permissions.join(',') === 'http://127.0.0.1/*'
      && existsSync(path.join(installed, 'popup.html')), '資料夾裡是解開的 Extension，權限只有三項與 127.0.0.1', {
      id: 'ext.installed-package', actual: { permissions: manifest.permissions, hosts: manifest.host_permissions } });
    expect(shown === installed, '卡片顯示安裝資料夾', { id: 'ext.folder-shown', expected: installed, actual: shown });
    const browsers = await steps.locator('.extension-browsers h3').allInnerTexts();
    expect(browsers.join(',') === 'Chrome,Edge', '步驟對話框並列 Chrome 與 Edge', { id: 'ext.steps-browsers', actual: browsers });
    await shot('install-steps');
  });

  const browser = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, colorScheme: 'dark',
    args: [`--disable-extensions-except=${installed}`, `--load-extension=${installed}`] });
  try {
    const popup = await browser.newPage();
    const popupUrl = `chrome-extension://${EXTENSION_ID}/popup.html`;
    const popupState = async () => {
      await popup.locator('#popup:not([data-state="checking"])').waitFor();
      return popup.locator('#popup').getAttribute('data-state');
    };
    const copied = async (shot) => {
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (value) => { window.__xrCopiedExtensionConnection = value; },
      } }));
      await page.evaluate(() => { window.__xrCopiedExtensionConnection = undefined; });
      await card.getByTestId('extension-copy').click();
      await page.waitForFunction(() => window.__xrCopiedExtensionConnection !== undefined);
      await card.getByTestId('extension-copy-copied').waitFor();
      if (shot) await shot('copied');
      return page.evaluate(() => window.__xrCopiedExtensionConnection);
    };
    const paste = async (text) => {
      await popup.locator('#connection').fill(text);
      await popup.locator('[data-action="connect"]').click();
    };

    await record.scenario('EXT-W2', '尚未設定時 popup 是連線設定畫面，貼上連線資料後顯示已連線', async ({ expect, shot }) => {
      await page.getByTestId('extension-steps').getByRole('button', { name: '關閉' }).click();
      await popup.goto(popupUrl);
      const first = await popupState();
      expect(first === 'unset', '尚未設定連線時是連線設定畫面', { id: 'ext.popup-unset', expected: 'unset', actual: first });
      await shot('popup-unset', popup);
      const agent = (await instance.api('/api/device/agent/connection')).connection;
      await paste(JSON.stringify(agent));
      const refused = await popupState();
      expect(refused === 'unset' && await popup.getByRole('alert').count() === 1, '貼上 AI 助理的連線資料不接受', { id: 'ext.popup-agent-key', actual: refused });
      await paste(await copied(shot));
      const connected = await popupState();
      expect(connected === 'connected', '貼上設定頁複製的連線資料後已連線', { id: 'ext.popup-connected', expected: 'connected', actual: connected });
      await shot('popup-connected', popup);
      await popup.locator('[data-action="settings"]').click();
      const editing = await popupState();
      await shot('popup-settings', popup);
      await popup.locator('[data-action="cancel"]').click();
      const kept = await popupState();
      expect(editing === 'settings' && kept === 'connected', '已連線時可開連線設定，取消後仍是已連線', { id: 'ext.popup-settings-cancel', expected: 'settings,connected', actual: `${editing},${kept}` });
      await popup.reload();
      const reopened = await popupState();
      expect(reopened === 'connected', '重新開啟 popup 仍是已連線', { id: 'ext.popup-kept', expected: 'connected', actual: reopened });
    });

    await record.scenario('EXT-W3', 'UI 入口拒絕 Extension 不帶金鑰的請求', async ({ expect }) => {
      const answers = await popup.evaluate(async (ui) => Promise.all([
        fetch(`${ui}/api/health`).then((response) => response.status),
        fetch(`${ui}/api/schedule`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"enabled":false}' }).then((response) => response.status),
      ]), instance.url);
      expect(answers.every((status) => status === 403), 'Extension 送到 UI listener 的 GET 與 PUT 都回 403', { id: 'ext.ui-entry-refused', expected: [403, 403], actual: answers });
    });

    await record.scenario('EXT-W4', '重設金鑰後 popup 顯示連線資料已失效，貼上新的連線資料後恢復', async ({ expect, shot }) => {
      await card.getByTestId('extension-reset').click();
      await page.getByTestId('extension-reset-confirm').click();
      await page.getByTestId('extension-reset-dialog').waitFor({ state: 'detached' });
      await popup.reload();
      const invalid = await popupState();
      expect(invalid === 'invalid', '舊金鑰被拒，popup 顯示連線資料已失效', { id: 'ext.popup-invalid', expected: 'invalid', actual: invalid });
      await shot('popup-invalid', popup);
      await paste(await copied());
      const restored = await popupState();
      expect(restored === 'connected', '貼上新的連線資料後已連線', { id: 'ext.popup-restored', expected: 'connected', actual: restored });
    });

    await record.scenario('EXT-W5', 'App 關閉時 popup 顯示 App 未執行', async ({ expect, shot }) => {
      await instance.stop({ keep: true });
      await popup.reload();
      const closed = await popupState();
      expect(closed === 'not_running', 'App 關閉時顯示找不到 XR Collector', { id: 'ext.popup-not-running', expected: 'not_running', actual: closed });
      await shot('popup-not-running', popup);
    });
  } finally {
    await browser.close();
  }
}
