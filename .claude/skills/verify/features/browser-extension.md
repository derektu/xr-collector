# 瀏覽器擴充功能

設定頁的「瀏覽器擴充功能」卡片顯示兩種瀏覽器載入 Extension 的步驟，並提供 Extension 專用的連線資料與重設金鑰。Extension 的 popup 依連線與知識庫狀態顯示下一步，已連線且知識庫就緒時顯示目前分頁的標題、網址與「存成：正式／草稿」選項，送出頁面 HTML 到本機 XR Collector 保存（或將 YouTube 影片交由背景工作收集），並可開啟已保存或已存在的文件。

## Sub-features

- `extension-install`：App 啟動時把解開的套件放進自己的資料夾（profile 的 `extension/`）。「安裝 Extension…」開步驟對話框：資料夾路徑與「複製路徑」，Chrome 與 Edge 的步驟並列。
- `extension-popup-setup`：尚未設定連線時 popup 是貼上連線資料的畫面；貼上設定頁複製的連線資料後顯示已連線，重新開啟仍保留；已連線或 App 未執行時可按「連線設定」換一份連線資料，或取消返回；AI 助理的連線資料不接受。App 關閉時顯示 App 未執行。
- `extension-key-reset`：「重設金鑰…」確認後舊金鑰立即失效，popup 顯示連線資料已失效，貼上新的連線資料後恢復。
- `extension-ui-entry`：Extension 不帶金鑰送到 UI listener 的 `/api/` 請求回 403。
- `extension-vault-check`：開啟 popup 時檢查知識庫就緒狀態（`GET /api/extension/check`），尚未設定或不可用時顯示知識庫無法使用與原因，就緒後按重試可繼續。
- `extension-send-page`：popup 顯示目前頁面的標題、網址與「存成：正式／草稿」（記住上次選擇，預設正式）；按「加到 XR Collector」送出 HTML，區分已保存（草稿附標記）、已存在、已送出（例如 YouTube 影片交由背景收集）與加入失敗（例如無正文）。
- `extension-open-document`：已保存或已存在狀態按「在 App 開啟」呼叫 `POST /api/documents/:id/open`，Web 模式開啟該文件的 Reader 分頁（桌面版喚起主視窗導覽至 Reader）。
- `extension-unsupported-page`：`chrome://`、`edge://`、`about:`、Extension 頁面、非 `http(s)` 與瀏覽器內建 PDF 檢視器，開啟 popup 即顯示無法加入且不送出。

## How to get to it (user POV)

- 主視窗左側「設定」→「瀏覽器擴充功能」，在「AI 助理連線」下面。
- 瀏覽器：Chrome `chrome://extensions` →「開發人員模式」→「載入未封裝項目」；Edge `edge://extensions` →「開發人員模式」→「載入解壓縮」，選步驟對話框裡的資料夾，再按工具列的 Extension 圖示開 popup。
- 瀏覽一般網頁或 YouTube 影片頁時按工具列圖示，選「正式」或「草稿」，按「加到 XR Collector」，完成後按「在 App 開啟」。

## Driving it with verify

Preconditions:

- 合成資料的 Web instance。instance 啟動時把 Extension 建置到 run 目錄的 `extension/`（server 隨附的套件位置），App 再放進 `profile/extension/`。
- popup 以 Playwright Chromium 的 persistent context 帶 `--load-extension` 載入 `profile/extension/`，headless，直接開 `chrome-extension://idbkhhmpekinoomhidobcjhcfcaihmaf/popup.html`；要測特定網頁時先在同一個 browser context 開啟該分頁並呼叫 `bringToFront()`，再重新載入 popup。

Steps:

- 使用者按「安裝 Extension…」→ 流程按 `extension-install` → `extension-steps` 出現，`extension-folder` 是 `profile/extension/`，資料夾裡有 `manifest.json`；`extension-copy-path` 複製路徑。
- 使用者打開 popup → 開 popup 網址 → `#popup` 的 `data-state` 是 `unset`。
- 使用者複製連線資料貼進 popup → 以替換的 `navigator.clipboard.writeText` 取得 `extension-copy` 交付的文字，填入 `#connection` 按 `[data-action="connect"]` → 知識庫就緒時在擴充功能頁本身 `data-state` 是 `unsupported`（標記 `.popup-state.ready`），在可加入的網頁是 `ready`；尚未設定知識庫時是 `vault_unavailable`。
- 使用者切換「草稿／正式」→ 按 `[data-status="draft"]` 或 `[data-status="published"]` → `aria-checked="true"` 且重新開啟 popup 仍保留。
- 使用者按「加到 XR Collector」→ `[data-action="add"]` → 一般文章變成 `saved`（帶 `data-document-id` 與 `data-document-status`，草稿有 `.draft-chip`），重複送出變成 `existing`，無正文頁面變成 `failed`，YouTube 影片頁變成 `queued`（帶 `data-job-id`）。
- 使用者按「在 App 開啟」→ `[data-action="open"]` → Web 模式開啟新分頁並載入 `.reader-title`。
- 使用者在 `about:blank` 或 PDF 頁開 popup → `data-state` 是 `unsupported`。
- 使用者重設金鑰 → `extension-reset` → `extension-reset-confirm`，popup 重新整理 → `data-state` 是 `invalid`；貼上新的連線資料後恢復。
- 使用者關掉 App → `instance.stop({ keep: true })`，popup 重新整理 → `data-state` 是 `not_running`。

## Gotchas

- `data-state` 為 `checking` 或 `submitting` 時 popup 還在讀取或等待回應，等它變成其他值再斷言。
- Playwright 沒有點擊工具列 Extension 圖示的 API，無法為 `youtube.com` 授予 `activeTab` 權限；`extension-send-page` 在 `EXT-S5` 模擬作用中分頁回報合成 YouTube 影片網址，以測完真實 popup 到 `POST /api/pages` 的佇列流程。
- 真實 Chrome／Edge 以「載入未封裝項目」持久安裝後的更新行為、跨 App 聚焦、實際網站相容性、`chrome.runtime.reload()`、瀏覽器提醒停用開發人員模式擴充功能與公司政策，不在 Playwright Chromium 驗證範圍內，屬於實機驗收。
- 連線資料含金鑰，證據與截圖不顯示它（popup 不顯示 token，貼上框在截圖時是空的）。

## Regression flows

- `extension-connection`：斷言 `extension-install`、`extension-popup-setup`、`extension-key-reset`、`extension-ui-entry`。套件權限、步驟對話框的路徑與複製路徑、並列兩種瀏覽器；popup 未設定 → 拒絕 AI 助理連線資料 → 已連線 → 開啟連線設定後取消仍已連線 → 重開仍已連線；UI listener 對 Extension 的 GET 與 PUT 回 403；重設後失效、重新貼上恢復；App 關閉時顯示 App 未執行。
- `extension-send-page`：斷言 `extension-vault-check`、`extension-send-page`、`extension-open-document`、`extension-unsupported-page`。知識庫未設定 → 建立知識庫後重試進入可加入狀態並顯示標題與網址；切換並記住草稿偏好；送出草稿文章顯示已保存與草稿標記並開啟 Reader 分頁；再次送出顯示已存在並可開啟；正式文章已保存；無正文頁面顯示失敗且不建文件；YouTube 影片頁顯示已送出並完成背景工作；特殊網址與內建 PDF 檢視器直接顯示無法加入。

## Backlog

- `extension-install`：App 更新後覆蓋舊版套件（`tests/app/runtime/extension-connection.test.ts` 保護）。
