# Vault 匯出、匯入與切換

在設定頁檢視知識庫位置與篇數，並執行建立新知識庫、開啟既有知識庫、匯出 zip 與合併／取代匯入。

## Entry points

- 側欄「設定」（`/settings`）→ 知識庫區塊（建立、開啟既有、匯入、匯出；Desktop 另有 Finder／檔案總管顯示入口）。

## Sub-features

- `vault-info`：顯示目前知識庫路徑與文件／訂閱數，外部變動即時更新。
- `vault-actions`：操作列排版順序與桌面版 Finder／檔案總管入口。
- `vault-native-dialogs`：Desktop 以原生對話框開啟資料夾、選取匯入檔與指定匯出路徑。
- `vault-export`：匯出知識庫 zip，目標檔已存在時可選擇覆蓋或取消。
- `vault-import-merge`：預覽差異後以較新為準合併（含刪除進垃圾桶、從垃圾桶還原與已清除紀錄）。
- `vault-import-replace`：預覽切換為完全取代並套用，本機多出的文件移進垃圾桶。
- `vault-import-nothing`：無須匯入時直接完成不寫入；本機較新時提供改走完全取代入口。
- `vault-import-partial`：套用到一半失敗時顯示部分套用警示與備份路徑；定位前失敗維持知識庫未變更。
- `vault-create`：建立新知識庫並切換過去，原知識庫保留不動。
- `vault-open-other`：檢查資料夾合法性並切換至另一個既有知識庫。
- `vault-fixed`：固定知識庫位置模式（`--vault fixed`）停用建立與開啟其他知識庫。

## Gotchas

- 匯出、匯入與切換會取得操作鎖並暫停派工，期間知識庫寫入回 `vault_busy`，裝置層設定（登入自啟、Agent 與瀏覽器擴充功能連線）不受影響。
- 匯入預覽完成即釋放操作鎖，之後收集可能改變本機內容，套用時會依當下狀態重新比對，結果筆數未必等於預覽；套用進行中不可取消。
- 匯出 zip 不含垃圾桶內容、保留天數與裝置 profile（登入自啟、Agent 與瀏覽器擴充功能金鑰／設定）。
- 驗證產生的匯出檔與第二個知識庫一律放在 run 目錄內，雙 instance 測試結束時兩個 instance 皆須 `stop`。
- Web 模式沒有 `xrCollectorDesktop` bridge，「顯示位置」類按鈕只在 Desktop 驗證。

## Regression flows

- `vault-actions`：`vault-actions`、`vault-native-dialogs`（Desktop 隱藏視窗，對話框與 shell 使用替身）
- `vault-transfer`：`vault-info`、`vault-actions`、`vault-export`、`vault-import-merge`、`vault-import-replace`、`vault-import-nothing`、`vault-open-other`
- `onboarding`：`vault-create`
- `live-updates`：`vault-info`

## Backlog

- `vault-fixed`：固定位置模式畫面停用與錯誤提示流程。
- `vault-import-partial`：部分套用失敗對話框與備份路徑呈現。
- `vault-import-merge`：同 ID 合併後的確切內文，以及合併造成進垃圾桶與從垃圾桶還原的雙向畫面流程。
- `vault-native-dialogs`：原生對話框取消無副作用與實際完成結果。
