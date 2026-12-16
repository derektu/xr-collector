# 開始使用

尚未選擇知識庫或原知識庫無法開啟時顯示開始使用畫面，提供建立新知識庫、開啟既有知識庫與從匯出檔建立三個入口。

## Entry points

- 初次啟動 App 或原知識庫搬移／刪除後重開時自動顯示（非 `/settings` 路由）。
- 首頁三入口：「建立」「開啟」「選擇檔案」（另含「AI 助理連線」與底部精簡建置資訊）。

## Sub-features

- `onboarding-home`：首頁三入口、AI 助理連線入口與滿版高度背景。
- `onboarding-create`：名稱與位置表單、跨平台名稱驗證與同名衝突預覽，建立後進入 App。
- `onboarding-open`：開啟既有知識庫；選到一般資料夾顯示錯誤並留在首頁，取消無錯誤。
- `onboarding-missing`：原知識庫無法開啟時於卡片上方顯示原因與原路徑。
- `onboarding-from-export`：讀取匯出 zip 顯示摘要與預設名稱，建立並匯入後進入 App。
- `onboarding-agent-setup`：停留於開始使用畫面時，外部透過設定 API 建立知識庫（或送出遇已就緒）無須重整即進入 App。
- `onboarding-native-pickers`：Desktop 三個選擇器的標題、確認按鈕、macOS 提示訊息與預設起始路徑（位置從目前值、開啟從文件、檔案從匯出資料夾）。

## Gotchas

- 驗證開始使用須以 `launchWeb({ vault: 'none' })` 啟動；收錄的 Desktop 流程預設為 `vault: 'selected'`，不進入開始使用。
- 知識庫無法開啟時，直接進入 `/settings` 會顯示無知識庫更新頁而非開始使用畫面；測試原知識庫遺失重啟前須先離開 `/settings`。
- 名稱驗證同時套用 macOS 與 Windows 規則（Mac 上同樣拒絕 `:` 等保留字元）；位置下任何同名檔案或資料夾皆算衝突，且不可建在目前知識庫或 profile 內；名稱衝突時建立鈕不停用，按下由伺服器拒絕（與預覽相同原因不另顯示錯誤）。

## Regression flows

- `onboarding`：`onboarding-home`、`onboarding-create`、`onboarding-open`、`onboarding-missing`、`onboarding-from-export`（Web 模式，以輸入路徑代替原生選擇器）

## Backlog

- `onboarding-agent-setup`：外部經 UI 或授權 Agent 呼叫設定 API 後自動進入 App，以及遇已就緒狀態直接進入。
- `onboarding-native-pickers`：Desktop `vault: 'none'` 驗證三個原生選擇器參數與外觀截圖。
