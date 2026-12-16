# AI 助理連線

提供本機 Agent listener 的狀態、Skill 下載、連線資料複製與連線埠／金鑰設定；設定屬於裝置 profile，不進入知識庫匯出。

## Entry points

- 側欄「設定」→「AI 助理連線」。
- 尚未建立知識庫時，開始使用畫面（`onboarding-home`）標題旁的「AI 助理連線」。

## Sub-features

- `agent-connection-summary`：顯示可連線狀態與目前 active URL。
- `agent-connection-help`：標題旁連線步驟說明（支援 hover、點擊固定與鍵盤操作）。
- `agent-connection-export`：下載含 `SKILL.md` 與 `connection.json` 的 zip，以及複製目前 active 連線資料；listener 不可用時下載、複製與重設金鑰皆停用。
- `agent-connection-settings`：自動／固定連線埠儲存後於下次啟動套用；重設金鑰立即使舊金鑰失效且不重啟 listener。

## Gotchas

- URL 與金鑰屬機密資料，證據與截圖不可記錄或露出 token。
- Web 流程替換 `navigator.clipboard.writeText` 只驗證交付文字；真實系統剪貼簿另以原生 Desktop 驗證。
- 以 `vault: 'none'` 啟動可同時覆蓋開始使用畫面的面板；改埠生效或重設金鑰後既有連線資料過期，重啟驗證須重新讀取連線資料，固定埠實際 bind 與降級需重啟或以原生 Desktop 驗證。

## Regression flows

- `agent-connection`：`agent-connection-summary`、`agent-connection-help`、`agent-connection-export`、`agent-connection-settings`

## Backlog

- `agent-connection-help`：開始使用畫面面板內三個按鈕的實際操作，以及設定頁卡片順序與 hover／焦點觸發。
- `agent-connection-summary`：listener 不可用時的顯示與停用狀態。
- `agent-connection-settings`：修改固定埠後重啟驗證生效結果。
