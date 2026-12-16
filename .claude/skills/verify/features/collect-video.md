# 收集單支影片

貼上 YouTube 影片網址後於背景擷取字幕存成獨立文件，不建立訂閱。

## Entry points

- 文件頁右上「新增」→「網址」（含空清單中央入口）。
- 訂閱頁「新增訂閱」→「YouTube 頻道」貼上影片網址後按「改為加入一次」。
- 瀏覽器擴充功能送出 YouTube 影片分頁（見 [browser-extension.md](browser-extension.md)）。

## Sub-features

- `collect-add`：經加入網址對話框選正式／草稿並送出背景收集。
- `collect-mismatch`：在訂閱對話框貼影片網址時提示並切換為單篇加入。
- `collect-done`：完成後出現在文件列表與知識庫，不建立訂閱。
- `collect-read`：閱讀頁顯示字幕與原始影片連結。
- `collect-fail`：無法收集時進入工作頁失敗區（見 [jobs.md](jobs.md)）。

## Gotchas

- 合成影片 ID 必須為 11 字元，新增合成資料沿用 `channel()` 格式。
- 同一支影片重複加入會去重並保留原本的正式／草稿狀態，測新建須換影片 ID。
- 驗證「開啟原始影片」交由系統瀏覽器開啟須在 Electron 使用 `recordOpenExternal(app)`。
- 真實資料模式（`--data real`）受 YouTube 限流影響，失敗會進工作頁而非驗證工具問題。

## Regression flows

- `core-journey`：`collect-add`、`collect-done`、`collect-read`
- `workspace-content`：`collect-add`、`collect-mismatch`、`collect-done`、`collect-fail`
- `live-updates`：`collect-add`

## Backlog

- `collect-add`：單篇加入選草稿、同頁沿用上次選擇與重整回正式，以及空知識庫入口完整送出與貼頻道網址切回訂閱。
- `collect-read`：Desktop 經系統瀏覽器開啟原始影片網址。
