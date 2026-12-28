# 登入電腦時自動啟動

設定頁的裝置層開關，僅安裝版 macOS／Windows App 可設定；開啟後登入電腦會於背景啟動 runtime 與系統匣而不顯示主視窗。

## Entry points

- 側欄「設定」→「啟動與背景執行」→「登入電腦時自動啟動」。
- macOS「系統設定 → 一般 → 登入項目與延伸功能」；Windows「設定 → 應用程式 → 啟動」。

## Sub-features

- `login-startup-setting`：安裝版讀取與切換作業系統登入項目、顯示回饋並記錄事件，回設定頁或重新聚焦時重讀。
- `login-startup-unavailable`：Web 與開發版停用開關，UI 與 Agent API 均拒絕修改。
- `login-startup-background`：由登入項目啟動時背景服務與系統匣可用、主視窗維持隱藏並記錄啟動事件。
- `login-startup-single-instance`：登入自啟形式的第二次啟動維持隱藏；手動第二次啟動顯示原視窗且 runtime 不重啟。
- `login-startup-os-state`：作業系統外部停用優先；macOS 需核准時明確提示；Windows App 搬移後顯示關閉並可重新指向。

## Gotchas

- 開發版與 Web 不是安裝版，不能用來證明作業系統登入項目生效。
- 隔離 profile 不會隔離作業系統登入項目；正向、外部停用與真登入驗證須於 Mac／Windows VM 安裝版執行，且真登入會登出 VM，須先與使用者確認時段。
- macOS ad-hoc 簽章包可能回 `requires-approval` 或 read-back 維持關閉，不可將其誤判為成功。

## Regression flows

- `agent-connection`：`login-startup-setting`、`login-startup-unavailable`（Web 負向與 run-local fixture，不代表真實作業系統註冊）

## Backlog

- `login-startup-os-state`：打包安裝版在 macOS／Windows 驗證外部停用、macOS 核准指引與 Windows 搬移後覆寫。
- `login-startup-background`：VM 打包安裝版真實登出再登入後的背景啟動與隱藏視窗行為。
- `login-startup-single-instance`：登入自啟形式的第二次啟動保持隱藏。
