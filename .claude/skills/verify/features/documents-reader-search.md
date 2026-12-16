# 文件、閱讀與搜尋

管理知識庫內所有文件（YouTube 字幕、RSS 文章、網頁文章、本機檔案與筆記）的瀏覽、篩選、全文搜尋、就地編輯、狀態切換、刪除與垃圾桶流程。

## Entry points

- 側欄「文件」（`/documents`）與「垃圾桶」（`/trash`）。
- 列表、訂閱詳情收集紀錄、記錄頁連結或直接開啟 `/documents/<id>` 進入閱讀頁。
- 文件頁「新增」→「寫筆記」開啟 `/documents/new`；設定頁提供搜尋索引狀態／重建與垃圾桶保留天數。

## Sub-features

- `docs-list`：文件列表、總數摘要與每頁 20 份分頁。
- `docs-filter`：來源選單依類型分組（有發布者的類型附「全部」選項與各發布者／已移除訂閱；檔案與筆記各為獨立選項）。
- `docs-search`：全文搜尋、無結果提示、清除搜尋與設定頁索引狀態／重建。
- `docs-search-normalization`：NFKC、大小寫、簡繁字形與空白正規化（地區詞不互換），畫面與標記映回原文。
- `docs-search-fragments`：中文連續片段召回、多詞 AND 與引號連續字面查詢。
- `docs-search-unavailable`：搜尋引擎不可用時保留來源篩選退回瀏覽並提示前往設定。
- `docs-status`：全部／正式／草稿切換、篇數統計與列表／閱讀頁發布與改回草稿。
- `reader-view`：閱讀頁全文、發布者與來源資訊（無發布日只顯示收集日；檔案顯示檔名大小且無外部連結；不存在的 ID 顯示找不到）。
- `reader-edit`：所見即所得編輯與工具列格式、儲存與併發衝突錯誤、捨棄與未儲存離開確認（垃圾桶唯讀）。
- `reader-links`：內文連結平點不開啟、修飾鍵點擊開啟與滑鼠停留顯示網址卡片。
- `note-write`：空白筆記首次存檔才建立檔案，支援存成草稿、發布、捨棄與離線使用。
- `reader-delete`：刪除確認後移入垃圾桶並回原列表。
- `docs-trash`：垃圾桶列表、唯讀閱讀、還原、永久刪除、清空確認、保留天數設定，以及開啟工作區時與每日自動永久清除過期文件（改天數只寫設定）。
- `reader-recollect`：已清除文件中可由 ID 還原網址者（目前僅 YouTube）提供重新收集；RSS、網頁、檔案與筆記不提供。

## Gotchas

- 寫入與更新回應時同步更新索引；刪除後 `GET /api/search` 立即排除，但實體 SQLite 索引與 `indexedDocuments` 非同步收斂，斷言索引與背景收集須用 `waitFor`。
- `state.vault.documents` 包含 `.trash/` 檔案，區分有效文件與垃圾桶須用 `flows/lib/document-ids.mjs`。
- 刪除或已清除的項目會讓後續訂閱檢查略過同一影片；後段驗證需重用時請換影片 ID。
- 編輯區為 Milkdown 非同步掛載的 ProseMirror，須等 `reader-body` 出現後再操作；Mac 移到行尾用 `Meta+ArrowRight`。
- 零文件且知識庫已就緒才是空文件頁（未選知識庫進開始使用）；刪除後返回列表須等摘要與來源選單筆數更新完成再截圖。
- 詞庫檔缺損或資料庫啟動失敗的驗證須使用獨立資源副本，不可改動共用詞庫。

## Regression flows

- `core-journey`：`docs-list`、`docs-filter`、`docs-search`、`reader-view`、`reader-delete`
- `subscription-remove`：`docs-filter`、`reader-view`
- `documents-reader-search`：`docs-list`、`docs-search`、`docs-status`、`reader-delete`、`docs-trash`、`reader-recollect`
- `document-editing`：`reader-edit`、`reader-links`
- `note-writing`：`note-write`
- `workspace-content`：`docs-list`、`docs-filter`、`docs-search`、`docs-search-unavailable`、`reader-view`、`reader-delete`、`reader-recollect`
- `search-normalization`：`docs-search-fragments`、`docs-filter`、`docs-search`
- `live-updates`：`docs-list`、`docs-search`、`reader-view`

## Backlog

- `reader-view`：從訂閱詳情與記錄進入閱讀頁，以及從閱讀頁發布者連結回到訂閱詳情。
- `docs-search`：已索引篇數與知識庫篇數不一致時的重建提示。
- `docs-search-normalization`：正規化、原文標記與外置詞庫／資料庫啟動失敗的獨立 smoke。
- `reader-links`：修飾鍵游標與底線、捲動隱藏網址卡片，以及 Desktop 交由系統瀏覽器開啟。
