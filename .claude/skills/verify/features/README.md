# XR Collector 功能地圖

功能地圖提供驗證索引：每個功能的使用者入口、子功能 ID、從程式碼不易察覺的驗證陷阱、已收錄回歸流程與待補缺口。畫面文案、`data-testid`、API 欄位以 `src/` 為準；純 API 契約以 [Agent Skill](../../../../skills/xr-collector-agent/SKILL.md) 與 `src/shared/api/api-routes.ts` 為準；操作步驟與斷言以 [`../flows/`](../flows/) 為準；單元測試覆蓋以 `tests/` 為準，功能檔不重複抄寫。

| 功能 | 檔案 | 主要層級 | 已收錄流程 |
| --- | --- | --- | --- |
| 收集單支影片 | [collect-video.md](collect-video.md) | Web；開啟原始影片需 Electron | `core-journey`、`workspace-content`、`live-updates` |
| 訂閱與檢查 | [subscriptions.md](subscriptions.md) | Web | `core-journey`、`subscription-remove`、`subscribe-a-b`、`offline-recover`、`subscription-failures`、`check-history-summary`、`youtube-cooldown`、`workspace-content`、`live-updates` |
| 記錄 | [activity.md](activity.md) | Web | `check-history-summary` |
| 工作頁 | [jobs.md](jobs.md) | Web | `subscribe-a-b`、`youtube-cooldown`、`workspace-content`、`rss-rate-limit`、`live-updates` |
| 文件、閱讀與搜尋 | [documents-reader-search.md](documents-reader-search.md) | Web | `core-journey`、`subscription-remove`、`documents-reader-search`、`document-editing`、`note-writing`、`workspace-content`、`search-normalization`、`live-updates` |
| RSS | [rss.md](rss.md) | Web | `rss-rate-limit`、`workspace-content` |
| 收集網頁 | [web-pages.md](web-pages.md) | Web | `workspace-content` |
| 加入本機檔案 | [file-import.md](file-import.md) | Web；打包後原生子程序需 Electron | `file-import` |
| 開始使用 | [onboarding.md](onboarding.md) | Web；原生選擇器需 Electron | `onboarding` |
| Vault 建立、開啟、匯出與匯入 | [vault-transfer.md](vault-transfer.md) | Web；原生對話框需 Electron | `vault-transfer`、`vault-actions`、`onboarding`、`live-updates` |
| 選單列／系統匣 | [tray.md](tray.md) | 原生 Desktop（視窗隱藏；部分 scenario 需顯示視窗） | `tray`、`notification-clicks` |
| 訂閱自動暫停通知 | [notifications.md](notifications.md) | Web＋原生 Desktop | `agent-connection`、`notification-clicks` |
| 建置資訊 | [build-info.md](build-info.md) | Web；安裝身分需 packaged Desktop | `agent-connection` |
| App 更新 | [app-update.md](app-update.md) | Web 共用狀態；原生 A→B 需兩平台 packaged Desktop | `app-update` |
| 登入電腦時自動啟動 | [login-startup.md](login-startup.md) | Web 負向；打包安裝版 VM | `agent-connection` |
| AI 助理連線 | [agent-connection.md](agent-connection.md) | Web；固定埠原生啟動另驗 | `agent-connection` |
| 瀏覽器擴充功能 | [browser-extension.md](browser-extension.md) | Web＋Playwright Chromium 載入 Extension；真實 Chrome／Edge 實機另驗 | `extension-connection`、`extension-send-page` |
| 外觀主題 | [appearance.md](appearance.md) | Web；Desktop 偏好檔需 Electron | 沒有 |

已收錄流程在 [`../flows/`](../flows/)，以 `verify.mjs flows run` 執行，見 [SKILL.md](../SKILL.md#已收錄流程)。

## 選流程

票改到哪個功能，就跑涵蓋該功能檔的流程：`flows list --feature <功能檔>` 列出它們，`flows run --feature <功能檔> --issue <N>` 執行。改到沒有已收錄流程的功能（例如外觀主題）或流程未涵蓋的子功能時，在驗收計畫明寫採用下層測試、一次性驗證或實機目視，不以流程清單為空略過驗證。merge 門檻與 nightly 的執行範圍見 [專案驗證設定](../../../../docs/project-validation.md#門檻)。Desktop 流程的 `visibleScenarios` 列出需要畫面上視窗的 scenario（聚焦、最小化還原、視窗實際顯示與隱藏），`flows run --desktop --visible --issue <N>` 會跳出視窗，執行前先提醒使用者並集中一次跑。

## 基準與操作慣例

- 預設基準狀態為 `verify.mjs launch --issue <N>`：合成資料、`selected` Vault、空 profile；`launch` 回傳時 health 成功且搜尋為 `ready`。
- 合成資料與失敗注入開關見 [library.md](../reference/library.md#合成資料)。
- 前置狀態可用 `subscribe`／`collect`／`idle` 經 API 建立；被測動作依功能本身的入口執行（畫面、Agent、擴充功能、作業系統各自走自己的入口），不操作不是本次啟動的 instance。
- 優先用 `data-testid`、role＋名稱（直接查對應的 `src/transport/web/` 元件）；原生 `<select>` 展開選單截不到，改以 `allInnerTexts()` 記進 observations。
- 寫入類動作另以第二個觀點確認（Vault 檔案、API、重新整理後的畫面）；走不到的入口回報為 fail 或 blocked 並附上缺少的前置條件。

## 功能檔格式與維運

每個功能檔以 H1 標題與一句範圍描述開頭，接著**固定依序五個 H2**：

1. `Entry points`：所有使用者入口（含空狀態、跨頁切換、Desktop／OS 入口），每條一行，至少一項。
2. `Sub-features`：每條以 `` - `<id>`： `` 開頭，一句話定義範圍，至少一項且同檔 ID 不重複；不抄寫按鈕文案、`data-testid` 或 API 欄位細節。
3. `Gotchas`：只在有驗證陷阱、非直覺前置條件或平台限制時記載（僅於必要陷阱定位時可提及元件把手）；沒有時寫「沒有。」。
4. `Regression flows`：每支覆蓋本檔的流程一行，格式為 `` - `<流程名>`：`<id1>`、`<id2>` ``（必要時在括號補充平台限制，備註內不使用反引號）；沒有流程時寫「沒有已收錄的流程。」。
5. `Backlog`：每條以本檔已定義的 `` - `<id>`： `` 開頭，說明尚未自動化的行為缺口（有打包版／目視等特殊限制時一併註明），不點名已收錄流程，也不列 `tests/` 檔案路徑；沒有項目時寫「沒有待補項目。」。

維運方式是**隨票維護加上結構測試把關**：

- 新增或改變使用者入口、子功能、驗證陷阱，或收錄／調整回歸流程時，在同一張票同步更新對應功能檔與總表。
- `tests/tooling/verify-flows.test.ts` 在每次 `npm test` 與 CI（含單獨修改本目錄 `.md` 的 PR）檢查：五個 H2 結構、原始清單格式、總表連結與 `Regression flows` 與流程 `covers` 一致、`Backlog` ID 合法且不點名已收錄流程、功能檔不出現 `tests/` 路徑。
- 回歸流程本身是否仍有效，由每張票的 merge 門檻全跑，以及平日 Windows 本機排程與手動雙平台 nightly 驗證。
