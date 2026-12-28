# 專案驗證設定

XR Collector 怎麼證明一張票做對了：驗收計畫、指令、驗證層級、平台與門檻。實際操作 App 用 [verify skill](../.claude/skills/verify/SKILL.md)，測試目錄與平台 skip 邊界見 [測試說明](../tests/README.md)。

## 驗收計畫與回歸流程

驗收計畫寫在票面。每個 scenario 寫出防什麼、層級（單元、整合／API、Web 畫面、原生 Desktop）、預期結果，行為依平台而不同時寫出平台。需求在開發中改變時，先改票面的計畫，再驗證。

回歸流程是 verify skill 的 `flows/`，[功能地圖](../.claude/skills/verify/features/README.md) 列出每個功能的使用者入口、子功能 ID、驗證陷阱、涵蓋流程與待補缺口。流程只收符合兩個條件的 scenario：是核心使用路徑或壞掉後果嚴重，而且下層測試抓不到。驗收計畫從本票改到的功能查出要跑的流程；功能相關但不跑的寫出原因。票沒有改畫面、但改到畫面依賴的狀態或資料時，照樣跑對應的流程。

**驗證資產維運**：功能地圖不抄寫畫面文案、`data-testid`、流程操作步驟或單元測試檔名，避免隨實作腐壞。維運採三層隨票運作，不另外安排事後大掃除：
1. **隨票更新**：新增或改變使用者入口、子功能、驗證陷阱，或收錄／調整回歸流程時，在同一張票同步更新對應功能檔與總表。改到沒有已收錄流程的功能（例如外觀主題）或流程未涵蓋的子功能時，驗收計畫須明確寫出採用下層測試、一次性驗證或實機目視，不能因流程清單為空而略過驗證。
2. **靜態把關**：`tests/tooling/verify-flows.test.ts` 於每個 PR 檢查功能檔五段結構、原始清單格式、總表與 `Regression flows` 與流程 `covers` 一致、`Backlog` ID 合法且不點名流程，以及不嵌入 `tests/` 路徑。
3. **活體把關**：merge 門檻全跑本機回歸流程，平日 Windows 本機排程與手動雙平台 nightly 執行測試與打包啟動，任一流程失效立即攔截或自動開 nightly issue。

每個測試檔與流程開頭寫出它防什麼：壞掉時使用者、Agent 或開發者會遇到什麼。只防開發者的標明 “Guards the developer, not the user”。

證據放在 `.local/ticket-artifacts/<issue>/`，不進 git，也不上傳 PR；畫面改版後只留最新一份。

## 自動檢查

`npm run verify`：lint、單元、HTTP 與檔案系統整合測試（含真實搜尋索引的案例）、typecheck、build。改到 verify skill 的 `scripts/` 或 `tests/` 時另跑 `npm run test:verify-skill`。執行時不接 `| tee`，或先 `set -o pipefail`，保留 exit code。

**時間上限**：`npm run verify`（`scripts/verify.mjs`）的每個步驟，以及 verify skill 的 `flows run` 整體，各有時間上限，步驟順序與數字都在 `scripts/lib/time-limits.mjs`。上限依 Mac 上的實際耗時留足餘裕，只有卡住的執行會碰到。每個步驟與 `flows run` 都在自己的程序群組裡執行；超過上限，或外層程序收到 SIGINT、SIGTERM、SIGHUP 時，印出步驟名稱與仍在執行的程序，結束整個群組，以失敗結束（超時為 1，訊號為 128 加訊號編號）。`flows run` 另外停掉該次啟動的每個 run（server 與 Electron 各自帶頭一個群組），並印出還在跑的流程。在 Mac 上，步驟正常結束時群組裡若還有程序，一併結束並印出警告，步驟的 exit code 不變。Windows 沒有程序群組，以 `taskkill /T` 結束程序樹，訊息只列出根程序，也不檢查結束後留下的程序。

已知限制：
- 自行脫離群組的程序（例如測試以 detached 啟動的子程序）不在收拾範圍內，要由啟動它的程式自己結束。
- 外層程序（`scripts/verify.mjs` 或 `flows run` 的 supervisor）本身被 SIGKILL 時無法收拾；連同子孫程序一起結束的呼叫端不受影響。
- Desktop 流程在 `electron.launch` 之後、記下 App 的 PID 之前卡在同步迴圈時，supervisor 找不到那個 Electron，在 Mac 上會留下來。

只改 Markdown 的修改不跑 `npm run verify`，只確認連結有效與呈現正確；CI 照常執行，但略過 `Verify (Linux)`，GitHub 把略過的 job 視為通過。`skills/xr-collector-agent/SKILL.md`、`.claude/skills/verify/features/*.md` 與 `docs/code-guidelines.md` 例外：測試會讀它們，改動時照常跑 `npm run verify`，CI 也執行 `Verify (Linux)`（純改這幾份 Markdown 時本機不需另跑全部 E2E 回歸流程）。CI 依 `scripts/ci/code-change.mjs` 判斷改動是否只有 Markdown。同一次修改含有其他檔案時照常跑。

**測試的等待**：可直接等的 promise 就等它，其餘經 `tests/support/wait.ts` 的共用 helper 輪詢，上限統一 10 秒。Vitest 的 `testTimeout` 與 `hookTimeout` 統一 30 秒。由什麼強制見 [程式規範](code-guidelines.md#時間與非同步)。證明「某件事沒有發生」時，等產品排在那件事之後的步驟，再斷言；要證明某個狀態在一段時間內不變時，觀察窗寫成具名的取樣並註明為什麼需要。審查新測試時，把被測那段程式拿掉，測試必須失敗。發現新的不穩定寫法且界線明確時，補進 lint 或 `tests/tooling/test-waits.test.ts`，並在錯誤訊息寫出該怎麼改。

## 驗證層級

Electron 載入的是同一套 HTTP 畫面與 API，多數產品行為不依賴桌面殼層，所以畫面驗證以 Web 模式為主，原生 Desktop 只花在瀏覽器無法證明的部分：

| 層級 | 內容 |
| --- | --- |
| 自動檢查 | `npm run verify` |
| Web 畫面 | verify skill 的 Web 模式（Mac 與 Windows）：隔離的 instance 與 headless Playwright |
| 原生 Desktop | verify skill 的 Electron 背景模式，Mac 與 Windows 用同一支流程腳本 |

依賴 Electron 或平台能力的 scenario 才用原生 Desktop：原生對話框、preload bridge、路徑與權限、程序生命週期、視窗行為、Tray／選單列、登入自啟、安裝與更新。其餘以 Web 畫面截圖作證據，截圖說明標示為 Web 模式；Web 畫面證據不替代原生 UI 證據。

**背景模式**：原生 Desktop 驗收預設設定 `XR_COLLECTOR_VALIDATION_HIDDEN=1`（`launchElectron` 的預設），視窗不顯示、不搶焦點，macOS 的 Dock 圖示從程式啟動就隱藏，Playwright 照常操作與截圖，開發者可以同時在同一台機器上工作。視窗大小由 `XR_COLLECTOR_VALIDATION_WINDOW_SIZE` 指定，格式為 `<寬>x<高>`（例如 `1440x900`），未設定或格式不符時為 1240×820；`launchElectron` 以 `size` 參數設定，預設 `1280x900`。會開原生對話框的 scenario 以 `stubDialogs` 替換回應；這證明 App 對對話框參數與結果的處理，不證明對話框本身。未打包的開發版僅在設定環境變數時開啟驗證控制通道，供 Tray、視窗與通知等驗證查詢與觸發；打包版無論環境變數為何一律關閉，細節見 [原生 Desktop、打包版與 Windows](../.claude/skills/verify/reference/desktop.md)。

驗證視窗、聚焦、Dock、Tray／選單列本身、原生對話框本身或作業系統畫面時，關閉背景模式。這會跳出視窗，所以先取得使用者同意，並把這類 scenario 集中一次跑完；除錯先在背景模式或單元測試完成。只有正確與否取決於作業系統畫面的項目，才在驗收計畫標為實機目視，數量盡量少。

## 平台

| 功能影響 | 驗收平台 |
| --- | --- |
| 平台無關的 UI 與業務邏輯 | Mac |
| Mac 專屬 | Mac |
| Windows 專屬 | Windows |
| 平台相依，或影響不確定 | Mac 與 Windows |

路徑、檔案權限與 rename、程序與 lock、隨附 runtime、Electron、簽章、打包與更新屬於平台相依。某個平台跑得慢不是不跑的理由，要查出慢的原因。

`scripts/ci/code-change.mjs` 依兩類訊號辨識需要 Windows 實機驗證的改動：固定邊界（`src/desktop/`、`scripts/`、`.claude/skills/verify/` 與套件／打包設定，排除純說明文字檔）以及 `src/` 內實際引用 Node 作業系統模組（`node:fs`、`node:fs/promises`、`node:child_process`、`node:sqlite`、`node:worker_threads`、`node:os`）或 `process.platform` 的檔案。`npm run verify` 在全部步驟通過後掃描相對 `origin/main` 與工作樹的改動，命中時於終端印出 `[cross-platform]` 提醒與命中檔案清單（不改變 exit code）；CI 的 `Classify changes` job 同步輸出 `cross_platform=true|false`，命中時將提醒與檔案清單寫入 Job Summary。自動偵測僅為提醒機制，是否需要雙平台驗證仍以上表「平台」判準為準。

開發主力是 Mac，Windows 由 VM 或另一台機器補驗。需要 Windows 而那台機器無法使用時（例如 VM 沒開），暫停並通知使用者，由使用者決定補驗，或只完成 Mac 並把 Windows 標為待補；不自行啟動或關閉 VM。

### 另一個平台的完整驗證

改動平台相依時，交付前在另一個平台跑完整 `npm run verify`；每個發布候選前兩平台都跑。另一個平台以 Git checkout 受驗的 commit，換行才會與該平台的 Git 設定一致，不用檔案同步代替，也不放未提交修改。準備步驟：`npm ci`，再安裝該平台釘住的 runtime（Mac 是 `npm run download:runtime`，Windows 是 `npm run download:runtime:win`）。只在一個平台成立的行為以平台條件 skip，不用 mock 冒充另一個平台通過。

Windows 上的完整測試正常需要 55～70 秒，Mac 約 5 秒（整套 `npm run verify` 在 Mac 約 10 秒）；VM 剛開機或病毒碼更新後約半小時內會慢 2～4 倍。逾時與 teardown error 照失敗處理。

### Windows 的原生 Desktop 驗收

與 Mac 用同一支流程腳本與同一套證據格式；Web 模式與原生 Desktop 都能在 Windows 執行。受測程式是開發版 Electron，或 `npm run package:win` 留在 `release/win-unpacked/` 的 `XR Collector.exe`（`launchElectron({ app })`、`--app`）。受測的 checkout 先執行 `npm ci`、`npm run download:runtime:win` 與 `npm run build`：

```powershell
node .claude\skills\verify\scripts\startup.mjs --evidence <證據目錄>
node .claude\skills\verify\scripts\startup.mjs --app "release\win-unpacked\XR Collector.exe" --evidence <證據目錄>
```

流程腳本與 startup 都是一個指令跑完、不需要互動，結果以 exit code 表示。證據取回 Mac 後，以 `check` 確認兩個平台的結果完整且對應受驗的 commit：

```sh
node .claude/skills/verify/scripts/verify.mjs check --platform darwin --platform win32 <mac 證據目錄> <windows 證據目錄>
```

SSH 登入的 Windows session 0 可以完成開發版與打包版的背景模式驗證，螢幕是 1024x768；需要使用者桌面的能力（聚焦、系統匣、通知、原生對話框本身）在那裡無法驗證，改在登入的桌面執行。Windows ARM VM 以 x64 Node 模擬執行時，`results.json` 的 `environment` 如實標示 ARM64 host 與 x64 process。

## 真實資料

合成資料只替代 yt-dlp 與網路上的 feed，看不到限流、實際的字幕軌道、頻道辨識的耗時與真實 feed 的格式差異。改到收集、字幕選軌、頻道或網址辨識、feed 讀取的票，交付前至少以 `--data real` 執行一次相關 scenario，或執行 verify skill 的真實資料 smoke。網路或限流使 scenario 無法完成時記為 blocked。

## 門檻

**merge 門檻**分兩部分，都通過才 merge：

- **CI**：Ubuntu 上的一個 job（`Verify (Linux)`），執行 `npm ci`、`npm run verify`，改到 verify skill 的 `scripts/` 或 `tests/` 時加跑 `npm run test:verify-skill`。main 的分支保護只接受以最新 main 為基礎的 PR，admin 也一樣，所以落後 main 的 PR 要 rebase，讓 CI 在新的組合上重跑才能 merge。GitHub 只在有必須通過的檢查時執行這條規則，main 指定的是 `Classify changes`：它在 Ubuntu 上幾秒跑完。`Verify (Linux)` 沒通過時 GitHub 不會擋下 merge，merge 前自行確認它的結果。
- **本機全部回歸流程**：rebase 到最新 main 之後、merge 之前，在受驗的 checkout 跑全部已收錄流程（Web 與 Desktop，Desktop 為背景模式，不跳視窗）。在 Mac 上約 2.5 分鐘。跨功能的版面互動（改 A 的版面蓋到 B 的按鈕）按功能挑流程時最容易漏，所以 merge 前不挑、全跑。

```sh
node .claude/skills/verify/scripts/verify.mjs flows run --jobs 3 --issue <issue> --label merge
```

開發中的快速回合依功能地圖挑相關的流程跑。只改 Markdown 的修改不跑這兩部分。

**nightly 與發布前**：平日排程的 Windows nightly 由本機 Windows 主機執行 `scripts/ci/run-local-nightly.mjs`；GitHub 上的 `.github/workflows/nightly.yml` 採手動觸發（`workflow_dispatch`），可在任何分支與發布候選的 commit 執行雙平台完整驗證，勾選 `report` 時把結果寫進 issue。

本機排程 Windows nightly（`scripts/ci/run-local-nightly.mjs`）執行於專用的乾淨 checkout（工作樹有未提交變更時拒絕執行，並以 `.local/nightly.lock` 防止同一目錄重疊執行）。未傳 `--work-dir` 時由腳本自身路徑自動推導工作目錄；腳本單向同步至 `origin/main`（同一個 commit 已成功回報過時略過，傳 `--force` 可強制重跑），同步後核對 Node 主版本與 `.nvmrc` 一致，依序執行 `Sync repository`、`Install dependencies and runtimes`、`Verify (win32-x64)`（`PBT_RANDOM=1`、`PBT_RUNS=500`）、`Verify skill tests`、`Startup (dev)`、`Web flows`（`--web --jobs 3`）、`Desktop flows`（`--desktop`）與 `Package and startup`（`npm run package:win`＋打包版 `startup`）。執行紀錄與階段摘要存於 `.local/nightly-logs/<時間戳>.log` 與 `.local/nightly-logs/<時間戳>/jobs.json`，流程證據留存於 `.local/nightly-logs/<時間戳>/evidence/`，已驗證 commit 記於 `.local/nightly-state.json`，超過 14 天的舊紀錄與證據會自動清理；結束後依工作目錄路徑邊界清理殘留子程序，並經 `scripts/ci/nightly-report.mjs`（`JOBS_FILE` 模式）回報結果。本機模式貼上公開 GitHub issue 的內容僅包含階段名稱、結果、耗時、失敗流程名與檢查項 ID 及相對路徑，原始錯誤訊息留在本機 log。

本機排程主機設定方式：
- **一次性前置**：建立專用的乾淨 checkout；安裝與 `.nvmrc` 同主版本的 Windows x64 Node；以具備 `repo` 與 `project` 權限的帳號執行 `gh auth login -h github.com --scopes repo,project --insecure-storage`（讓非互動排程器可讀取 `gh` 認證）；安裝專案鎖定的 Playwright Chromium（`node node_modules/playwright/cli.js install chromium`）。
- **Windows 工作排程器**：設定週一至週五 08:00 執行 `node.exe <WorkDir>\scripts\ci\run-local-nightly.mjs`（以已登入 `gh` 的本機帳號執行，排程設定選「若工作已在執行，不要啟動新的執行個體」）。若環境需要內部 npm 鏡像站或指定快取目錄，由排程參數 `--npm-registry <url>` 與 `--npm-cache <dir>` 注入，不寫入 repo 檔案；手動排查時可加 `--force` 強制重跑、`--skip-report` 略過開票與狀態推進，或 `--branch <分支>` 驗證特定分支。

GitHub Actions 手動觸發的 `.github/workflows/nightly.yml` 涵蓋雙平台：

| Job | 內容 |
| --- | --- |
| Verify | Mac 與 Windows：`npm run verify`（`PBT_RANDOM=1`、`PBT_RUNS=500`）與 `npm run test:verify-skill` |
| Startup and Desktop flows | Mac 與 Windows：開發版的 startup 檢查與 `flows run --desktop` |
| Web flows | Mac：`flows run --web --jobs 3` |
| Package and startup | Mac 與 Windows：未簽章測試包，再以 `startup --app` 檢查打包版 |

GitHub Actions 上需要 yt-dlp 與 Deno 的 job（Desktop 流程與打包）經由 `.github/actions/pinned-runtimes` 準備 runtime。它先從 Actions cache 還原 runtime cache，cache key 包含平台、準備指令，以及 runtime pins 檔與 runtime cache 相關腳本的 hash。命中時不連 GitHub Releases；沒命中時照常下載，準備完成後立即存回 cache，後面的測試失敗也不影響這一份 cache。

GitHub Windows runner 在 job 開始時把 workspace 與 TEMP 加進 Defender 排除；開發者與排程主機不改 Defender。GitHub Actions 每次 run 的 `results.json`、截圖與 server log 上傳成 artifact，保存 14 天。

失敗時，`scripts/ci/nightly-report.mjs` 在帶 `nightly` label 的 open issue 留言並檢查該票是否已加入看板（缺漏時自動補掛為 `Todo`，已有狀態則保留不動），沒有 open issue 就開一張並加入看板 `Todo`（GitHub Actions 使用 repo secret `NIGHTLY_PROJECT_TOKEN`；本機排程模式可使用已授權 `repo` 與 `project` scope 的 `gh` 登入狀態）。nightly issue 排在所有新功能之前；修正照一般的票交付，PR 寫 `Closes #<nightly issue>`，merge 後透過本機排程重跑或手動觸發 `nightly.yml` 並勾選 `report` 確認通過。

## 打包與簽章

交付平台固定為 Mac arm64 與 Windows x64，各在自己的建置機建置；步驟見 [建置、測試與發布](building.md)。每次 Developer ID 建置都要送 Apple 公證兩次並等結果，成本高，所以：

- 開發與反覆驗收，包括功能、Windows 的更新流程 A→B 與兩平台安裝 smoke，一律用 Mac ad-hoc 包與 Windows 未簽署包。Squirrel.Mac 拒絕 ad-hoc 包的更新，所以 Mac 的更新流程 A→B 用驗收身分的 Developer ID 包（[更新來源](update-source.md#驗收身分)），只在改動更新流程本身的票與發布前執行。
- Developer ID 簽章與公證只用於最終發布候選：其他驗收全部通過、使用者確認要建置發布候選之後才執行。
- 發布候選建置後需要改程式時，修正先以 ad-hoc／未簽署包驗收，確認後再重建正式候選。
- 修改簽章、公證或打包流程本身的票，以一次 Developer ID 實跑驗證該流程。

打包的自動檢查不取代 clean browser download、Finder 安裝與首次開啟的實機驗收。發布步驟見 [Release 發布手冊](release-runbook.md)。
