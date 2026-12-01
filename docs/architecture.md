# XR Collector 架構

## 執行與業務邊界

Electron 啟動本機 Fastify Web Server，載入 React 畫面；Web 開發模式使用 Vite 代理 `/api`。業務畫面透過 HTTP API 操作收集、訂閱、排程、文件、搜尋與 Vault，業務邏輯不使用 Electron IPC；IPC 只用於主題、原生檔案選擇、在 Finder／檔案總管顯示與桌面導覽。

| 模組 | 責任 |
| --- | --- |
| `src/desktop/electron` | 桌面殼層：`main.ts` 把 Electron 接上各模組，並以 `src/transport/server` 的 `startCollectorServer`（`collector-server.ts`）啟動本程序的 runtime 與 HTTP listener。根目錄放啟動相關的檔案：啟動與 single-instance（`desktop-launch.ts`）、登入自啟（`login-startup.ts`）、由環境與封裝內容決定的設定（`desktop-environment.ts`）、系統睡眠時暫停收集（`sleep-watch.ts`）、驗證專用的控制通道（`validation-control.ts`）與 `preload.cts`；其餘依功能分資料夾：`window/`（主視窗、視窗建立、主題偏好、頁面與對話框 IPC `page-channels.ts`、`desktop-dialogs.ts`）、`tray/`（系統匣、選單內容與第一次關閉視窗的提示）、`notifications/`（系統通知與點通知後的導覽）、`updates/`（electron-updater 的轉接與自動檢查的排程）。各模組接收注入的 Electron 介面 |
| `src/transport/server` | UI／Agent HTTP listener。`collector-server.ts` 以 runtime 啟動兩個 listener：先在 Agent 連線的埠開 Agent listener，再開 UI listener；UI listener 啟動失敗時先關閉已開的 Agent listener 再回報失敗。`app.ts` 依序掛上每個請求都會經過的 hook 鏈（遮蔽機密的序列化、Host 檢查、Bearer 授權、Vault 未就緒的 503、變動版本、知識庫操作鎖、回應標頭與錯誤狀態，錯誤碼對應的 HTTP 狀態在 `error-status.ts`；被變動版本之前的 hook 擋下的請求得不到任何變動資訊，回應不帶 `XR-Revision`），再依傳入的服務註冊各區塊的 route，資料交換的 route 與知識庫操作鎖直接使用 runtime 交出的 `VaultOperations`；每個區塊的 route 在 `routes/` 下自己的檔案（Vault 設定、資料交換、裝置、Agent 連線、文件與搜尋、收集工作、活動記錄、排程、訂閱與來源類型、變動串流），查詢參數的解析與驗證在 `routes/query-params.ts`，斷網時拒絕需要網路的請求在 `routes/network.ts` |
| `src/transport/web` | React 操作畫面與 HTTP client；來源類型的文字、設定句與文件細節取自元件經 React context 拿到的宣告（`src/app/plugins/declarations.ts`）。根目錄只有入口、全域樣式與來源類型的圖示與徽章（`main.tsx`、`App.tsx`、`index.html`、`styles.css`、`plugins.tsx`、`plugins.css`、`electron.d.ts`），其餘依功能分資料夾：`infra/`（畫面跟外部同步的 hook，見 [程式規範](code-guidelines.md#react)）、`api/`（HTTP client、API 錯誤、記錄查詢回應的檢查與跟隨變動串流的讀取）、`shell/`（頁面路徑、側欄、桌面導覽、圖示、跨頁共用的訂閱狀態，以及閱讀頁有未儲存的修改時擋下換頁的 `leave-guard.ts`）、`sources/`（訂閱列表、訂閱明細與收集設定）、`adding/`（新增選單與新增內容的對話框）、`documents/`（文件頁、Reader、Markdown 正文與 Reader 的 Milkdown 編輯器 `markdown-editor.ts`）、`activity/`（記錄頁）、`jobs/`（工作頁）、`settings/`（設定頁的各張卡片：搜尋索引、版本資訊、軟體更新、登入自啟、Agent 連線）、`vault/`（Onboarding、知識庫位置與匯出入） |
| `src/app/runtime` | 組裝：`CollectorRuntime` 持有程序內唯一的 Vault workspace、Agent 連線金鑰與設定（`agent-connection.ts`）及啟動／關閉順序，listener 由傳輸層交給它啟動；workspace 不對外：傳輸層的 listener 拿到的是轉接到使用中 Vault 的服務，桌面殼層只經 runtime 的 `activeVaultId()` 與 `transferStatus()` 取用使用中 Vault 的 ID 與匯出入狀態；程序的變動串流（`change-feed.ts`）；`vault-workspace.ts` 為每個開啟的 Vault 組出收集、訂閱、工作、排程與搜尋服務，並決定它們啟動與停止的順序；知識庫的操作（開啟、建立、匯出、匯入）都向 `src/domain/vault` 要：workspace 建立一個 `VaultOperations` 並以 `operations` 屬性交出，runtime 與 HTTP listener 都經它取用知識庫操作與狀態，workspace 經 `OperationsHost` 介面提供使用中的 Vault 與搜尋、收集的暫停與恢復、活動記錄與工作紀錄的寫出、匯入後重排排程，以及切換時建好的新服務；隨附資源（runtime 程式、搜尋詞庫、Agent Skill、系統匣圖示）的路徑只由 `bundled-resources.ts` 依開發版或打包版與平台算出，Electron、開發 server 與 verify skill 都向它要 |
| `src/app/plugins` | 產品的來源類型清單（`declarations.ts`，Web 也引用）與 server 端組裝（`index.ts`） |
| `src/domain/jobs` | 收集工作的接受、去重、有界佇列與公平派工（順序在 `job-queue.ts`）、自動重試、請求通道冷卻時的等待、重啟接續（`job-recovery.ts`）與裝置端持久紀錄、沒有網路時暫停收集的網路確認（`connectivity.ts`），以及工作頁的進行中、排隊中與失敗清單；訂閱的檢查計畫與結果經訂閱 port（`subscription-port.ts`）取得與回報（`subscription-reports.ts`）；擷取的文件經 `src/shared/documents/document-collector.ts` 的 `DocumentCollector` 保存與索引；並提供每個訂閱一筆工作事實（進行中檢查是排隊中或更新中與進度、是否有項目在擷取、新增中的請求） |
| `src/domain/subscriptions` | 訂閱資料唯一的寫入者：建立訂閱、派工與派工時間、收集進度（上次檢查時間、範圍外項目、失敗項目與跨檢查的失敗次數、連續失敗的檢查次數與自動暫停），以及每次檢查的收集規則（範圍內最新 N 則）；整份清單驗證通過才開始的手動檢查、依各訂閱頻率的週期檢查，並把工作事實與訂閱本身的狀態組合成訂閱狀態。訂閱檔的格式、紀錄欄位的分類（`subscription-fields.ts`）與兩份訂閱檔的合併也屬於這裡；Vault 的開啟、匯出與匯入經 `src/shared/subscriptions/subscription-exchange.ts` 的契約使用它們，實作由 `subscriptionFileExchange(registry)` 建立、存在 `SourceRegistry.exchange` |
| `src/domain/sources` | 來源類型：網址辨識的分派（`source-types.ts`）、跨類型的訂閱列表（`source-catalog.ts`），以及每個類型在自己子目錄的 plugin：`youtube/`（網址辨識、字幕處理、收集設定與 yt-dlp 實作）、`web/`（網址正規化與 key、canonical 的採用規則、網頁的預覽與擷取）、`rss/`（feed 解析、訂閱與收集設定）、`note/`（使用者寫的筆記：沒有網址與收集，只宣告文件類型、ID 格式與名稱）。`index.ts` 匯出跨類型的辨識與列表，server 經它使用來源而不依賴任何一個類型；各類型的 server 入口由 `server-entries.ts` 匯出，只有產品來源清單 `app/plugins` 引用；各類型的宣告由 `declarations.ts` 匯出，這個入口不含 Node 程式，Web 也引用 |
| `src/domain/vault` | 分成三部分：`documents/` 是 Vault 裡的文件，`exchange/` 是匯出檔與匯入，根目錄是知識庫的建立、選擇、開啟與操作鎖。文件保存與索引（`collector.ts` 的 `Collector`，實作收集工作使用的 `DocumentCollector`，經 `src/shared/documents/document-vault.ts` 的介面讀寫文件與垃圾桶）、Markdown 保存、編輯與垃圾桶（`markdown-vault.ts`；frontmatter 的最小改寫在 `document-edit.ts`，編輯正文時照抄沒改的區塊在 `markdown-blocks.ts`；`documents/` 與 `.trash/` 的檔案、已清除紀錄 `purged-documents.ts`、保留天數 `trash-settings.ts`）、知識庫操作鎖、匯出檔、以較新為準的匯入合併（`vault-merge.ts`）、兩階段的原地套用匯入（`vault-import.ts`：先把要寫入的檔案解開到 Vault 內的暫存資料夾，再逐一改名放到位）。對外入口以三個物件為主：`DeviceVaults`（`device-vaults.ts`：裝置選擇的 Vault、啟動時要開哪個 Vault 與 Onboarding 時的建立、匯入、開啟，連同失敗時的清除）、`openVault`（`opened-vault.ts`：讀出 Vault ID、刪除中斷的匯入留下的 `.xr-collector-import-*` 暫存資料夾，交出服務要用的檔案、文件與 `Collector`）、`VaultOperations`（`vault-operations.ts`：持有知識庫操作鎖與等待套用的匯入比對，在鎖下執行使用中 Vault 的匯出、匯入（比對、備份後原地套用、更新搜尋索引）、建立新的知識庫與開啟其他知識庫；操作結束時等工作紀錄寫出才回報結束）。另外匯出預設的匯出與備份目錄（`exportFolder`、`backupFolder`）、匯出檔名（`exportFileName`），以及 route 與 runtime 用到的型別。需要其他領域模組的部分（建服務、停服務、重排排程、寫活動記錄與工作紀錄）由 `src/app/runtime/vault-workspace.ts` 建立 `VaultOperations` 時傳入的 `OperationsHost` 物件提供 |
| `src/domain/content` | 讀網頁內容，RSS 與網頁類型共用：`fetch.ts` 以 GET 下載文字內容（User-Agent、Accept 與可讀的媒體類型由呼叫端指定，拒絕的回應以呼叫端的錯誤碼回報；逾時與大小上限是這裡的常數）、`article.ts` 先以 rehype-parse（照 HTML 規格的 parser）解析再序列化，交給 linkedom 建文件，以 Mozilla Readability 擷取正文與 metadata（標題、網站名稱、發布時間），canonical 與宣告的 feed 另外讀取；正文不到 `MIN_ARTICLE_CHARACTERS` 字時改用頁面 JSON-LD 的 `articleBody`（`linked-data.ts`），也不夠時以 `no_content` 失敗、`markdown.ts` 把 HTML 轉成 Markdown、`feeds.ts` 找出頁面宣告的 feed 與判斷內容是不是 feed |
| `src/domain/search` | Meilisearch 子程序、索引狀態、查詢與重建、索引版本 |
| `src/domain/activity` | 裝置活動記錄。`activity-log.ts` 只負責事件的儲存、遮蔽、保留與事件 ID：ID 開頭的序號由記錄發出，開啟時從保留中的事件的最大序號接續；`activity-views.ts` 依事件寫入時就帶著的欄位與事件目錄，提供原始分頁與檢查摘要。事件種類與摘要的顯示規則（是否列出、是否列為檢查底下的子列、預設嚴重度）列在 `src/shared/activity/event-catalog.ts`，目錄沒有的種類 typecheck 失敗。收集工作的紀錄只把事件交給活動記錄，不持有它；兩者在 `src/app/runtime/job-records.ts` 組合，記錄補上工作後來得知的標題 |
| `src/domain/pacing` | 依請求群組排隊、間隔與冷卻的請求通道 |
| `src/domain/log` | 裝置的程式 log：`openCollectorLog` 交出寫入（`LogWriter`）與讀取（`LogReader`），寫入前遮蔽機密、同時印到 stdout／stderr，檔案與輪替見 [儲存與搜尋](storage-and-search.md)。程序裡只有一份，由 Electron 與開發 server 的組裝處建立後傳給 runtime 與各服務；畫面經只在 UI listener 註冊的 `POST /api/device/log` 寫入，UI 與已授權 Agent 經 `GET /api/device/logs` 讀取 |
| `src/domain/updates` | App 更新的檢查、使用者選定的下載與安裝、下次啟動記錄安裝結果；經 `AppUpdater` 介面驅動 electron-updater（`src/desktop/electron/updates/app-updater.ts`），見 [更新來源](update-source.md) |
| `src/shared` | 共用型別、共用的值與來源契約，依領域分子目錄：`jobs`（工作型別、工作角色、收集暫停）、`subscriptions`（訂閱型別、失敗上限、訂閱檔交換契約 `subscription-exchange.ts`、檢查間隔、即將到來的時間）、`documents`（文件型別與 ID、文件狀態、正文摘錄、垃圾桶保留天數的選項、發布時間，以及 Vault 實作的 `DocumentVault`、`DocumentTrash` 介面 `document-vault.ts` 與收集工作保存文件用的 `DocumentCollector` 介面 `document-collector.ts`）、`vault`（Vault 型別、Vault 與匯出檔的格式版本）、`sources`（來源契約 `source-contract.ts`、來源類型的宣告值 `SourceDeclarations` 與 server 用的 `SourceRegistry`（`source-registry.ts`）、來源資訊型別、收集設定）、`activity`（活動型別與事件目錄 `event-catalog.ts`）、`api`（API 表 `api-routes.ts`：每條路由的 method、路徑、Vault 存取與請求、回應型別，server 依它註冊、client 經它呼叫，所以 server 改了回應的欄位名稱時 typecheck 就失敗，不會等到畫面讀到 `undefined`；變動、搜尋查詢與型別、裝置、更新與登入時開啟的型別）、`log`（程式 log 的紀錄型別與 `LogWriter`、`LogReader` 介面 `log-types.ts`）、`lib`（狀態檔寫入、canonical JSON、機密遮蔽、`CollectorError`，以及計時器、期限與輪詢的時間模組 `time.ts`）。型別分檔為 `*-types.ts`，這些檔只有型別、只 import 型別，所以 server、Electron 與 Web 引用它們不會帶進任何程式；共用的值各在自己的模組，例如 `CollectorError`（`lib/collector-error.ts`）與訂閱的失敗上限（`subscriptions/subscription-limits.ts`） |

`src/` 第一層是五個層級資料夾，由下而上：`shared`（共用型別、純函式與來源契約）、`domain`（領域服務：工作、訂閱、Vault、搜尋、活動記錄、程式 log、請求通道、通知、更新，以及含各類型 plugin 的來源）、`app`（組裝：`app/runtime` 與產品的來源清單 `app/plugins`）、`transport`（`transport/server`、`transport/web`）、`desktop`（`desktop/electron`，它啟動本程序的 HTTP server）。層級資料夾下的每個資料夾連同底下所有檔案是一個模組，例如 `domain/jobs`、包含 `youtube/`、`web/`、`rss/` 與 `note/` 的 `domain/sources`；`shared` 的子目錄只是依領域分組，整層是一個模組，彼此可以互相 import。每個模組只 import 自己、較低層，以及同層中明列允許的模組，型別 import 也算。同層的每項允許註明只取型別或也取值；只取型別的項目 import 了值就失敗：`domain/jobs` 從 `domain/pacing` 取請求通道的型別，`domain/subscriptions` 從 `domain/jobs` 取訂閱 port 與工作事實的型別，`domain/sources` 從 `domain/pacing` 取擷取向請求通道要求的優先序型別；`domain/sources` 從 `domain/content` 取值，用它下載與擷取網頁。較低層中也有明列不准 import 的模組：桌面殼層只經 IPC 與 HTTP 跟畫面溝通，不 import `src/transport/web`。

其他模組只經入口使用一個模組：入口是模組的 `index.ts`，只匯出其他模組實際用到的名稱，其餘檔案是模組內部，改動時不牽動使用它的模組；模組內的檔案彼此直接 import。另有兩種入口：

- `declarations.ts`：`index.ts` 帶有 Node 程式、而 Web 需要其中宣告的模組，以它匯出宣告（`domain/sources` 的各類型宣告、`app/plugins` 的產品來源清單）。從它經保留程式的 import 走得到的檔案都不 import Node 內建模組。
- `server-entries.ts`：只給一個模組組裝的程式。`domain/sources` 以它匯出各類型的 server 入口，只有 `app/plugins` 可以 import；server 經 `index.ts` 做跨類型的辨識與列表，因此不依賴任何一個類型。

`shared` 是一組契約、沒有隱藏的內部，各檔直接以檔名 import。`tests/tooling/import-layers.test.ts` 檢查每條 import 的層級、同層允許的種類與入口，穿過入口或從不該用的模組 import 入口時列出檔案與該用的入口，並檢查每個 `declarations.ts` 走不到 Node 內建模組；`tests/tooling/web-bundle-node.test.ts` 從 Web bundle 的入口做同樣的檢查。

## 機密遮蔽

兩個 listener 送出的每個文字回應（JSON 或字串，不論是否宣告 content-type）與變動事件中，process 持有的已知機密（Agent 金鑰、Meilisearch 金鑰）都經 `src/shared/lib/redact.ts` 遮蔽，不論來自哪個 route、hook 或沒有對應 route 的回應；Agent 連線資料的成功回應依設計交出金鑰（API 表標 `revealsSecret` 的 route，錯誤回應照常遮蔽），檔案下載與 UI 頁面原樣送出。出口只比對已知機密的字面值，文件內容與網址裡像憑證的字（`bearer`、`?key=`）照原樣送出；憑證樣式（Authorization、cookie、帶密鑰的網址參數）在可能帶外部程式輸出的訊息產生處遮蔽：錯誤回應、工作錯誤、活動記錄、通知與搜尋引擎的啟動失敗。

Agent 金鑰在讀出與重設時登記為已知機密；搜尋引擎每次啟動都產生新金鑰，並在啟動時登記。這些訊息遮蔽後再截到長度上限：訊息保留開頭；診斷輸出保留結尾，因為工具把讓它停下的錯誤印在最後。

## 本機網頁的存取

listener 只接受 Host 是 server 自己名稱（`127.0.0.1`、`localhost` 或監聽的位址，加上埠號）的請求，其他回 403 `forbidden_host`。本機開啟的任何網頁都連得到 loopback 上的 server，其他網站把自己的網域重新綁定到 127.0.0.1（DNS rebinding）時，Host 仍是它自己的名稱，因此進不了 UI 不需授權的 route。server 不回應 CORS preflight，其他網站的頁面送不出 JSON 請求；匯出與匯入以絕對路徑指定本機檔案，所以只有 App 自己的頁面與已授權的 Agent 能指定檔案。

## Runtime 生命週期

`CollectorRuntime` 是 process 內的服務 owner。Standalone server 與 Electron 提供各自的 profile、runtime binary 與 UI listener 參數，兩者都經 `startCollectorServer` 由同一個 runtime 建立 `VaultWorkspace`、scheduler、搜尋 process 及已授權 Agent listener。

啟動時先讀出 Agent 金鑰並在所有輸出中遮蔽，再開啟 Vault（接續的工作此時就可能失敗並寫出錯誤），最後啟動 listener。啟動 listener 的函式由傳輸層提供，失敗時自己先關閉已啟動的 listener；runtime 接著關閉 Agent 連線、Vault 與工作紀錄，啟動以失敗結束。開啟 Vault 時，先撤回 Onboarding 中被中斷且選擇沒有指向的匯入、完成知識庫內被中斷的原地匯入，接著 workspace 接續該 Vault 的中斷工作，再啟動排程，讓重啟後的第一次檢查併入接續中的工作。關閉時先停止網路確認與變動追蹤（進行中的網路確認直接放棄，workspace 停止期間沒有工作在等它），停止 listeners：進行中的訂閱預覽（含網址辨識時的預覽）取消，連同還在等請求通道的，沒送出請求的連線直接斷開，等其他已接受的 handler 做完（客戶端已斷線的也等），處理中的請求回應送完後斷開；再由 workspace 等待進行中的知識庫操作、停止排程與收集（等待執行中的步驟，把其餘工作記為中斷）並關閉搜尋 process；最後關閉工作紀錄與活動記錄。

Electron 版關閉視窗只會把它隱藏，視窗只在結束 App 時才真正關閉。結束 App 時 `before-quit` 先擋下這次結束，等 runtime 關閉後自己再結束一次。

尚未設定 Vault 或已記錄的 Vault 無法開啟時，runtime 進入 `not_ready`：標為裝置資料的 route（health、Vault 狀態與設定、Agent 連線、裝置、工作、活動記錄、請求通道、變動串流）照常回應，其他業務 API 回傳 503 `vault_not_ready`；不建立替代空 Vault 或搜尋資料。UI Onboarding 或 Agent 透過設定 API 建立或開啟 Vault 後，runtime 在同一組 listener 上掛上 workspace 並啟動排程。原生目錄選擇由 Electron preload 提供，只回傳路徑；建立、開啟與驗證都經由 HTTP API。開發與驗收可用 `XR_COLLECTOR_VAULT` 指定 Vault，空目錄會自動建立，無法辨識的內容則進入 `not_ready`。Vault 目錄規則見 [儲存與搜尋](storage-and-search.md#vault-目錄與選址)。

每個 `VaultWorkspace` 的 `VaultOperations`（`operations` 屬性）持有一個知識庫操作鎖，匯出、匯入、建立新的知識庫與開啟其他知識庫都經同一個生命週期執行：停止派工、等待進行中的收集、執行操作、恢復收集，再發布完成或錯誤狀態。操作期間讀取照常回應，寫入一律拒絕。route 依 method 分讀寫：GET、HEAD、OPTIONS 是讀取，其他是寫入；route config 宣告為裝置資料或知識庫操作的 route 不經這個判斷。操作狀態每次改變都發出變動事件；匯出以外的操作（匯入的比對與套用、建立新的知識庫、開啟其他知識庫）完成時，另發出知識庫內容整份換過的變動，每個頁面重新讀取資料。

程序的變動串流（`change-feed.ts`）由 runtime 持有。Vault 的資料、知識庫操作狀態、工作與其他裝置資料都在讀取已能拿到新狀態之後才記下變動，所以收到變動後重新讀取一定看得到它。同一輪事件迴圈內記下的變動合成一批、共用一個 revision；一批中同一資源只留最後記下的一筆，例如一輪內多次記下的工作進度只留最後的狀態。

## Agent 入口

UI 與 Agent 共用 Collector、Vault、收集工作、訂閱、排程和搜尋服務。Agent 使用獨立 loopback HTTP 入口及 profile 持久保存的 Bearer token，可操作所有業務 routes；人或 Agent 從設定頁下載 Skill 與目前 active 連線資料，不掃描裝置入口。

Agent 連線（`agent-connection.ts` 的 `openAgentConnection`）在 profile 內保存私有金鑰與連線埠模式；金鑰跨重啟維持，只有使用者重設後才更新。設定讀不出也存不了時，連線沒有金鑰：`openAgentConnection` 只交出 route 用的 `access`，沒有啟動 listener 用的 `listener`，授權一律不通過。自動模式從起始埠（桌面版 7222、開發 server 7232，可由 `XR_COLLECTOR_AGENT_PORT` 覆寫）往後試十個候選埠，都被占用時交由作業系統配置可用埠；固定模式只嘗試指定埠，失敗只讓 Agent listener 顯示無法連線，不阻止 UI、Vault 與已接受工作啟動。設定修改先持久化，於下次啟動套用，現有 listener 不熱換。App 只透過設定頁輸出目前 active URL 與金鑰；下載包包含通用 Skill 與同層 `connection.json`，產品不發布作業系統固定 discovery file，也不以安裝目錄、Vault 或 instance ID 配對。

## 收集工作與訂閱

收集以工作執行，規則細節見 [收集流程](collection-flow.md)。HTTP 先把工作寫入 profile 的 `jobs/jobs.json` 再回傳 202，寫不進時回 500 `jobs_write_failed`（工作留在記憶體，再送一次併入同一筆）；執行中的工作寫不進進度時以同一個錯誤失敗，不記入訂閱的項目失敗與連續檢查失敗；關閉時寫不進只記 log。網路解析與擷取都在 `JobManager` 的背景佇列中完成：訂閱解析與檢查、單一項目擷取各有並行上限（擷取一次一則），擷取在提交它的工作之間輪替。每個 Vault bundle 有自己的 `JobManager`，持有該 Vault 的文件、搜尋與訂閱物件，因此工作只寫入提交時的 Vault。

`JobManager` 與訂閱之間只有訂閱 port 這一條 seam；正式環境由 `SubscriptionServices` 實作。只有開始探索的新檢查算一次派工，由 `SubscriptionService` 送出並更新派工時間：定時檢查、立即檢查與新增訂閱後的首次檢查。新增訂閱的工作解析完網址後，把結果與接受時的收集設定交給 `SubscriptionService` 建立訂閱並派工首次檢查。重試檢查工作等於一次立即檢查，算派工；重啟後從頭再跑的中斷檢查不是派工，不更新派工時間。檢查結束時 `JobManager` 回報結束時間與失敗原因，`SubscriptionService` 據此寫入收集進度並決定是否自動暫停。檢查開始探索前向 port 取得計畫，或得知訂閱已暫停／移除；計畫帶著訂閱的候選規則（`src/domain/subscriptions/candidates.ts`：收集範圍、項目上限、要排除的項目），`JobManager` 只列出來源、把清單交給計畫，依它挑出的項目排入工作；項目工作寫入持久紀錄後才回報這次的候選，收集進度因此一定在項目工作之後寫入。工作內暫時性錯誤的自動重試次數屬於 `JobManager`，同一項目跨檢查的失敗次數屬於 `SubscriptionService`，兩者分開計算。

Scheduler 涵蓋所有來源類型的訂閱，到期時經 `SubscriptionService` 派工即返回，以工作結束的通知記錄上次結果；「檢查全部」也一律經由它的 `runNow`。`POST /api/subscription-checks` 先確認網路，再由 `startChecks`（`src/domain/subscriptions/subscription-service.ts`）驗證所有類型的整份清單，任何一個不存在或已暫停就整個拒絕，不開始任何工作。

## 來源類型與 plugin

核心（工作、訂閱、排程、Vault、搜尋、活動紀錄、資料交換、HTTP 與共用畫面）只認得內建的筆記類型（`note`，見下文），其他來源類型都經由 `src/shared/sources/source-contract.ts` 的介面與傳給它的 `SourceRegistry` 操作來源。`SourceRegistry`（`src/shared/sources/source-registry.ts`）是一次建好、不可變的值：各類型的宣告與 server 定義、涵蓋所有類型訂閱的排程檔，以及 Vault 讀寫訂閱檔用的 subscription exchange；module 層級沒有可變狀態，Vault、訂閱、工作、搜尋、來源與 HTTP 都由建構或參數取得它，所以同一個程序內兩個帶不同類型的 runtime 各自運作。

每個 plugin 都宣告它的文件：類型的名稱與圖示、項目（名詞、ID 格式、文件類型、由 ID 推出網址的方式、開啟原文的用字）、閱讀頁的細節列，以及 server 端的來源專屬 frontmatter。類型自己的錯誤碼也宣告在這一層，不屬於哪一種取得方式：失敗碼在畫面上的用字（`failureLabels`），server 端再加上核心之外的錯誤碼與其 HTTP 狀態（`errorStatus`）。取得文件的方式是選填的區塊，plugin 目前能宣告的只有 `urlCollection`。`urlCollection` 是從網址收集：接受哪些網址（`owns`，只看語法，Web 也讀得到）、提供的收集種類（`kinds`）與畫面用字、工作種類名稱，server 端再加上網址要求的動作（`classify`、`parseItem`，放在 server 端是因為網頁的 key 需要 Node 的雜湊）、失敗的重試分類與請求節奏，plugin 再加上項目擷取、收集前的預覽（`previewItem`，選填）與登入狀態。訂閱（`subscription`）放在 `urlCollection` 裡，因為訂閱的網址辨識、檢查派出的項目與擷取都走從網址收集的路徑；它宣告訂閱設定，server 端加上訂閱檔的位置與格式，plugin 再加上解析訂閱網址與列出項目。筆記是核心內建、沒有 `urlCollection` 的類型：類型 ID 定在 `src/shared/documents/note.ts`，`Collector.createNote` 建立筆記文件，Web 畫面以 `isNote` 為筆記顯示建立時間並提供寫筆記的頁面；它的宣告只描述筆記文件，不參與網址辨識、收集工作與訂閱，`GET /api/source-types` 列出它時 `kinds` 與 `settings` 是空陣列。`SourceDeclarations` 列出從網址收集的類型（`urlCollecting`）與有訂閱的類型（`subscribing`），並以 `urlCollection(type)`、`subscription(type)` 回答單一類型；`SourceRegistry` 另以 `subscriptionDefinitions`、`requireSubscribing(type)` 交出有訂閱類型的 server 定義，以 `pacingGroups`、`pacingLabel(group)` 交出各類型宣告的請求群組。核心以這些清單與查詢決定一個類型參與哪些流程（網址辨識、收集工作、訂閱、請求通道）。工作種類在線上寫為 `<類型>.<名稱>`，去重以來源類型區分。HTTP 的收集與訂閱路由不分類型：`POST /api/submissions`、`POST /api/items` 與 `POST /api/subscriptions` 由網址找到所屬的來源類型，訂閱以 `/api/subscriptions/:type/:id` 識別，排程（`/api/schedule`）涵蓋所有類型，請求通道狀態（`/api/pacing`）每個請求群組一筆；回應以訂閱為名詞（`subscription`、`subscriptions`、`subscriptionId`），新增來源類型不需要新路由。所有類型共有的訂閱設定由核心加上，plugin 不宣告：來源登記表（`SourceDeclarations`、`SourceRegistry`）為每個有訂閱的類型在設定欄位、預設值、驗證與讀取修改內容時加上 `documentStatus`。

產品提供的來源類型與順序只列在 `src/app/plugins/declarations.ts` 一處，這份宣告清單不含 Node 專用的程式，server 與 Web 共用。Server 程序與 Electron 由 `src/app/plugins/index.ts` 的 `createSourcePlugins` 依這份清單組裝 plugin，並用這些 plugin 建出 registry，一起回傳 `{ registry, plugins, pacing }`：每個類型對應一個定義與 plugin factory，宣告與 server 項目任一邊缺少時載入就失敗；factory 從組裝端取得外部程式路徑與所屬請求群組的通道。`CollectorRuntime.start` 以必填的 `sources` 取得 registry，有 workspace 時確認傳入的 plugin 正是 registry 的類型、順序相同，否則不啟動。Web 畫面由 `src/transport/web/plugins.tsx` 以同一份宣告建立不可變的 `SourceDeclarations`（`PRODUCT_SOURCES`），`src/transport/web/main.tsx` 經 React context（`src/transport/web/sources/source-declarations.tsx`）提供給元件，元件以 `useSourceDeclarations()` 取得，再當參數傳給 presentation 函式與 `src/shared/jobs/job-role.ts`；`plugins.tsx` 也為每個類型提供圖示，徽章顏色在 `src/transport/web/plugins.css`。網址辨識與收集、訂閱路由依意圖挑類型：加入一次（`POST /api/items`、意圖 `collect` 的辨識）只看有單篇能力的類型，訂閱（`POST /api/subscriptions`、`POST /api/subscription-previews`、意圖 `subscribe` 的辨識）只看有訂閱能力的類型，沒有意圖的請求（`POST /api/submissions`、不帶意圖的辨識）看全部類型；一個網址屬於這些類型中第一個認領它的。網頁與 RSS 都認領所有 http(s) 網址，網頁是單篇、RSS 是訂閱，兩者排在其他類型之後，所以同一個網站網址加入一次時是網頁、訂閱時是 RSS。網頁的辨識讀一次頁面：網址本身是 feed 時改交給訂閱它的類型辨識；頁面宣告了 feed 時，辨識結果的 `alternative` 指出訂閱它的類型，畫面據此提供「改為訂閱」。新增訂閱選單中尚未支援的類型（X、Facebook）是 `src/transport/web/adding/add-menu.ts` 的資料，以相同 ID 宣告的類型會取代它的位置。registry 沒有的來源類型留下的文件、工作與訂閱照原樣保存，核心不對它們動作。

每個程序對每個請求群組有一條請求通道（`PacingGate`），群組內的請求都經過它：同一時間只有一個請求，相鄰請求間依 plugin 宣告隨機等待，讓取用節奏接近一般使用者、不形成固定規律。宣告冷卻的群組被限制連線時整條通道冷卻（5 分鐘起、連續限制加倍、上限 60 分鐘，2 小時沒有再被限制就從頭算），冷卻狀態存於 profile 的 `<群組>-pacing.json`，其他群組不受影響；冷卻與等待的規則見 [收集流程](collection-flow.md#冷卻)。YouTube plugin 的群組是 `youtube`，所有 yt-dlp 請求都經過它，相鄰請求間等待 4–12 秒，會冷卻；RSS 的群組是 `rss`、網頁的群組是 `web`，都等待 1–3 秒，不冷卻。YouTube 字幕選擇只採原文軌道：人工字幕優先；自動字幕以 yt-dlp 實際下載的格式判斷是否為翻譯，同一語言優先 `-orig` 軌道。

## Runtime binary 與資料

搜尋採 Meilisearch 官方 release binary（版本、asset URL、bytes 與 SHA-256 釘在 `src/domain/search/meilisearch-runtime-pins.json`），由程式管理獨立子程序，監聽 loopback 上隨機分配的 port 並使用隨機 key。App 啟動引擎前執行 `--version`，與 pin 的版本不同時搜尋維持不可用；binary 本身由下載時的 SHA-256 核對保證，App 執行時不核對 bytes 或簽章。啟動前會結束同一 database 上一次執行被強制結束時留下的引擎：database 旁的 pid 檔記錄引擎的程序編號，在 macOS 上，該程序仍在、且 `ps` 讀到的執行檔名稱與引擎相同時結束它；pid 檔隨後刪除，紀錄讀不懂或程序已不是引擎時只刪 pid 檔。Windows 上 libuv 把子程序放進 job object，App 不論怎麼結束都會帶走引擎，所以只刪 pid 檔。每個 Vault 的 database 路徑帶索引版本，版本規則見 [儲存與搜尋](storage-and-search.md#索引版本)。中文查詢的命中範圍由 App 的搜尋正規化、contiguous fragment 查詢與 COCT 詞庫決定；引擎的分詞影響相關度排序，見 [儲存與搜尋](storage-and-search.md#搜尋投影)。

yt-dlp、Deno 與 Meilisearch 都由 `prepare:runtime` 下載固定版本並核對 SHA-256。Windows 的 Meilisearch 依賴 `vcruntime140.dll`，安裝包附帶 repo 內釘住版本、經 Microsoft 簽章核對的 app-local 副本。終端使用者不需安裝任何 runtime。yt-dlp 採官方資料夾版（執行檔與 `_internal`），放在 runtime 目錄的 `yt-dlp/` 下：單一執行檔版每次執行都要先解壓到新的暫存目錄，系統又會檢查這些新檔案，每次呼叫因此多花數秒。

文件、搜尋與 UI 使用來源無關的文件欄位（文件 ID、來源類型與來源內 ID、publisher、日期），來源專屬資訊放在各自的欄位區塊，例如 YouTube 的字幕語言；篩選以來源類型與 publisher ID 進行，不依賴顯示名稱。

Vault 保存正式文件與可攜設定；搜尋 database 是裝置上的可重建資料。profile、憑證與連線資訊不隨匯出檔交換。格式與恢復責任分別見 [文件格式](document-format.md)、[儲存與搜尋](storage-and-search.md)；原生驗證、CI 與建置方式見 [專案驗證設定](project-validation.md)。
