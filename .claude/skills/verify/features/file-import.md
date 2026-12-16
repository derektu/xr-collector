# 加入本機檔案

使用者在文件頁「新增」→「檔案」開啟加入檔案對話框，拖放或選擇多份本機檔案（PDF、Office、CSV、HTML、Markdown、TXT），選取階段即時標示不支援或超過上限的檔案並可移除；按下「加入」後以有限併發離線擷取內容存成知識庫文件，完成後可直接開啟任一文件的閱讀頁。相同內容重複加入時回報「已存在」且不覆寫既有文件。

## Sub-features

- `file-add-dialog`：文件頁「新增」→「檔案」開啟對話框，選取多檔時即時標示不支援或超過上限的檔案並可移除，以有限併發擷取並顯示每列結果（已加入／失敗＋原因）。
- `file-open-and-dedup`：完成結果頁點「開啟」直接進入該文件閱讀頁；再次加入相同內容的檔案回報「已存在」且不重複建立或覆寫文件。
- `file-agent-api`：已授權 Agent 以 `POST /api/files`（`application/octet-stream`）離線匯入並進入全文搜尋；未授權、Extension 金鑰與非 `application/octet-stream`（含 JSON `{"path":...}`）請求被拒。

## How to get to it (user POV)

- 文件頁右上「新增」（`add-document`）→「檔案」（`add-item-file`）；空知識庫另有相同入口 `add-document-empty`。

## Driving it with verify

Preconditions:

- 基準狀態，可完全離線執行，不需任何外部語料。

- **開對話框。** `add-document-empty`（空庫）或 `add-document` → `add-item-file`：`add-file-dialog` 出現且 `data-phase="empty"`，`add-file-confirm` 停用。
- **選取與標示。** `add-file-input` 以 `setInputFiles` 傳入支援檔案與不支援的 `.odt`：`data-phase` 變為 `selected`，`.odt` 列有 `data-status="invalid"`，點該列的 `add-file-remove` 移除後 `invalid` 列消失。
- **擷取與完成。** 點 `add-file-confirm`，等 `data-phase="done"`：成功列為 `data-status="created"`、損毀檔獨立為 `data-status="failed"` 而不阻擋其他列；完成頁保留單一主按鈕 `add-file-done`（「完成」）。
- **開啟閱讀頁與 Vault 副作用。** 點任一成功列的 `add-file-open` 進入 `/documents/file%3A...` 閱讀頁，`reader-title-input` 有值；run 目錄 `vault/documents/file/<16 碼>.md` 含 `type: File` 與 `source: file`。
- **去重。** 再次開啟「加入檔案」並上傳相同內容的檔案：完成後該列為 `data-status="existing"`，點 `add-file-done` 關閉對話框，`GET /api/documents?sourceType=file` 總數不變。
- **Agent API 與搜尋。** 以 Agent listener 呼叫 `POST /api/files`：無金鑰回 401、Extension 金鑰回 401、帶 Agent 金鑰送 `Content-Type: application/json` 與 `{"path":"..."}` 回 415 且不新增文件；改送 `Content-Type: application/octet-stream` 搭配 `fileName` 與 `status=draft` 回 200 `outcome: "created"`，附有效 `collectedAt`，且 `GET /api/search` 可命中全文。

## Gotchas

- `POST /api/files` 只接受 `Content-Type: application/octet-stream` 搭配 `fileName`（必填）與 `status` query，拒絕所有其他 `Content-Type`。
- 去重依據原始檔案位元組的 SHA-256 前 16 碼；重新測新建時須改變檔案內容。

## Regression flows

- `file-import`：斷言 `file-add-dialog`、`file-open-and-dedup`、`file-agent-api`。以合成多檔驗證選檔標示與移除、有限併發擷取與故障隔離、開啟閱讀頁、重複加入回報已存在，以及 Agent 上傳 API 授權、415 拒收 JSON 路徑與全文檢索。

## Backlog

沒有待補項目。
