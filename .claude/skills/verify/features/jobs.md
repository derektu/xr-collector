# 工作頁

以「進行中」「排隊中」「失敗」三區顯示收集與訂閱檢查工作，提供失敗項目的重試與移除，並在側欄顯示待處理徽章。

## Entry points

- 側欄「工作」（`/jobs`）及側欄工作徽章。
- 選單列／系統匣的「工作」項目。

## Sub-features

- `jobs-empty`：沒有進行中、排隊中或失敗工作時的空狀態。
- `jobs-sections`：進行中、排隊中（有順序）、失敗三區與各區數量。
- `jobs-retry`：重試失敗的單篇或新增訂閱工作（離線時停用）。
- `jobs-dismiss`：移除失敗工作（離線時仍可用）。
- `jobs-badge`：側欄徽章只計入進行中與排隊中，不含失敗。
- `jobs-row-text`：每列的標題、副標、進度與重試／失敗原因。

## Gotchas

- 三區只在有內容時渲染；只有失敗工作時側欄不顯示徽章屬正常行為。
- 合成收集速度極快，要穩定截到進行中狀態須設 `youtube.holdCaptures = true` 並等 `instance.held()`，不可靠固定等待。
- 工作頁不輪詢，依事件串流與 `online` 事件重讀（間隔約 1 秒），斷言畫面須用 `waitFor`。
- 失敗區只列每個目標最新的單篇或新增訂閱失敗工作（7 天內且尚未建立文件），訂閱檢查不進失敗區；重試前忘記清掉注入失敗會再次失敗。

## Regression flows

- `subscribe-a-b`：`jobs-sections`、`jobs-empty`、`jobs-badge`
- `youtube-cooldown`：`jobs-row-text`
- `workspace-content`：`jobs-retry`、`jobs-dismiss`、`jobs-badge`
- `rss-rate-limit`：`jobs-sections`
- `live-updates`：`jobs-empty`

## Backlog

- `jobs-badge`：進行中時的非零徽章與點擊進入工作頁。
- `jobs-sections`：可控的排隊中轉進行中、各區數量與順序，以及同一訂閱只佔一列。
- `jobs-retry`：重試後該列從畫面失敗區移除。
- `jobs-dismiss`：離線時移除失敗工作。
