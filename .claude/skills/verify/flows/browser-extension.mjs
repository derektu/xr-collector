// Broken, the browser extension exposes overbroad permissions, accepts an Agent key, reaches the
// UI listener without a key, keeps working after key reset, fails to gate on Vault readiness,
// forgets draft preference, fails to capture or deduplicate a real tab, cannot open the saved
// document in Reader, or tries to submit unsupported pages and built-in PDF viewers.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

export const name = 'browser-extension';
export const title = '瀏覽器擴充功能：權限、連線設定、安全邊界、金鑰重設與送出頁面';
export const vault = 'none';
export const covers = [
  'extension-install',
  'extension-popup-setup',
  'extension-key-reset',
  'extension-ui-entry',
  'extension-vault-check',
  'extension-send-page',
  'extension-open-document',
  'extension-unsupported-page',
];

const EXTENSION_ID = 'idbkhhmpekinoomhidobcjhcfcaihmaf';
const MINIMAL_PDF = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n';

export async function run({ instance, page, record, waitFor }) {
  const feedsBase = `http://127.0.0.1:${instance.ports.feeds}`;
  await instance.updateCatalog((current) => {
    current.feeds['/ext/article-1'] = { kind: 'article', title: '【合成】半導體先進封裝分析', siteName: '合成財經' };
    current.feeds['/ext/article-2'] = { kind: 'article', title: '【合成】晶圓代工產能追蹤', siteName: '合成科技' };
    current.feeds['/ext/sample.pdf'] = { status: 200, contentType: 'application/pdf', body: MINIMAL_PDF };
  });

  const installed = path.join(instance.runDir, 'profile', 'extension');
  const card = page.getByTestId('settings-extension');
  const browser = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    colorScheme: 'light',
    viewport: { width: 360, height: 420 },
    args: [`--disable-extensions-except=${installed}`, `--load-extension=${installed}`],
  });

  try {
    const targetTab = await browser.newPage();
    const popup = await browser.newPage();
    const popupUrl = `chrome-extension://${EXTENSION_ID}/popup.html`;
    const waitSettledState = async () => {
      await popup.locator('#popup:not([data-state="checking"]):not([data-state="submitting"])').waitFor();
      return popup.locator('#popup').getAttribute('data-state');
    };
    const openPopupForTab = async (url) => {
      await targetTab.goto(url);
      await targetTab.bringToFront();
      await popup.reload();
      return waitSettledState();
    };
    const copiedConnection = async () => {
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (value) => { window.__xrCopiedExtensionConnection = value; },
      } }));
      await page.evaluate(() => { window.__xrCopiedExtensionConnection = undefined; });
      await card.getByTestId('extension-copy').click();
      await page.waitForFunction(() => window.__xrCopiedExtensionConnection !== undefined);
      await card.getByTestId('extension-copy-copied').waitFor();
      return page.evaluate(() => window.__xrCopiedExtensionConnection);
    };
    const paste = async (text) => {
      await popup.locator('#connection').fill(text);
      await popup.locator('[data-action="connect"]').click();
    };

    await record.scenario('EXT-W2', '尚未設定時拒收 Agent 金鑰，貼上 Extension 金鑰後建立連線', async ({ expect, shot }) => {
      await targetTab.goto(`${feedsBase}/ext/article-1`);
      await popup.goto(popupUrl);
      const first = await waitSettledState();
      expect(first === 'unset', '尚未設定連線時是連線設定畫面', { id: 'ext.popup-unset', expected: 'unset', actual: first });
      await shot('popup-unset', popup);

      const agent = (await instance.api('/api/device/agent/connection')).connection;
      await paste(JSON.stringify(agent));
      const refused = await waitSettledState();
      expect(refused === 'unset' && await popup.getByRole('alert').count() === 1, '貼上 AI 助理的連線資料不接受', {
        id: 'ext.popup-agent-key', actual: refused,
      });
    });

    await record.scenario('EXT-S1', '無知識庫時顯示知識庫無法使用，建庫後重試進入可加入狀態', async ({ expect, shot }) => {
      const extConnection = (await instance.api('/api/device/extension/connection')).connection;
      await paste(JSON.stringify(extConnection));
      const unavailable = await waitSettledState();
      expect(unavailable === 'vault_unavailable' && await popup.getByRole('alert').count() === 1, '尚未設定知識庫時顯示知識庫無法使用與原因', {
        id: 'ext.vault-unavailable', expected: 'vault_unavailable', actual: unavailable,
      });
      await shot('vault-unavailable', popup);

      const createdVault = await instance.api('/api/vault/setup', {
        method: 'POST',
        body: JSON.stringify({ action: 'create', location: path.join(instance.runDir, 'documents'), name: 'ExtensionVault' }),
      });
      expect(createdVault.vault.state === 'ready', '建立知識庫後服務就緒', { id: 'ext.vault-created', actual: createdVault.vault.state });
      await waitFor(async () => (await instance.api('/api/search/status')).status.state === 'ready', 'search ready after setup');

      await targetTab.bringToFront();
      await popup.locator('[data-action="retry"]').dispatchEvent('click');
      const ready = await waitSettledState();
      const shownTitle = (await popup.locator('.popup-page-title').innerText()).trim();
      const shownUrl = (await popup.locator('.popup-page-url').innerText()).trim();
      expect(ready === 'ready' && shownTitle.includes('半導體先進封裝分析') && shownUrl === `${feedsBase}/ext/article-1`,
        '重試後進入可加入狀態並顯示目前頁面的標題與網址', {
          id: 'ext.ready-page-info', actual: { state: ready, shownTitle, shownUrl },
        });
      await shot('ready', popup);
    });

    await record.scenario('EXT-W1', '設定頁顯示安裝路徑與雙瀏覽器步驟，manifest 權限維持最小集合', async ({ expect, shot }) => {
      await page.getByTestId('nav-settings').waitFor({ timeout: 10_000 });
      await page.getByTestId('nav-settings').click();
      await card.waitFor();
      await card.getByTestId('extension-install').click();
      const steps = page.getByTestId('extension-steps');
      await steps.waitFor();
      const manifest = JSON.parse(readFileSync(path.join(installed, 'manifest.json'), 'utf8'));
      const shown = (await steps.getByTestId('extension-folder').innerText()).trim();
      expect(manifest.permissions.join(',') === 'activeTab,scripting,storage' && manifest.host_permissions.join(',') === 'http://127.0.0.1/*'
        && existsSync(path.join(installed, 'popup.html')), '資料夾裡是解開的 Extension，權限只有三項與 127.0.0.1', {
        id: 'ext.installed-package', actual: { permissions: manifest.permissions, hosts: manifest.host_permissions },
      });
      expect(shown === installed, '步驟顯示 App 放 Extension 的資料夾', { id: 'ext.folder-shown', expected: installed, actual: shown });
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (value) => { window.__xrCopiedExtensionFolder = value; },
      } }));
      await steps.getByTestId('extension-copy-path').click();
      await steps.getByTestId('extension-copy-path-copied').waitFor();
      const copiedPath = await page.evaluate(() => window.__xrCopiedExtensionFolder);
      expect(copiedPath === installed, '「複製路徑」複製這個資料夾的路徑', { id: 'ext.folder-copied', expected: installed, actual: copiedPath });
      const browsers = await steps.locator('.extension-browsers h3').allInnerTexts();
      expect(browsers.join(',') === 'Chrome,Edge', '步驟對話框並列 Chrome 與 Edge', { id: 'ext.steps-browsers', actual: browsers });
      await shot('install-steps');
      await steps.getByRole('button', { name: '關閉' }).click();
    });

    await record.scenario('EXT-W3', 'UI 入口拒絕 Extension 不帶金鑰的請求', async ({ expect }) => {
      const answers = await popup.evaluate(async (ui) => Promise.all([
        fetch(`${ui}/api/health`).then((response) => response.status),
        fetch(`${ui}/api/schedule`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"enabled":false}' }).then((response) => response.status),
      ]), instance.url);
      expect(answers.every((status) => status === 403), 'Extension 送到 UI listener 的 GET 與 PUT 都回 403', {
        id: 'ext.ui-entry-refused', expected: [403, 403], actual: answers,
      });
    });

    await record.scenario('EXT-W4', '重設金鑰後 popup 顯示連線資料已失效，貼上新的連線資料後恢復', async ({ expect, shot }) => {
      await card.getByTestId('extension-reset').click();
      await page.getByTestId('extension-reset-confirm').click();
      await page.getByTestId('extension-reset-dialog').waitFor({ state: 'detached' });
      await popup.reload();
      const invalid = await waitSettledState();
      expect(invalid === 'invalid', '舊金鑰被拒，popup 顯示連線資料已失效', { id: 'ext.popup-invalid', expected: 'invalid', actual: invalid });
      await shot('popup-invalid', popup);

      await targetTab.bringToFront();
      await paste(await copiedConnection());
      const restored = await waitSettledState();
      expect(restored === 'ready', '貼上新的連線資料後恢復可加入狀態', { id: 'ext.popup-restored', expected: 'ready', actual: restored });
    });

    let firstDocId = '';
    await record.scenario('EXT-S2', '草稿偏好持久化、真實分頁擷取保存並可點「在 App 開啟」', async ({ expect, shot }) => {
      await popup.locator('[data-status="draft"]').click();
      expect(await popup.locator('[data-status="draft"]').getAttribute('aria-checked') === 'true', '切換為草稿', { id: 'ext.draft-selected' });

      await targetTab.bringToFront();
      await popup.reload();
      await waitSettledState();
      const persistedDraft = await popup.locator('[data-status="draft"]').getAttribute('aria-checked');
      expect(persistedDraft === 'true', '重新開啟 popup 記住草稿選擇', { id: 'ext.draft-persisted', expected: 'true', actual: persistedDraft });

      await popup.locator('[data-action="add"]').click();
      const saved = await waitSettledState();
      firstDocId = await popup.locator('#popup').getAttribute('data-document-id') ?? '';
      const docStatus = await popup.locator('#popup').getAttribute('data-document-status');
      const draftChipCount = await popup.locator('.draft-chip').count();
      expect(saved === 'saved' && firstDocId.startsWith('web:') && docStatus === 'draft' && draftChipCount === 1,
        '送出草稿文章後顯示已保存、草稿標記與文件 ID', {
          id: 'ext.saved-draft', actual: { state: saved, firstDocId, docStatus, draftChipCount },
        });
      await shot('saved-draft', popup);

      const stored = (await instance.api(`/api/documents/${encodeURIComponent(firstDocId)}`)).document;
      expect(stored.status === 'draft' && stored.title.includes('半導體先進封裝分析'), 'Vault 中的文件狀態為草稿且標題正確', {
        id: 'ext.saved-draft-vault', actual: { status: stored.status, title: stored.title },
      });

      const readerTabPromise = browser.waitForEvent('page');
      await popup.locator('[data-action="open"]').click();
      const readerTab = await readerTabPromise;
      await readerTab.setViewportSize({ width: 1200, height: 800 });
      await readerTab.getByTestId('reader-title-input').waitFor();
      const readerTitle = (await readerTab.getByTestId('reader-title-input').inputValue()).trim();
      expect(readerTab.url().includes(`/documents/${encodeURIComponent(firstDocId)}`) && readerTitle.includes('半導體先進封裝分析'),
        '點「在 App 開啟」開啟該文件的 Reader 分頁', {
          id: 'ext.open-in-reader', actual: { url: readerTab.url(), readerTitle },
        });
      await shot('opened-reader', readerTab);
      await readerTab.close();
    });

    await record.scenario('EXT-S3', '重複送出顯示已存在且保留開啟按鈕，切回正式送出第二篇存成正式', async ({ expect, shot }) => {
      const readyAgain = await openPopupForTab(`${feedsBase}/ext/article-1`);
      expect(readyAgain === 'ready', '重新開啟同一頁回到可加入狀態', { id: 'ext.reopen-ready', actual: readyAgain });
      await popup.locator('[data-status="published"]').click();
      await popup.locator('[data-action="add"]').click();
      const existing = await waitSettledState();
      const existingId = await popup.locator('#popup').getAttribute('data-document-id');
      const openVisible = await popup.locator('[data-action="open"]').isVisible();
      expect(existing === 'existing' && existingId === firstDocId && openVisible, '同一頁再次送出顯示已存在並可開啟', {
        id: 'ext.existing', actual: { state: existing, existingId, openVisible },
      });
      await shot('existing', popup);

      await openPopupForTab(`${feedsBase}/ext/article-2`);
      await popup.locator('[data-action="add"]').click();
      const secondSaved = await waitSettledState();
      const secondId = await popup.locator('#popup').getAttribute('data-document-id') ?? '';
      const secondStatus = await popup.locator('#popup').getAttribute('data-document-status');
      const noDraftChip = await popup.locator('.draft-chip').count() === 0;
      expect(secondSaved === 'saved' && secondStatus === 'published' && noDraftChip, '正式文章已保存且不顯示草稿標記', {
        id: 'ext.saved-published', actual: { state: secondSaved, secondId, secondStatus, noDraftChip },
      });
      await shot('saved-published', popup);
    });

    await record.scenario('EXT-S6', '特殊網址與內建 PDF 檢視器開啟 popup 即顯示無法加入，不送出', async ({ expect, shot }) => {
      const extensionTabState = await openPopupForTab('about:blank');
      expect(extensionTabState === 'unsupported', 'about:blank 開啟 popup 即顯示無法加入', {
        id: 'ext.unsupported-about', expected: 'unsupported', actual: extensionTabState,
      });

      const pdfState = await openPopupForTab(`${feedsBase}/ext/sample.pdf`);
      expect(pdfState === 'unsupported', '內建 PDF 檢視器開啟 popup 即顯示無法加入', {
        id: 'ext.unsupported-pdf', expected: 'unsupported', actual: pdfState,
      });
      await shot('unsupported-pdf', popup);
    });
  } finally {
    await browser.close();
  }
}
