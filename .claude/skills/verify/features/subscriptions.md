# 訂閱與檢查

使用者在訂閱頁訂閱 YouTube 頻道，訂閱立即列出（解析頻道期間為「新增中」、「排隊中」，或在限制連線時顯示「錯誤・HH:MM 重試」），並依序經過「排隊中」「檢查中」「下載中 k/n」，完成後顯示「下次 <時間>」；檢查開始後不再回到排隊中。可手動檢查全部或單一訂閱、暫停、關閉自動檢查、移除（保留或一併刪除文件，刪除的文件進垃圾桶），並在訂閱詳情頁看設定與收集紀錄。收集設定含新文件的預設狀態（正式／草稿）。

## Sub-features

- `sub-add`：頁首或空清單的「新增訂閱」→「YouTube 頻道」→ 貼頻道網址 →「訂閱」。頻道已訂閱時卡片標「已訂閱」並有「查看訂閱」連結；已暫停時卡片標「已暫停」、顯示 `resume-summary`，按鈕為「恢復訂閱」。卡片的收集設定含「預設狀態」正式／草稿，訂閱後收集的文件照這個狀態存。
- `sub-status`：狀態欄的新增中（pending 列）、排隊中、檢查中、下載中 k/n、錯誤・HH:MM 重試、下次 <時間>、錯誤（連續 n 次）・<時間> 重試、錯誤（連續 n 次）（自動檢查關閉時）、已暫停、已暫停・連續失敗 n 次、自動檢查已關閉，以及文件欄的份數。<時間> 今天是「HH:MM」，明天是「明天 HH:MM」，更晚是「MM-DD HH:MM」；「錯誤・HH:MM 重試」一律是 HH:MM。
- `sub-check`：頁首「立即檢查」送出所有已啟用訂閱的檢查（沒有已啟用的訂閱時停用），notice「已開始檢查 n 個訂閱。」；列的「更多動作」→「立即檢查」只檢查該列（暫停中停用），notice「已開始檢查「<標題>」。」。
- `sub-pause`：列上的暫停按鈕；暫停中的列換成文字按鈕「恢復」。
- `sub-auto`：自動檢查開關。
- `sub-remove`：列的「更多動作」→「移除」，預設保留文件，可選一併刪除；刪除的文件進[垃圾桶](documents-reader-search.md)，可還原。
- `sub-detail`：點訂閱名稱或「更多動作」→「查看詳情」進詳情頁：狀態 `detail-status`、頁首暫停／恢復 `detail-toggle` 與「移除」（同一個確認框，完成後回到清單）、重試時的原因 `detail-retry-reason`、文件／最近新增／上次檢查（`detail-last-checked`）／新增時間、收集設定（檢查頻率、時間範圍、數量上限、預設狀態）、下次檢查與收集紀錄（已收集的文件列 `collection-collected` 連到閱讀器；沒有紀錄時為「還沒有收集紀錄。」）。訂閱不存在時顯示 `source-missing`。
- `sub-failure`：列出影片失敗的檢查：檢查內重試時列為「錯誤・HH:MM 重試」，失敗後列為紅色「錯誤（連續 n 次）・<時間> 重試」，詳情頁紅條「最近一次檢查失敗（連續 n 次）：<原因>」；失敗的檢查不進工作頁失敗區。連續失敗 5 次且第一次失敗滿 24 小時自動暫停：列為紅色「已暫停・連續失敗 5 次」，詳情頁紅條「連續失敗 5 次，<時間> 自動暫停：<原因>」；按「恢復」歸零並立即檢查。
- `sub-offline`：沒有網路時頁面上方的「目前沒有網路，恢復後自動檢查。（<時間> 確認）」（今天為 HH:MM，其他日子為 MM-DD HH:MM；閱讀器開著時不顯示），「新增訂閱」、文件頁「新增」選單中需要網路的「網址」（`add-item-url` 的 `aria-disabled` 為 `true`；含空清單的 `add-document-empty`）、工作頁「重試」停用，「寫筆記」照常可用，「立即檢查」保持可按並在仍沒有網路時顯示「目前沒有網路，恢復後再試。」；恢復後訊息消失、到期訂閱檢查一次。

## How to get to it (user POV)

- 側欄「訂閱」（`/`）→ 右上「新增訂閱」。
- 空清單中央另有「新增訂閱」入口；有訂閱時可用類型 chips 與「篩選訂閱」搜尋名稱。
- 文件頁「新增」→「網址」貼頻道網址，按「改為訂閱」。
- 訂閱頁每列：名稱連到 `/sources/youtube/<id>`，右側暫停（或「恢復」）按鈕與「更多動作」選單（查看詳情、立即檢查、移除）。

## Driving it with verify

Preconditions:

- 基準狀態。頻道 A：`https://www.youtube.com/@verify-a`；B：`@verify-b`。

- **訂閱。** `getByTestId('nav-sources')` → `add-subscription` → `add-item-youtube-channel`，`add-url` 填頻道網址，等 `add-confirm` 為「訂閱」且 enabled 後點擊。對話框關閉，留在 `page-sources`。
- **空清單與篩選。** 空清單的 `add-subscription-empty` 開啟同一新增選單。完成訂閱後，`sources-filter` 填名稱，並在 `getByRole('group', { name: '類型' })` 選「全部」「YouTube」或「RSS」；結果不符時顯示 `sources-no-match`，清空名稱及類型恢復清單。
- **狀態變化。** 記錄 `source-row-<channelId>` 內 `subscription-status` 每個不同的值（頁內 MutationObserver，見 `flows/lib/watch.mjs`）。預期依序為「排隊中 → 檢查中 → 下載中 0/5 … 4/5 → 下次 <時間>」，可省略排隊中與檢查中（檢查中只持續約 200 ms，取樣不一定拍到）；開始後不再回到排隊中，k 只增不減。完成後列的文件欄為 5。
- **兩個訂閱同時收集。** A 下載中時訂閱 B：B 開始前顯示「排隊中」，開始後為「檢查中」「下載中 k/3」，兩者輪流擷取時都維持下載中，不回到排隊中。
- **冷卻。** `instance.updateCatalog(c => { c.youtube.rateLimitNext = true; })`，等 `GET /api/pacing` 的 `youtube` 群組 `state === 'cooldown'`；下載中的訂閱轉為「錯誤・HH:MM 重試」（時間是冷卻結束），還沒開始的檢查維持「排隊中」；合成的冷卻持續到流程設 `c.youtube.endCooldown = true`，之後自動繼續並完成。
- **暫停。** `getByRole('button', { name: '暫停 <頻道標題>' })`，狀態變「已暫停」。
- **自動檢查。** `getByTestId('auto-collection-switch').click({ force: true })`；未暫停且沒有連續失敗的列顯示「自動檢查已關閉」，有連續失敗的顯示「錯誤（連續 n 次）」不附重試時間，手動暫停的維持「已暫停」，自動暫停的維持「已暫停・連續失敗 n 次」。再點一次恢復「下次 <時間>」。
- **移除並保留。** `getByRole('button', { name: '<頻道標題> 的更多動作' })` → `getByRole('menuitem', { name: '移除' })`。`confirm-remove` 中 `remove-keep` 預設勾選；點 `confirm-remove-button`。列消失，`GET /api/documents` 仍有該頻道的文件；文件頁 `documents-source` 選項顯示「<標題>・已移除（n）」。
- **移除並刪除。** 同上但勾 `remove-delete`。文件從列表與搜尋消失，記錄頁 `activity-log` 有「已移除「<標題>」，並刪除 n 份文件。」，`vault/.trash/<type>/` 有這 n 份文件。
- **詳情。** `getByRole('link', { name: /<標題>/ })` → `source-detail`。內容含「新增時間」「下次檢查」（`detail-next-check`）。`detail-settings` 內檢查頻率是下拉 `detail-settings-intervalMinutes`，選了立即儲存；時間範圍與數量上限是數字輸入框 `detail-settings-backfillDays`、`detail-settings-backfillMaxItems`，離開欄位或按 Enter 時儲存（`fill` 之後按 Enter）。預設狀態是正式／草稿切換 `detail-settings-documentStatus`（radiogroup，`data-value` 是目前的值，選項以 `[data-value=draft]` 點選），選了立即儲存。儲存後出現 `settings-saved`。不合法的值（超出 1–60 天、1–100 則或不是整數）在欄位下方顯示 `detail-settings-<key>-error`，輸入框 `aria-invalid`，不儲存，`apply-settings`（「套用到所有 <類型>」，例如「套用到所有 YouTube 頻道」）停用。新增訂閱卡片的欄位相同，前綴是 `add-settings-`，不合法時 `add-confirm` 停用；`add-settings-documentStatus` 的初始值是這次開啟頁面後上一次訂閱時的選擇，重新整理頁面後是正式。
- **收集紀錄。** 詳情中的單次檢查是 `collection-check`；連續定時無新內容或網路錯誤達兩次時是 `collection-check-group`，顯示結果、次數與起訖。例如「完成檢查：沒有新影片・12 次」「發生錯誤：網路錯誤・2 次」。恢復後的一次檢查獨立列出，不加「1 次」。合併列「查看細節」進入 [記錄的群組細節](activity.md)，「返回」回到同一訂閱。現有的 `detail-status`／`detail-problem` 仍獨立反映目前狀態。
- **檢查時間。** 訂閱清單頁尾 `check-times` 顯示上次與下次檢查及所屬訂閱；完成後比對上次檢查對應的訂閱名稱與 `lastCheckedAt`，不要把最靠近的文件新增時間當成檢查完成時間。
- **斷網與恢復。** `updateCatalog(c => { c.network = 'offline'; })` 讓合成 YouTube、feed 與 runtime 的網路確認都連不上。下一個連網的收集請求失敗後，`offline-banner` 出現，`GET /api/health` 的 `connectivity.state` 為 `offline`；`add-subscription`、`job-retry` disabled，`add-document` 選單裡的 `add-item-url` 為 `aria-disabled`，title 都是「沒有網路時無法使用」，`add-item-note` 可用；`check-all` 仍可按，按下後 `notice` 為「目前沒有網路，恢復後再試。」。改回 `c.network = 'online'` 後 2 秒內確認成功，訊息消失，記錄有一筆 `collection.resumed`（`pauseReason: offline`），到期的訂閱各檢查一次。
- **列出失敗。** `updateCatalog(c => { c.youtube.failListing = '<channelId>'; })` 後從該列「更多動作」→「立即檢查」。列出以 `network_error` 失敗，檢查內重試 3 次（合成 server 間隔 2 秒、3 秒，約 5 秒；正式版 30 秒、2 分鐘），之後檢查失敗：列為「錯誤（連續 1 次）・<時間> 重試」，`GET /api/subscriptions` 該筆 `checkFailures.count` 為 1，`lastCheckedAt` 等於失敗工作的 `finishedAt`；工作頁失敗區沒有它。
- **自動暫停。** 不必等 24 小時：改 Vault 的 `settings/youtube-channels.json` 中該頻道的 `checkFailures`（`count: 4`、`since` 為 25 小時前），再讓一次檢查失敗，列變為「已暫停・連續失敗 5 次」，記錄有 `subscription.auto_paused`。詳情頁 `detail-toggle`（恢復）清除 `checkFailures` 與 `autoPausedAt` 並立即檢查。

## Gotchas

- 詳情頁的收集設定欄位在開啟頁面時讀一次，之後只隨使用者的修改改變；每次儲存只送上次儲存後改過的欄位。別處（授權 Agent、另一個訂閱的「套用到所有」、匯入 Vault）改了這個訂閱的設定時，開著的詳情頁不跟著變，重新開啟才顯示新值。
- 剛送出的訂閱先以 `pending-row-<jobId>` 出現，解析完頻道才變成 `source-row-<channelId>`；選取時兩者都要涵蓋。
- 合成頻道每次列出等 200 ms、每支影片收集等 `captureDelayMs`（預設 600 ms）。要讓「下載中」持續到拍完，設 `c.youtube.holdCaptures = true` 停住收集，等 `instance.held()` 出現 `capture:<影片 ID>`，拍完改回 `false`。
- 冷卻期間互動式請求（訂閱預覽）立即失敗，新增訂閱的對話框會顯示錯誤；這是產品行為。
- `auto-collection-switch` 是視覺上覆蓋的 checkbox，點擊要 `force: true`。
- 新增 toast（`notice`）會擋住下一個動作，等 `notice` 數量為 0 再繼續。
- 移除時只有已有文件或仍有收集中的訂閱才顯示保留／刪除文件選項；空訂閱的確認框直接提供取消與移除，不應等待不存在的 `remove-keep`。
- 斷網只在收集請求連不上時才被發現：沒有工作在跑時設 `network: 'offline'` 不會出現訊息，要有工作連網（或按「立即檢查」）才會確認。合成模式離線時每 2 秒確認一次，正式版是 30 秒。
- 讓訂閱在流程中到期：改 Vault 的 `settings/youtube-channels.json` 中該頻道的 `nextCheckAt`，服務每次讀檔，不必重啟。時間寫「現在」，不要寫成「現在減幾秒」：到期時間早於該訂閱上一次開始列出來源的時間時，排程會併入那次檢查（即使已經結束），不會派出新的檢查。

## Regression flows

- `core-journey`：斷言 `sub-add`、`sub-status`、`sub-pause`。經畫面訂閱頻道 A，收完後列排定下次檢查且文件數 5；名稱無結果與類型篩選；從列表暫停，API 與列都是已暫停，恢復後檢查完成、列回到排定下次檢查與暫停按鈕。
- `subscription-remove`：斷言 `sub-remove`。RSS 訂閱的移除先取消（列、訂閱與文件不變），確認框預設勾保留並寫出份數，確認後列消失、API 與 Vault 訂閱檔不再訂閱且記下移除，文件在 API、Vault、索引一份不少，沒有文件進垃圾桶。
- `check-history-summary`：斷言 `sub-detail`、`sub-failure`。同一訂閱的定時無新內容、網路錯誤與恢復分組，詳情的群組與摘要 API 相同，恢復後的單次檢查排最前、單獨顯示。
- `offline-recover`：斷言 `sub-status`、`sub-check`、`sub-offline`。A 下載中、B 在斷網期間到期：訊息與 health 的確認時間、停用的按鈕、立即檢查被拒絕、斷網期間沒有派工、失敗與重試、列上從未出現失敗或等待重試；恢復後訊息消失、定時派工一次、B 一個檢查、A 文件數正確。
- `subscription-failures`：斷言 `sub-status`、`sub-failure`。A 的列出失敗：重試期間與失敗後的列狀態與連續次數、API 的連續失敗次數、詳情頁紅條、「上次檢查」與收集紀錄最新一筆都是這次失敗的檢查、失敗的檢查不在工作頁失敗區；第 5 次失敗自動暫停（列、Vault 檔、API、事件、詳情頁）；恢復後歸零並檢查一次。
- `youtube-cooldown`：斷言 `sub-status`。A 下載中時 YouTube 限流：通道冷卻、A 的列與 API 為等冷卻結束的重試、影片帶冷卻的等待且嘗試次數未用掉、冷卻期間送出的單支影片排隊等待；冷卻結束後自動完成，限流、延後與冷卻結束的事件各一次，沒有重試與失敗。
- `subscribe-a-b`：斷言 `sub-add`、`sub-status`。A 經 API 訂閱，A 下載中時經畫面訂閱 B；A、B 的狀態序列、完成後的文件數，以及 Vault、API 與索引的文件一一對應。不斷言 pending-row、頁尾的上次檢查與失敗的檢查。
- `workspace-content`：斷言 `sub-detail`。RSS 訂閱詳情頁的檢查頻率、時間範圍與數量上限儲存後，API 與重新整理後的欄位一致。
- `live-updates`：斷言 `sub-status`、`sub-pause`、`sub-detail`、`sub-remove`。訂閱頁與詳情開著時由 Agent 埠訂閱、暫停、恢復與移除，每一步等畫面顯示的狀態與 API 相同；閒置 10 秒沒有請求；網路中斷期間的變動在恢復連線後顯示；伺服器重啟後未重新載入的畫面跟上。

## Backlog

- `sub-auto`：Web 的自動檢查開關：未暫停的列為「自動檢查已關閉」（有連續失敗的為「錯誤（連續 n 次）」）、手動暫停的維持「已暫停」，自動暫停的維持「已暫停・連續失敗 n 次」，再開回「下次 <時間>」。狀態計算已有 `tests/domain/subscriptions/subscription-service.status.test.ts`，畫面串接待補；選單列的切換見 [tray.md](tray.md)。
- `sub-check`：成功的「立即檢查」：一個啟用、一個暫停的訂閱，只派出啟用者並完成。派工規則已有 `tests/domain/subscriptions/` 與 HTTP 案例，畫面待補一個代表。
- `sub-status`：pending 列、完整名稱與類型組合，以及頁尾 `check-times` 的上次與下次檢查，可併入既有流程補斷言。
- `sub-remove`：「一併刪除」的資料安全代表（文件從列表、搜尋與 Vault 的文件消失、都在垃圾桶，記錄一筆），以及空訂閱的確認框形狀，歸訂閱專項。擷取中移除與部分刪除失敗沿用 `tests/transport/server/routes/subscriptions.lifecycle.test.ts`。
- `sub-add`：新增訂閱卡片「預設狀態」選草稿後收集的文件為草稿、再次開啟沿用上次的選擇；初始值的規則在 `tests/transport/web/adding/add-content.test.ts`，畫面沒有流程。
- `sub-detail`：詳情改預設狀態；設定的非法值、未儲存、`aria-invalid`、新增時禁止送出、「套用到所有」的確認與已暫停訂閱的結果，集中成設定專項；輸入驗證與套用規則已有下層測試，不列入核心。
