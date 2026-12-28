# 訂閱自動暫停通知

訂閱連續檢查失敗自動暫停時於桌面發送一次系統通知，並在選單列／系統匣標示需處理項目；通知偏好屬裝置資料，不隨知識庫匯出。

## Entry points

- 系統通知點擊直接開啟並導向該訂閱詳情。
- 選單列／系統匣的「需要處理的訂閱（N）」子選單與 `!` 圖示。

## Sub-features

- `notification-settings`：設定頁無通知開關；裝置層內部開關預設開啟，停用只抑制系統通知，不影響自動暫停、選單與圖示。
- `notification-events`：自動暫停當下發送一次通知，正常重啟不重複發送。
- `notification-actionable`：目前知識庫所有自動暫停訂閱列為需處理（含開啟既有知識庫或從匯出檔建立新知識庫時已存在者；既有知識庫合併／取代匯入只保留本機原有者），恢復或移除後消失。
- `notification-click`：點擊通知顯示、還原、聚焦原視窗並導向訂閱詳情；跨知識庫不切換，已移除訂閱顯示不存在。
- `notification-native`：macOS／Windows 真實系統通知顯示、Windows 重啟後點擊、深淺色與作業系統權限阻擋。

## Gotchas

- `notifications(app)` 僅證明 App 交給作業系統發送，不證明螢幕實際顯示；真通知外觀須於登入桌面目視。
- macOS 上 Electron 通知點擊只送回建立該通知的程序（重啟後點擊僅喚起前景）；Windows toast 可在重啟後繼續導頁。
- 視窗聚焦與最小化還原須使用 `--visible`（會跳出視窗）；一般回歸以隱藏視窗驗證 App 顯示紀錄。

## Regression flows

- `agent-connection`：`notification-settings`
- `notification-clicks`：`notification-events`、`notification-actionable`、`notification-click`（Desktop 隱藏視窗；NCLICK-D1 的聚焦與最小化還原須使用 --visible）

## Backlog

- `notification-actionable`：恢復訂閱後從需處理清單消失。
- `notification-click`：跨知識庫通知顯示的拒絕切換提示文字。
- `notification-native`：macOS／Windows 打包版登入桌面目視真實系統通知與 Windows 重啟後點擊。
