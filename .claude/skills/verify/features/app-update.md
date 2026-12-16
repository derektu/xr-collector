# App 更新

跨設定頁、側欄、原生選單列／系統匣與授權 Agent 共用同一份裝置更新狀態，支援手動與定時檢查、驗證下載與明確重啟安裝。

## Entry points

- 側欄更新入口（有更新時出現在「垃圾桶」上方；開發版、無更新或錯誤時不顯示）。
- 側欄「設定」→「關於 XR Collector」→ App 更新（未建立知識庫時直開 `/settings` 亦可用）。
- macOS 選單列／Windows 系統匣的更新項目。
- 授權 Agent 透過裝置更新 API 查詢與操作。

## Sub-features

- `update-discovery`：檢查本平台最新穩定版 feed（缺平台 feed 視為已是最新版），只顯示版本不自動下載。
- `update-auto-check`：打包版啟動 30 秒後與最多每 24 小時（含系統喚醒到期）自動檢查。
- `update-download`：下載顯示進度與可取消，驗證 sha512 吻合才可安裝，失敗顯示短句並允許重試。
- `update-install`：使用者確認後走正常結束流程交給安裝程式，下次啟動依實際版本記為已安裝或未完成。
- `update-agent`：授權 Agent 與畫面共用同一組更新 API（套用僅接受指定版本）。
- `update-no-vault`：尚未建立知識庫時仍可檢查、下載與套用更新。
- `update-navigation`：從側欄或原生選單進入設定時自動捲動到更新面板。

## Gotchas

- Web 流程的 fixture updater 不會真的替換 App，只驗證共用狀態機與 API；原生 A→B 更新須用兩平台獨立驗收身分的打包版（見 [docs/update-source.md](../../../../docs/update-source.md)）。
- 正常關閉視窗不套用更新；所有更新階段皆不發送作業系統通知。
- 已有可安裝版本時開始下載更新的版本，原本可安裝的狀態會立即清除，取消下載後回到可下載狀態。
- macOS 的 Squirrel.Mac／ShipIt 只接受 Developer ID 簽章並公證的包，ad-hoc 包更新會失敗並重開舊版。

## Regression flows

- `app-update`：`update-discovery`、`update-download`、`update-install`、`update-agent`、`update-no-vault`、`update-navigation`（Web 合成 feed，非原生安裝）

## Backlog

- `update-navigation`：錯誤狀態時側欄不顯示更新入口。
- `update-auto-check`：打包版啟動 30 秒後與 24 小時自動檢查。
- `update-download`：已有可安裝版本時改下載更新版本再取消，確認舊版本已清除。
- `update-install`：macOS ARM64（Developer ID 公證包）與 Windows x64 打包版真實 A→B 替換安裝。
