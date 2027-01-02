# 瀏覽器擴充功能

從設定頁提供 Chrome／Edge 安裝步驟與專用連線資料，由擴充功能 popup 把目前分頁的 HTML（或 YouTube 影片佇列）、X 與 Threads 貼文頁上的那一則貼文送到本機 XR Collector，並可在 App 開啟文件。

## Entry points

- 側欄「設定」→「瀏覽器擴充功能」（安裝步驟、複製連線資料、重設金鑰）。
- Chrome／Edge 工具列擴充功能圖示開啟 popup。

## Sub-features

- `extension-install`：App 啟動同步擴充套件到 profile 目錄，對話框提供路徑複製與 Chrome／Edge 並列步驟。
- `extension-popup-setup`：popup 貼上專用連線資料並保存（拒收 AI 助理金鑰）、切換設定與偵測 App 未執行。
- `extension-key-reset`：重設金鑰立即使舊金鑰失效，貼上新連線資料後恢復。
- `extension-ui-entry`：擴充功能不帶金鑰呼叫 UI listener `/api/` 回 403。
- `extension-vault-check`：開啟 popup 檢查知識庫就緒狀態，不可用時顯示原因並可重試。
- `extension-send-page`：顯示目前分頁標題、網址與記住偏好的「正式／草稿」，送出後區分已保存、已存在、已送出佇列與失敗。
- `extension-send-post`：在 X、Threads 的單篇貼文頁顯示作者、內文開頭與圖片數，展開內文後連同相鄰的連發與引用送出；讀不完整時標示，讀取途中換頁時中止。
- `extension-no-post`：X、Threads 上沒有打開貼文的頁面顯示找不到貼文，不收整個網頁。
- `extension-open-document`：已保存或已存在狀態可直接在 App 開啟閱讀頁（Web 開新分頁、Desktop 喚起主視窗）。
- `extension-unsupported-page`：瀏覽器內部頁、非 `http(s)` 與內建 PDF 檢視器直接顯示無法加入且不送出。

## Gotchas

- 驗證使用 Playwright Chromium persistent context 載入 `profile/extension/`，測特定分頁時須先對目標分頁呼叫 `bringToFront()` 再重載 popup。
- `#popup` 處於 `checking` 或 `submitting` 時尚未完成讀取或送出，須等到其他狀態再斷言；確認閱讀頁開啟看 `reader-title-input`（`.reader-title` 在錯誤狀態也會出現）。
- Playwright 無法點擊工具列圖示授予 `youtube.com` 的 `activeTab` 權限，佇列路徑需模擬作用中分頁回報合成 YouTube 網址。
- 貼文頁同樣拿不到 `activeTab`：流程載入一份只在 run 目錄的 Extension 複本，manifest 另加 X 與 Threads 的 host 權限，網址由 Playwright 攔截並以虛構頁面回應。網站實際的版面、登入後的動態與延遲要在實機用真實帳號確認。
- 真實 Chrome／Edge 載入未封裝套件的更新、跨 App 聚焦、實際網站相容性與開發者模式提示屬實機驗收。
- 連線資料含金鑰，證據與截圖不可露出 token。

## Regression flows

- `browser-extension`：`extension-install`、`extension-popup-setup`、`extension-key-reset`、`extension-ui-entry`、`extension-vault-check`、`extension-send-page`、`extension-open-document`、`extension-unsupported-page`
- `social-post-capture`：`extension-send-post`、`extension-no-post`

## Backlog

- `extension-install`：App 更新後覆蓋舊版擴充套件，以及真實 Chrome／Edge 實機安裝與跨 App 聚焦。
