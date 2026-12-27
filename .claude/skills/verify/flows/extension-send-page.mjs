// Broken, the browser extension fails to check Vault readiness, hides the current page title/URL, forgets the
// draft choice, fails to save or deduplicate a page, cannot open the saved document in Reader, fails to surface
// no-content errors or queue YouTube videos, or attempts to submit unsupported pages and built-in PDF viewers.
import path from 'node:path';
import { chromium } from 'playwright';
import { idle } from '../scripts/lib/index.mjs';

export const name = 'extension-send-page';
export const title = '瀏覽器擴充功能：送出目前頁面、草稿偏好、在 App 開啟與不支援頁面';
export const vault = 'none';
export const covers = ['extension-vault-check', 'extension-send-page', 'extension-open-document', 'extension-unsupported-page'];

const EXTENSION_ID = 'idbkhhmpekinoomhidobcjhcfcaihmaf';
const MINIMAL_PDF = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n';

export async function run({ instance, record, waitFor }) {
  const feedsBase = `http://127.0.0.1:${instance.ports.feeds}`;
  const catalog = await instance.catalog();
  const youtubeVideo = catalog.youtube.channels.find((channel) => channel.handle === 'verify-a').videos[0];
  await instance.updateCatalog((current) => {
    current.feeds['/ext/article-1'] = { kind: 'article', title: '【合成】半導體先進封裝分析', siteName: '合成財經' };
    current.feeds['/ext/article-2'] = { kind: 'article', title: '【合成】晶圓代工產能追蹤', siteName: '合成科技' };
    current.feeds['/ext/empty'] = { kind: 'nav', title: '【合成】登入頁面' };
    current.feeds['/ext/sample.pdf'] = { status: 200, contentType: 'application/pdf', body: MINIMAL_PDF };
  });

  const installed = path.join(instance.runDir, 'profile', 'extension');
  const connection = (await instance.api('/api/device/extension/connection')).connection;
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

    await record.scenario('EXT-S1', '知識庫尚未設定時 popup 顯示知識庫無法使用，設定完成後按重試進入可加入狀態', async ({ expect, shot }) => {
      await targetTab.goto(`${feedsBase}/ext/article-1`);
      await popup.goto(popupUrl);
      await waitSettledState();
      await popup.locator('#connection').fill(JSON.stringify(connection));
      await popup.locator('[data-action="connect"]').click();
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

    let firstDocId = '';
    await record.scenario('EXT-S2', '切換草稿並記住選擇，送出後顯示已保存與草稿標記，點「在 App 開啟」跳至 Reader', async ({ expect, shot }) => {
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

    await record.scenario('EXT-S4', '無正文頁面顯示加入失敗與原因，不建立文件', async ({ expect, shot }) => {
      const beforeCount = (await instance.api('/api/documents')).total;
      await openPopupForTab(`${feedsBase}/ext/empty`);
      await popup.locator('[data-action="add"]').click();
      const failed = await waitSettledState();
      const hasAlert = await popup.getByRole('alert').count() === 1;
      const afterCount = (await instance.api('/api/documents')).total;
      expect(failed === 'failed' && hasAlert && afterCount === beforeCount, '無正文頁面回報加入失敗且不新增文件', {
        id: 'ext.no-content-failed', actual: { state: failed, hasAlert, beforeCount, afterCount },
      });
      await shot('failed-no-content', popup);
    });

    await record.scenario('EXT-S5', 'YouTube 影片頁顯示已送出並建立背景收集工作', async ({ expect, shot }) => {
      const videoUrl = `https://www.youtube.com/watch?v=${youtubeVideo.id}`;
      // Playwright has no API to click the browser toolbar icon to grant activeTab on youtube.com, so this
      // scenario presents the synthetic YouTube tab as the active tab to exercise the real popup -> POST /api/pages flow.
      await popup.addInitScript(({ url, videoTitle }) => {
        if (!window.chrome?.tabs || !window.chrome?.scripting) return;
        const originalQuery = chrome.tabs.query.bind(chrome.tabs);
        const originalExec = chrome.scripting.executeScript.bind(chrome.scripting);
        chrome.tabs.query = async (queryInfo) => {
          if (window.sessionStorage.getItem('__verifyYoutubeTab') === '1') {
            return [{ id: 999_001, url, title: `${videoTitle} - YouTube` }];
          }
          return originalQuery(queryInfo);
        };
        chrome.scripting.executeScript = async (injection) => {
          if (injection.target.tabId === 999_001) {
            return [{ result: { supported: true, title: `${videoTitle} - YouTube`, html: '<html><body>yt</body></html>', url } }];
          }
          return originalExec(injection);
        };
      }, { url: videoUrl, videoTitle: youtubeVideo.title });

      await popup.evaluate(() => window.sessionStorage.setItem('__verifyYoutubeTab', '1'));
      await popup.reload();
      await waitSettledState();
      await popup.locator('[data-action="add"]').click();
      const queued = await waitSettledState();
      const jobId = await popup.locator('#popup').getAttribute('data-job-id') ?? '';
      expect(queued === 'queued' && jobId.length > 0, 'YouTube 影片頁顯示已送出並取得工作 ID', {
        id: 'ext.youtube-queued', actual: { state: queued, jobId },
      });
      await shot('queued-youtube', popup);

      await popup.evaluate(() => window.sessionStorage.removeItem('__verifyYoutubeTab'));
      await idle(instance);
      const job = (await instance.api(`/api/jobs/${encodeURIComponent(jobId)}`)).job;
      expect(job.kind === 'youtube.video' && job.state === 'completed', '背景工作實際完成收集', {
        id: 'ext.youtube-job-completed', actual: { kind: job.kind, state: job.state, outcome: job.result?.outcome },
      });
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
