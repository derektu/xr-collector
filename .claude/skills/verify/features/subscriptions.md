# 訂閱與檢查

管理 YouTube 與 RSS 訂閱的新增、狀態追蹤、手動與自動檢查、暫停恢復、詳情設定、連續失敗自動暫停、離線暫停恢復與移除。

## Entry points

- 側欄「訂閱」（`/`）頁首「新增訂閱」或空清單中央入口，支援名稱篩選與類型切換；選單另列尚未支援的 X 帳號與 Facebook 粉專佔位項（開啟尚未支援對話框）。
- 文件頁「新增」→「網址」貼頻道／feed 網址後切換為訂閱。
- 訂閱列表各列進入詳情（`/sources/<type>/<id>`）、暫停／恢復、立即檢查與移除。

## Sub-features

- `sub-add`：新增訂閱（含預設正式／草稿狀態），已訂閱或已暫停頻道顯示對應狀態與恢復入口。
- `sub-status`：列表即時呈現新增中、排隊中、檢查中、下載進度、重試時間、下次檢查、暫停、自動檢查關閉與文件數。
- `sub-check`：頁首「立即檢查」檢查所有啟用訂閱；單列可單獨立即檢查。
- `sub-pause`：單一訂閱的暫停與恢復。
- `sub-auto`：全域自動檢查開關。
- `sub-remove`：移除訂閱（預設保留文件，可改選一併刪除進垃圾桶並支援部分失敗結果；零文件但仍在收集／活動中的訂閱仍顯示保留或刪除選項）。
- `sub-detail`：詳情頁狀態、收集設定（含驗證與套用到所有同類型）、收集紀錄合併列與不存在狀態。
- `sub-failure`：可立即重試的檢查錯誤最多嘗試 3 次（YouTube 限流走冷卻不耗次數），失敗計入連續次數但不進工作頁失敗區；連續失敗 5 次且滿 24 小時自動暫停，恢復即歸零並檢查。
- `sub-offline`：斷網顯示離線橫幅（閱讀頁隱藏）、停用需聯網入口與重試（「檔案」「寫筆記」與有啟用訂閱時的「立即檢查」仍可用，按下立即檢查會由伺服器重新確認連線），恢復連線後自動補檢到期訂閱。

## Gotchas

- 詳情頁收集設定只在開啟時讀取一次，別處（Agent、套用到所有、匯入）修改後須重開詳情才看到新值。
- 剛送出的訂閱先以 pending 列出現、解析完成才換成正式列，選取器須兼顧兩者；自動檢查開關為視覺覆蓋的 checkbox，須用 `force: true` 點擊。
- 右下角浮動提示可能遮住下一次點擊，操作前須等提示消失。
- 斷網只在實際連網請求失敗時被偵測，沒有工作時設 `network: 'offline'` 不會立即顯示橫幅。
- 讓訂閱立即到期可直接將 Vault 訂閱檔的 `nextCheckAt` 改為現在或過去時間，不必重啟；排程只在該訂閱已有進行中或排隊中的檢查時去重。
- 零文件且不在收集中的空訂閱移除確認框沒有保留／刪除文件選項；冷卻期間預覽訂閱會立即失敗屬正常行為。

## Regression flows

- `core-journey`：`sub-add`、`sub-status`、`sub-pause`
- `subscription-remove`：`sub-remove`
- `check-history-summary`：`sub-detail`、`sub-failure`
- `offline-recover`：`sub-status`、`sub-check`、`sub-offline`
- `subscription-failures`：`sub-status`、`sub-failure`
- `youtube-cooldown`：`sub-status`
- `subscribe-a-b`：`sub-add`、`sub-status`
- `workspace-content`：`sub-detail`
- `live-updates`：`sub-status`、`sub-pause`、`sub-detail`、`sub-remove`

## Backlog

- `sub-auto`：Web 畫面切換自動檢查開關時各狀態列的顯示。
- `sub-check`：線上狀態按下「立即檢查」只派工給已啟用訂閱。
- `sub-status`：pending 列、名稱加類型組合篩選，以及頁尾上次／下次檢查時間。
- `sub-remove`：「一併刪除」文件進垃圾桶與空訂閱確認框。
- `sub-add`：新增訂閱選草稿後收集的文件為草稿與頁內沿用選擇。
- `sub-detail`：詳情改預設狀態、設定非法值擋存與「套用到所有」確認流程。
