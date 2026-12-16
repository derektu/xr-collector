# 記錄

依摘要或完整事件檢視收集與系統紀錄，支援同訂閱連續例行檢查合併與群組細節展開。

## Entry points

- 側欄「記錄」（`/activity`），預設為摘要模式，可切換至「完整事件」。
- 記錄摘要列或訂閱詳情「收集紀錄」合併列 →「查看細節」。
- 工作限定網址 `/activity?job=<jobId>`。

## Sub-features

- `activity-summary`：同訂閱連續且結果相同的無新內容／網路錯誤檢查合併顯示，篩選條件保留模式，寫入遺失時顯示警示。
- `activity-detail`：進入群組細節逐次載入與展開原始事件，等級篩選只過濾內部事件並與主頁共用，返回時保留原條件。
- `activity-raw`：顯示逐筆原始事件（`DEBUG`／`INFO`／`WARN`／`ERROR`）、App 內導覽連結、載入更早記錄與工作限定診斷複製。

## Gotchas

- 摘要模式有新事件時重讀第一頁並保留已載入的更早列，翻頁期間新檢查併入某組時次數可能變動；群組細節成員固定在開啟當下。
- 群組細節連結以工作 ID 組成，重啟後仍可開啟；超過 30 天保留期後改顯示已過期。
- Web 測試若攔截 `navigator.clipboard.writeText`，只證明交付文字，不代表真實作業系統剪貼簿。

## Regression flows

- `check-history-summary`：`activity-summary`、`activity-detail`、`activity-raw`

## Backlog

- `activity-detail`：來源與時間有實際資料時的篩選往返，以及逐次展開收合。
- `activity-summary`：已載入更早頁面時刷新保留舊列，以及群組超過保留期的畫面。
