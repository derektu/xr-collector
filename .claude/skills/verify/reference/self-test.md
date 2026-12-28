# 自我測試

本 skill 的機制只留防止「說通過，其實沒驗」的部分，自測也只測這些：

- **`.claude/skills/verify/tests/`**（`npm run test:verify-skill`）：recorder 的判定（沒有 check 的 scenario、沒有 scenario 的 run、收尾出錯或頁面有未捕捉例外的 run 都不算通過）、啟動失敗也寫出失敗的 `results.json`、並行池（不超過上限、Desktop 流程獨自跑、一支失敗不影響其他）、`check` 的比對與完整性、每次 run 的新證據資料夾與 `--evidence` 必須是空的、slot 範圍與 lock 的接手、`stop` 只結束 run 自己的程序群組並拒絕不帶 marker 的 PID、`flows run` 超過上限時結束流程程序與它啟動的 run、`state` 依格式讀取不寫入、機密遮蔽、停止的 run 不讀 API、文件分頁、訂閱狀態序列與工作頁分區判定（`status-sequence.test.ts`），以及開發版 Electron 的 build 比原始碼舊與打包版架構不符時拒絕啟動。不在 `npm test` 裡；CI 的 `Verify (Linux)` 只在改動碰到 `.claude/skills/verify/scripts/`、`.claude/skills/verify/flows/` 或這個資料夾時跑它。改 `scripts/` 或 `flows/` 時在本機也跑一次，並以 `flows run core-journey` 跑一次整條串起來的流程。在 Windows 執行：`npm run test:verify-skill`。
- **`tests/tooling/verify-flows.test.ts`**（在 `npm test` 裡）：動態找出每一支流程，檢查功能地圖每個功能檔的五段結構（`Entry points`、`Sub-features`、`Gotchas`、`Regression flows`、`Backlog`）與原始清單格式、總表連結無重複且與 `Regression flows` 和流程的 `covers` 一致、`Sub-features` 無重複 ID、`Backlog` 只引用已定義子功能且說明文字不點名已收錄流程，以及功能檔不嵌入 `tests/` 路徑。改流程或功能地圖（含單獨修改 `.claude/skills/verify/features/*.md`）都會影響 E2E 會跑哪些流程，所以每個 PR 都跑。
- **startup**（`scripts/startup.mjs`，見 [Desktop](desktop.md#打包版)）：改 `lib/electron.mjs`、`lib/target.mjs`、`lib/platform.mjs` 或 `stop` 時，兩個平台的開發版與打包版各跑一次；平日 Windows 本機排程與手動雙平台 nightly 都會執行（見 [專案驗證設定的門檻](../../../../docs/project-validation.md#門檻)）。
