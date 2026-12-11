# 瀏覽器擴充功能

設定頁的「瀏覽器擴充功能」卡片顯示兩種瀏覽器載入 Extension 的步驟，並提供 Extension 專用的連線資料與重設金鑰。Extension 的 popup 依連線狀態顯示下一步：尚未設定連線、App 未執行、已連線、連線資料已失效。

## Sub-features

- `extension-install`：App 啟動時把解開的套件放進自己的資料夾（profile 的 `extension/`）。「安裝 Extension…」開步驟對話框：資料夾路徑與「複製路徑」，Chrome 與 Edge 的步驟並列。
- `extension-popup-setup`：尚未設定連線時 popup 是貼上連線資料的畫面；貼上設定頁複製的連線資料後顯示已連線，重新開啟仍保留；已連線或 App 未執行時可按「連線設定」換一份連線資料，或取消返回；AI 助理的連線資料不接受。App 關閉時顯示 App 未執行。
- `extension-key-reset`：「重設金鑰…」確認後舊金鑰立即失效，popup 顯示連線資料已失效，貼上新的連線資料後恢復。
- `extension-ui-entry`：Extension 不帶金鑰送到 UI listener 的 `/api/` 請求回 403。

## How to get to it (user POV)

- 主視窗左側「設定」→「瀏覽器擴充功能」，在「AI 助理連線」下面。
- 瀏覽器：Chrome `chrome://extensions` →「開發人員模式」→「載入未封裝項目」；Edge `edge://extensions` →「開發人員模式」→「載入解壓縮」，選步驟對話框裡的資料夾，再按工具列的 Extension 圖示開 popup。

## Driving it with verify

Preconditions:

- 合成資料的 Web instance。instance 啟動時把 Extension 建置到 run 目錄的 `extension/`（server 隨附的套件位置），App 再放進 `profile/extension/`。
- popup 以 Playwright Chromium 的 persistent context 帶 `--load-extension` 載入 `profile/extension/`，headless，直接開 `chrome-extension://idbkhhmpekinoomhidobcjhcfcaihmaf/popup.html`。

Steps:

- 使用者按「安裝 Extension…」→ 流程按 `extension-install` → `extension-steps` 出現，`extension-folder` 是 `profile/extension/`，資料夾裡有 `manifest.json`；`extension-copy-path` 複製路徑。
- 使用者打開 popup → 開 popup 網址 → `#popup` 的 `data-state` 是 `unset`。
- 使用者複製連線資料貼進 popup → 以替換的 `navigator.clipboard.writeText` 取得 `extension-copy` 交付的文字，填入 `#connection` 按 `[data-action="connect"]` → `data-state` 是 `connected`；設定頁的按鈕旁短暫出現「已複製」（`extension-copy-copied`）。
- 使用者重設金鑰 → `extension-reset` → `extension-reset-confirm`，popup 重新整理 → `data-state` 是 `invalid`；貼上新的連線資料 → `connected`。
- 使用者已連線時改連線資料 → `[data-action="settings"]` → `data-state` 是 `settings`；`[data-action="cancel"]` → `connected`。
- 使用者關掉 App → `instance.stop({ keep: true })`，popup 重新整理 → `data-state` 是 `not_running`。

## Gotchas

- `data-state` 為 `checking` 時 popup 還在讀取儲存的連線或等 App 回應，等它變成其他值再斷言。
- 真實 Chrome／Edge 以「載入未封裝項目」持久安裝後的更新行為、`chrome.runtime.reload()`、瀏覽器提醒停用開發人員模式擴充功能與公司政策，不在 Playwright Chromium 驗證範圍內，屬於實機驗收。
- 連線資料含金鑰，證據與截圖不顯示它（popup 不顯示 token，貼上框在截圖時是空的）。

## Regression flows

- `extension-connection`：斷言 `extension-install`、`extension-popup-setup`、`extension-key-reset`、`extension-ui-entry`。套件權限、步驟對話框的路徑與複製路徑、並列兩種瀏覽器；popup 未設定 → 拒絕 AI 助理連線資料 → 已連線 → 開啟連線設定後取消仍已連線 → 重開仍已連線；UI listener 對 Extension 的 GET 與 PUT 回 403；重設後失效、重新貼上恢復；App 關閉時顯示 App 未執行。

## Backlog

- `extension-install`：App 更新後覆蓋舊版套件（`tests/app/runtime/extension-connection.test.ts` 保護）。
