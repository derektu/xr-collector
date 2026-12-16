# 文件轉換引擎定期驗證工具

本目錄存放用來對本機真實文件語料庫定期回歸驗證 `src/domain/file-extraction` 的腳本與探針設定。語料庫檔案與回歸基準檔不納入版本控制；基準檔與報告輸出於 `.local/doc-engine-verify/`。

## 前置條件

先建置 Node 產物（腳本從 `dist/node/domain/file-extraction/index.js` 載入公開的 `createFileExtractor`），並以環境變數 `DOC_ENGINE_CORPUS_DIR` 或命令列參數 `--corpus <dir>` 指定本機語料庫根目錄：

```bash
npm run build:node
```

## 腳本說明

- `probes.json`：15 支涵蓋 PDF、Office（`.docx`、`.doc`、`.xlsx`、`.xls`、`.pptx`、`.ppt`）與 CSV 的代表性檔案探針，定義最低字元數、表格列數、必含詞彙、禁止出現詞彙與容忍亂碼上限。
- `verify-probes.mjs`：逐一執行 `probes.json` 的全部探針，同時檢查 PDF 頁數是否遭截斷、以及 PDF／Office 輸出是否仍需要行內 HTML 後處理。
  ```bash
  DOC_ENGINE_CORPUS_DIR=/path/to/corpus node scripts/doc-engine-verify/verify-probes.mjs
  node scripts/doc-engine-verify/verify-probes.mjs --corpus /path/to/corpus --json
  ```
- `run-corpus.mjs`：以 per-file 子程序隔離模式掃描語料庫內所有支援格式的檔案，統計耗時分位、子程序 RSS 與各副檔名通過率，並與 `.local/doc-engine-verify/baseline.json` 比對是否出現退化（新增失敗、字數或表格大幅縮水、亂碼增加、子程序崩潰或逾時）。
  ```bash
  DOC_ENGINE_CORPUS_DIR=/path/to/corpus node scripts/doc-engine-verify/run-corpus.mjs
  DOC_ENGINE_CORPUS_DIR=/path/to/corpus node scripts/doc-engine-verify/run-corpus.mjs --update-baseline
  ```
- `run-scheduled-review.mjs`：整合執行 `verify-probes.mjs`、`run-corpus.mjs` 與 npm 套件最新版查詢（`@llamaindex/liteparse`、`@firecrawl/anydoc-wasm`），將 Markdown 報告寫入 `.local/doc-engine-verify/reports/`；加上 `--offline` 可略過 npm 查詢，加上 `--update-baseline` 會在探針與語料全數通過時更新基準檔。
  ```bash
  DOC_ENGINE_CORPUS_DIR=/path/to/corpus node scripts/doc-engine-verify/run-scheduled-review.mjs --offline
  ```
