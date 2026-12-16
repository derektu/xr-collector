# 外觀主題

在設定頁切換「跟隨系統」「深色」或「淺色」主題並持久保存，並維持按鈕無焦點外框與文字輸入欄 1px 外框規則。

## Entry points

- 側欄「設定」（`/settings`）→「外觀」。

## Sub-features

- `appearance-theme`：「跟隨系統」「深色」「淺色」單選切換與方向鍵／Home／End／Tab 鍵盤操作。
- `appearance-persist`：Web 保存於 `localStorage`，Desktop 經 preload bridge 保存於裝置 `appearance.json`；跟隨系統時隨系統外觀變化。
- `appearance-focus`：按鈕、開關與選單聚焦無外框；文字輸入框與篩選／搜尋容器聚焦有 1px 外框。

## Gotchas

- 驗證篩選欄（`.filter-input`）與搜尋欄（`.search-field`）外框前，須先有至少一筆訂閱與一份文件；空知識庫不渲染這兩個欄位。
- `openPage` 預設使用深色 `colorScheme`；`themed()` 只在「跟隨系統」時影響畫面，改變媒體外觀後須等下一次重繪再讀 `data-theme`。
- 未選知識庫時 `/settings` 不顯示「外觀」卡片。
- Web 與 Desktop 保存位置不同，Desktop 偏好檔持久性須以 Electron 驗證。

## Regression flows

沒有已收錄的流程。

## Backlog

- `appearance-theme`：深淺色切換與鍵盤循環操作。
- `appearance-persist`：Web 重整保留、跟隨系統切換與 Desktop 偏好檔持久性。
- `appearance-focus`：按鈕無外框與文字輸入框／篩選欄／搜尋欄容器外框。
