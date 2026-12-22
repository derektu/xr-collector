# 加入本機檔案

離線拖放或多選本機檔案（PDF、Office、CSV、HTML、Markdown、TXT）擷取內容存成文件，支援去重與 Agent 二進位上傳。

## Entry points

- 文件頁右上「新增」→「檔案」（含空清單中央入口）。
- 授權 Agent 透過 `POST /api/files`（`application/octet-stream`）上傳。

## Sub-features

- `file-add-dialog`：多檔選取即時標示不支援或超限檔案並可移除、選存成正式／草稿，有限併發離線擷取、隔離單檔失敗，處理中可取消（中止後續排程與進行中請求，不回滾已完成檔案）。
- `file-open-and-dedup`：完成後直接開啟閱讀頁；相同內容重複加入回報已存在且不覆寫。
- `file-agent-api`：授權 Agent 二進位上傳入庫並進入全文搜尋；無金鑰、Extension 金鑰與非 `application/octet-stream` 請求被拒。

## Gotchas

- 去重依據原始檔案位元組的 SHA-256 前 16 碼，測新建須改變檔案內容；與加入網址共用同頁上次正式／草稿選擇，重整回正式。
- `POST /api/files` 只收 `application/octet-stream` 搭配 `fileName`（必填）與 `status` query，拒收 JSON 路徑。
- Electron 打包後實際透過 `utilityProcess` 隔離執行擷取，`startup.mjs` 的 `STARTUP-07` 在開發版與 Mac／Windows 打包版自動上傳 PDF、DOCX 與 CSV 驗證擷取入庫與搜尋。

## Regression flows

- `file-import`：`file-add-dialog`、`file-open-and-dedup`、`file-agent-api`

## Backlog

- `file-add-dialog`：超過 50 MiB 單檔上限的選取標示與 413 拒絕。
