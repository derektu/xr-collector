# 選單列／系統匣

macOS 選單列與 Windows 系統匣的 XR Collector 圖示，以及主視窗的關閉與結束。關閉視窗只隱藏，收集與 Agent API 照常；選單上方依連線與工作狀態顯示灰字，項目有開啟、立即檢查所有訂閱、自動檢查、工作、記錄、版本與 App 更新（閒置或已是最新時為「檢查 App 更新」，檢查中為「App 更新：正在檢查」，出錯時為「App 更新：錯誤」，有更新時為「App 更新：有新版本／下載中 n%／可安裝／安裝中」，有新版本與可安裝在後面加上目標版本；四個更新步驟的用詞與側欄、設定頁相同，檢查中與錯誤只出現在選單）及結束。Windows 第一次關閉視窗時跳一次「仍在系統匣執行」的提示。

## Sub-features

- `tray-menu`：選單的狀態行（正在檢查或收集／等待重試／排隊中／沒有進行中的工作／下次檢查／自動檢查已關閉；離線時改為「目前沒有網路」加上「N 項工作等待中，恢復後自動接續」、「恢復後自動檢查」或「自動檢查已關閉」）、需處理訂閱子選單、項目順序、「工作」的失敗數、自動檢查的勾選，以及圖示狀態（需處理 `!` 優先於離線 ×，再優先於版本更新提示，再優先於閒置／收集中／自動檢查關閉；離線圖示不疊版本更新角標，tooltip 是「XR Collector・沒有網路」）。未開啟 Vault 時沒有工作與檢查項目，只有開啟、需處理訂閱子選單、版本行、「檢查 App 更新」與結束；完全讀不到狀態時只有開啟與結束。
- `tray-hide`：關閉視窗只隱藏，程序、收集與 Agent API 照常，runtime 不重啟。
- `tray-actions`：從選單立即檢查所有訂閱、切換自動檢查。
- `tray-open`：從選單開啟主視窗、工作頁與記錄頁；Windows 左鍵點圖示開啟視窗；macOS 點 Dock 圖示也叫出視窗（登入自啟時等啟動完成後才會）；頁面不重新載入。
- `tray-hint`：Windows 第一次關閉視窗的提示，每台裝置只出現一次；macOS 不提示。
- `tray-second-launch`：視窗隱藏時手動再啟動一次，叫出原本視窗，runtime instanceId 不變；OS 登入自啟形式的第二次啟動保持隱藏，見 [登入自啟](login-startup.md)。
- `tray-quit`：從選單結束，程序與 Meilisearch 都結束，未完成的工作下次啟動接續。

## How to get to it (user POV)

- macOS：選單列的 XR Collector 圖示，點一下打開選單。⌘Q 也會結束。
- Windows：工作列系統匣（可能收在 ^ 裡）的圖示，右鍵打開選單，左鍵開啟視窗。
- macOS 的 Dock 圖示：點一下叫出隱藏的視窗。
- 主視窗的關閉鈕（macOS 另有 ⌘W）。

## Driving it with verify

Preconditions:

- 原生 Desktop（`launchElectron`），驗證通道由 `launchElectron` 自動開啟（`XR_COLLECTOR_VALIDATION_CONTROL=1`）。
- 需要工作時，用本機的 RSS feed：Electron 用真的 plugin，可以讀任何本機 HTTP 伺服器的 feed（`flows/tray.mjs` 自己在 run 的 feeds port 提供）。

- **讀選單。** `trayMenu(app)` 回傳 `{ icon, updateBadge?, tooltip, items }`；`items` 包含狀態、動作、分隔線，以及 `{ kind: 'submenu', label, items: [{ action, label }] }`。它先重新讀一次 API 再回傳。
- **讀畫出的選單。** `trayShown(app)` 不重讀，回傳 `{ menu, reads, reading }`：`menu` 是目前畫出的選單，`reads` 是選單建立以來讀狀態的次數，`reading` 是有沒有讀取正在進行或等著開始。觀察閒置前先等 `reading` 為 false。
- **點選單。** `clickTray(app, action)` 支援既有 action、版本更新動作，以及需處理列的 `subscription:<notification-id>`。
- **視窗。** `closeWindow(app)` 等於按關閉鈕；`windowState(app)` 回傳 `{ exists, shown, visible, focused, url }`。
- **提示。** `notifications(app)` 回傳這次啟動發出的提示 `[{ id?, title, content }]`；`activateNotification(app, { vaultId, sourceType, subscriptionId })` 走與 OS 點擊相同的導頁。版本更新不發送 OS notification。

- **第二次啟動。** `instance.launchAgain()` 以同一 profile 模擬手動再次開啟，回傳第二個程序的 exit code；視窗顯示且前後 `/api/health` 的 runtime instanceId 相同。此 helper 不模擬 OS 登入啟動。
- **結束。** `clickTray(app, 'quit')` 後 `await instance.exited()`；之後 `instance.relaunch()` 用同一個 profile 再啟動。

## Gotchas

- 背景模式（`hidden: true`）下「顯示視窗」只切換頁面，不真的顯示，`windowState().visible` 一直是 false；App 有沒有顯示或隱藏視窗看 `windowState().shown`。驗證畫面上的視窗（聚焦、最小化還原、實際顯示）要用 `hidden: false`（`flows run --desktop --visible`），會在桌面上跳出視窗；跑之前先提醒使用者，並集中一次跑。
- 更新提示以向上箭頭疊在原有閒置／收集中／自動檢查關閉圖示上，保留原狀態；Mac 使用單色 Template 與 2x 素材，Windows 使用有輪廓的箭頭與 2x 素材。開啟選單或設定不清除更新標記，執行新版後才消失。訂閱需要處理的 attention 圖示與離線圖示都優先於版本更新標記，版本選單仍保留完整狀態。離線圖示在 Mac 是 Template 加 × 角標，Windows 是灰底加 × 角標。
- 選單本身是作業系統畫的，Playwright 截不到；選單內容以 `trayMenu` 斷言，圖示與選單外觀由實機目視確認。
- Windows 的系統匣與提示需要登入的桌面；SSH 的 session 0 沒有系統匣。
- `notifications(app)` 只證明 App 發出了 Windows 關窗提示，不證明畫面上出現。版本更新在所有平台都不送 OS notification。Windows 只為 App 身分與開始選單捷徑相符的程式顯示關窗提示，開發版的 electron.exe 沒有這個捷徑，所以提示是否出現只能用安裝版（`npm run package:win` 的安裝檔）實機目視。
- 選單只在相關的變動事件後讀 API，兩次讀取至少間隔 1 秒，閒置時不讀。`trayMenu` 先讀一次才回傳，證明不了選單會自己更新；要驗證這一點用 `trayShown`。

## Regression flows

- `tray`：斷言 `tray-menu`、`tray-hide`、`tray-actions`、`tray-open`、`tray-hint`、`tray-second-launch`、`tray-quit`。閒置選單的圖示、項目與順序、自動檢查勾選，關閉後隱藏且 Agent API 的 instanceId 不變、隱藏時立即檢查的圖示序列與文件數、自動檢查的切換、經 API 關閉自動檢查與開始檢查時畫出的選單自己更新、閒置 10 秒不讀狀態、工作／記錄／開啟的頁面且沒有重新載入、提示只出現一次（重新啟動後也不再出現）、第二次啟動叫出原視窗、檢查中結束後 Meilisearch 也結束且重啟後接續完成。選單文字在 tests/desktop/electron/tray/tray-menu.test.ts。Desktop 流程，視窗隱藏時以 App 的顯示紀錄判斷；TRAY-D2、TRAY-D5、TRAY-D6、TRAY-D7 以 --visible 再核對畫面上的視窗。
- `notification-clicks`：斷言 `tray-menu`、`tray-open` 的 attention 優先圖示、需處理子選單、點通知顯示隱藏的視窗及訂閱入口；移除最後一筆後清除。Desktop 流程，聚焦與最小化還原以 --visible 驗證。

## Backlog

- `tray-open`：若視窗聚焦列為必要結果，把選單列流程目前只記為 note 的聚焦改成斷言。離線、重試、排隊等純選單狀態留在 `tests/desktop/electron/tray/tray-menu.test.ts`。macOS 點 Dock 叫出視窗（登入自啟時啟動完成前不叫出）沒有流程，規則在 `tests/desktop/electron/window/main-window.test.ts`。
