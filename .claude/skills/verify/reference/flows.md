# 已收錄流程的細節

## 基準

回歸流程跑兩次，同一支流程：先基準，再本票版本。基準是主 checkout（`/Users/derektu/projects/km/xr-collector`，追蹤 main），從票的 worktree 以 `--checkout` 指定它：

```sh
cd <票的 worktree>
node .local/ticket-artifacts/91/scripts/flow.mjs --checkout /Users/derektu/projects/km/xr-collector --label baseline
node .local/ticket-artifacts/91/scripts/flow.mjs --label ticket
```

流程以 `--checkout` 決定從哪個 checkout import 函式庫：基準從主 checkout 的 skill import，本票版本從票的 worktree 的 skill import，函式庫才與它驅動的 `src/` 一致。靜態 `import` 的路徑是固定的，所以上面的流程用動態 import，並把 `checkout` 明確傳給 `launchWeb`（函式庫的預設是工作目錄所在的 checkout，基準時就會指向票的 worktree）。[examples/collect-video.mjs](../examples/collect-video.mjs) 也是這個寫法。證據位置由工作目錄決定，兩次都寫進票的 worktree，各自是新的資料夾，例如 `91/baseline-2026-11-03T10-00-00/` 與 `91/ticket-2026-11-03T10-02-10/`。主 checkout 要先 `git pull` 到最新的 main，並有自己的 `node_modules`。

## 執行與寫法

- **選取**：名稱、`--web`／`--desktop`、`--feature <功能檔>`（`subscriptions` 或 `subscriptions.md`，選 `covers` 含該檔任一子功能的流程）可以合併使用，結果依流程名排序。`--web` 是 nightly 在 Mac 跑的集合：Desktop 以外的全部流程；nightly 也在兩個平台以 `--desktop` 跑全部 Desktop 流程（視窗隱藏）。`--visible` 只選有 `visibleScenarios` 的 Desktop 流程，以顯示的視窗執行。
- **版本**：收錄流程與函式庫一律來自執行指令的 checkout（票的 worktree），`--checkout` 決定受測的 checkout：它的 `src/`、Web UI 與合成 verification server。
- **證據**：`--label`（預設 `flows`）決定這次執行的新資料夾，規則與 `launch` 相同：`<issue>/<label>-<本地時間>/`。每支流程寫進其中的 `<流程名>/`：`results.json`、截圖與 server.log；`results.json` 另記 `flow`。流程還沒建立 recorder 就失敗（啟動 server 或瀏覽器失敗）時，照樣寫出 `passed: false` 的 `results.json`，沒跑成的流程不會從結果中消失。任一支流程失敗時 exit code 為 1。
- **同時執行**：`--jobs <N>`（預設 1，最多等於 slot 數 10）先依列出順序同時執行最多 N 支非 Desktop 的 Web 流程，每支仍是自己的 instance 與 slot；所有 Web 流程結束後，再逐支獨自執行 Desktop 流程，回傳結果維持原本的流程順序。一支失敗或中途丟出例外不影響其他流程跑完。N 大於 1 時每行 log 以 `[<流程名>]` 開頭。slot 被其他 run 佔滿時，流程等 slot 空出來。結束時印出通過的支數與失敗的流程名。
- **時間上限**：整個 `flows run` 有時間上限，超過時結束還在跑的流程與它們啟動的 server、Electron，exit code 為 1；上限、收拾範圍與已知限制見 [專案驗證設定](../../../../docs/project-validation.md#自動檢查)。
- **核心旅程**：`core-journey` 一次走過訂閱、文件頁新增單支影片、來源篩選與搜尋、閱讀、列表暫停與恢復、閱讀頁刪除確認；`subscription-remove` 是移除訂閱保留文件的資料安全代表。其他流程不重複斷言它們已斷言的操作。
- **內容操作**：`workspace-content` 串接訂閱入口的類型切換、失敗工作重試／移除、RSS 設定、RSS 刪除與最後一頁刪除回退、搜尋不可用、加入網頁文章；從空的合成 instance 執行，文件數足以驗到第二頁。
- **斷言讀什麼**：比對 API 的值與產品元素的 `data-*`（例如狀態的 `data-phase`、文件摘要的 `data-mode`／`data-total`、檢查紀錄的 `data-job`），不比對整句中文；文字與排版規則放在下層的單元測試。外觀（焦點框、置中、背景延伸、tooltip 位置、窄視窗換行）不在流程裡斷言。
- **等畫面換狀態**：等的是只有新狀態才有的標記，通常是讀取那段畫面的元素自己的 `data-phase` 之類屬性，標記與內容由同一次 render 寫入，看到標記時內容也已經是新狀態。前後兩個狀態都有的按鈕或元素不能當訊號，它在畫面換之前就已經成立。
- **流程的形式**：export `name`、`title`、`covers`（涵蓋的功能地圖子功能 ID），與 `run({ instance, page, openPage, record, waitFor, observeFor })`。每支流程各自 launch 一個合成資料的 instance，跑完就 stop。export `desktop = true` 的流程改以 `launchElectron` 啟動受測 checkout 的開發版 Electron，視窗隱藏：`instance` 是 Electron 的 handle（`api()` 經 App 自己的 API），`page` 是主視窗，沒有 `openPage`，`visible` 是視窗是否在畫面上。視窗隱藏時，`windowState()` 的 `shown` 記錄 App 最後一次顯示或隱藏視窗，`shownIn(state, visible)` 以它判斷；視窗在畫面上時，`visible` 也必須一致，否則兩種答案都不成立。需要畫面上視窗的檢查（聚焦、最小化還原）只在 `visible` 時執行，所在 scenario 列進流程的 `visibleScenarios`；`flows run --desktop --visible` 以顯示的視窗跑這些流程，視窗會跳出來，先提醒使用者，並和其他會跳視窗的驗證集中一次跑。`openPage(route)` 另開分頁，console error 一併收集。頁面未捕捉的例外（`pageerror`）讓流程失敗；console error 只記錄。`results.json` 在 server 停止或 App 結束之後才寫，收尾失敗時記為 `cleanupError`，流程不通過。共用的輔助在 `flows/lib/`：`files.mjs` 改 App 擁有的檔案時寫暫存檔再 rename，App 不會讀到寫了一半的檔；`watch.mjs` 在頁內以 MutationObserver 記錄畫面每一次變化（取樣函式只讀 DOM），`status-sequence.mjs` 判斷訂閱狀態序列與工作頁分區，`document-ids.mjs` 從 `instance.state()` 分別讀出 API、Vault、垃圾桶、索引的文件 ID 與已清除紀錄，`requests.mjs` 的 `pageTurn(page)` 等頁面處理完呼叫前已到達的回應（證明晚到的回應沒有改變畫面時，之後再檢查），`recordRequests(page, method, prefix)` 記錄頁面送出的請求，證明取消之類的操作什麼都沒送，`agentClient(instance)` 以 run 自己的金鑰呼叫 Agent 埠；`scripts/lib/drive.mjs` 的 `painted(page)` 等頁面套用目前的樣式、轉場結束後再截圖。合成資料的 run 裡，寫入 run 目錄的 `schedule-trigger` 會立刻觸發一次排程輪詢，輪詢結束後 server 把同一個值寫進 `schedule-trigger.done`，流程等這個值，不用固定時間等輪詢。
- **斷言**：畫面上的狀態讀 DOM 的文字與屬性，資料面讀 `instance.state()` 的 `vault`、`profile`、`index`；截圖只負責版面與視覺。每項斷言寫成 `expect(ok, text, { id, expected, actual })`：`id` 固定，兩次執行以 `id` 集合比對斷言清單；`actual` 寫出實際觀察；失敗時印出 `id`、預期與實際。
- **功能地圖**：每個功能檔的 `Regression flows` 列出涵蓋它的流程與流程斷言的子功能，必須與流程的 `covers` 一致，單元測試會檢查。從票改到的功能查這一節，就知道要跑哪幾支。
