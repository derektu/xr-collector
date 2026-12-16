# 選單列／系統匣

提供 macOS 選單列與 Windows 系統匣的狀態顯示、快捷動作、圖示角標，以及主視窗關閉隱藏、單一實例與正常結束流程。

## Entry points

- macOS 選單列圖示與 Dock 圖示（⌘W 關閉隱藏、⌘Q 結束）。
- Windows 系統匣圖示（右鍵開選單、左鍵開視窗）。
- 主視窗關閉鈕與再次啟動應用程式。

## Sub-features

- `tray-menu`：狀態行、離線顯示、需處理訂閱子選單、工作失敗數、自動檢查勾選、App 更新階段（含未開啟知識庫時）與圖示優先序。
- `tray-hide`：關閉視窗只隱藏，收集與 Agent API 維持運作且不重啟 runtime。
- `tray-actions`：從選單觸發立即檢查所有訂閱與切換自動檢查。
- `tray-open`：從選單開啟主視窗、工作頁、記錄頁，以及 Windows 左鍵／macOS Dock 喚起原視窗（頁面不重載）。
- `tray-hint`：Windows 首次關閉視窗發送一次系統匣執行提示（macOS 不提示）。
- `tray-second-launch`：視窗隱藏時手動再次啟動喚起原視窗且 runtime 不重啟（登入自啟形式見 [login-startup.md](login-startup.md)）。
- `tray-quit`：從選單結束所有程序，未完成工作於下次啟動接續。

## Gotchas

- 需原生 Desktop（`launchElectron`），自動開啟驗證通道（`XR_COLLECTOR_VALIDATION_CONTROL=1`）；Electron 使用真實 plugin，合成工作可於本機 HTTP feed 提供。
- 隱藏視窗模式下以 `windowState().shown` 判斷顯示／隱藏；驗證實際視窗顯示、聚焦與最小化還原須用 `--visible`（會跳出視窗）。
- `trayMenu(app)` 會先重讀 API，無法證明選單自動更新；驗證選單主動跟隨外部變動與閒置不讀須用 `trayShown(app)`。
- 作業系統原生選單截不到，內容以 `trayMenu` 斷言、外觀由登入桌面目視；Windows SSH session 0 無系統匣，關窗提示實際顯示須用安裝版於登入桌面目視。

## Regression flows

- `tray`：`tray-menu`、`tray-hide`、`tray-actions`、`tray-open`、`tray-hint`、`tray-second-launch`、`tray-quit`（Desktop 隱藏視窗；TRAY-D2／D5／D6／D7 畫面視窗行為另以 --visible 驗證）
- `notification-clicks`：`tray-menu`、`tray-open`（Desktop 隱藏視窗；聚焦與最小化還原須使用 --visible）

## Backlog

- `tray-open`：視窗聚焦升格為硬斷言，以及 macOS 點擊 Dock 喚起視窗流程。
