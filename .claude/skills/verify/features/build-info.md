# 建置資訊

在設定頁與開始使用畫面顯示版本與安裝／開發版種類，完整建置診斷欄位僅保留在裝置 API。

## Entry points

- 側欄「設定」→ 底部「關於 XR Collector」。
- 尚未建立知識庫時，開始使用畫面底部的精簡建置資訊。

## Sub-features

- `build-info-settings`：設定頁顯示版本與版本種類（不露出診斷欄位），讀取失敗可重試。
- `build-info-onboarding`：未選擇知識庫時於開始使用畫面顯示精簡建置資訊。
- `build-info-api`：UI 與授權 Agent 共用同一份唯讀建置身分，知識庫未就緒或鎖定時仍可讀。

## Gotchas

- `development` 由來源建立身分，`sourceDirty: null` 代表未知而非乾淨來源；`packaged` 強制要求合法的 `dist/node/build-info.json` 與平台相符。
- 打包版身分比對（對照 `app.asar` 與產物 manifest）須有對應 commit 的實際安裝產物，Web 不替代打包驗收。
- 未選知識庫時直接開 `/settings` 只顯示無知識庫更新頁，不含建置資訊卡片。

## Regression flows

- `agent-connection`：`build-info-settings`、`build-info-api`

## Backlog

- `build-info-onboarding`：開始使用畫面底部的精簡卡片顯示。
- `build-info-api`：實際打包產物比對 API／DOM 與 `app.asar` 建置資訊。
