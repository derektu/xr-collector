---
name: verify
description: 以使用者的方式操作 XR Collector（local-first 的 YouTube 字幕／RSS／網頁／本機檔案收集桌面 App）並留下證據。Web 模式（Mac 與 Windows）用 headless Playwright 操作隔離的 runtime 與合成資料，需要 Electron 或平台能力時用 Playwright _electron 背景模式（Mac 與 Windows），也能啟動 npm run package:mac 的 .app 與 npm run package:win 的 .exe。驗證票的 scenario、確認畫面或 API 行為、驗證打包版、Windows 驗收、截圖交付、重現使用者回報的問題時使用。
---
# verify：操作 XR Collector 並留證據

驗證層級與證據規則以 [專案驗證設定](../../../docs/project-validation.md) 為準。本 skill 提供兩件事：

- **CLI** `scripts/verify.mjs`：`launch`、`seed`、`snapshot`、`state`、`stop` 負責 instance 的生命週期；`flows` 執行已收錄的回歸流程；`check` 比對證據與目前的程式。
- **函式庫** `scripts/lib/index.mjs`：啟動／接手 instance、`waitFor`、合成資料、經 API 建立前置狀態、headless 頁面、scenario 紀錄與截圖、資料狀態讀取、Electron 啟動與對話框替換。每張票的流程腳本 import 它，只寫該票特有的步驟。

一步一個 CLI 指令適合臨時看一眼；票的驗收寫成一支流程腳本，修改後整條重跑。功能已有收錄的回歸流程時，先跑它（見「已收錄流程」）。

功能地圖在 [features/README.md](features/README.md)，提供各功能的使用者入口、子功能索引、驗證陷阱、已收錄流程對應與待補缺口；畫面元件與操作步驟直接看 `src/` 與 `flows/`。

本檔是日常 Web 驗證要用的部分。其餘按需要讀：

| 需要時 | 讀 |
| --- | --- |
| port、資料、程序、證據的隔離規則；`state` 讀出的資料；同一個 run 重啟；證據內容與 `check` 的比對；`stop` 的細節 | [reference/runs.md](reference/runs.md) |
| 跑基準；收錄流程的選取、同時執行、流程的形式與共用輔助 | [reference/flows.md](reference/flows.md) |
| 合成資料的內容、失敗注入與停住放行；函式庫一覽；CLI 單步操作 | [reference/library.md](reference/library.md) |
| 原生 Desktop（Electron）、打包版、startup、Windows | [reference/desktop.md](reference/desktop.md) |
| 改 skill 自己的 `scripts/` 或 `tests/` | [reference/self-test.md](reference/self-test.md) |

## Launch

Web 模式在 Mac 與 Windows 執行；需要 Electron 或平台能力時用原生 Desktop（見 [reference/desktop.md](reference/desktop.md)）。

前置（每個 checkout 一次，每個 worktree 都要各做一次，`node_modules` 與 `resources/bin` 不共用）：`npm ci`；`npm run download:runtime`（真實資料與 Electron 用的 yt-dlp 資料夾版與 Deno；Windows 是 `npm run download:runtime:win`，安裝到 `resources/bin/win`；下載與建置結果放在機器共用的 runtime cache，第二個 worktree 只需從 cache 安裝）；`npx playwright install chromium`（Web 模式）。缺少的前置條件由啟動錯誤寫出修正方式。

```sh
node .claude/skills/verify/scripts/verify.mjs launch --issue 91
node .claude/skills/verify/scripts/verify.mjs launch --issue 91 --data real          # 真實 YouTube／feed
node .claude/skills/verify/scripts/verify.mjs launch --issue 91 --vault fixed        # XR_COLLECTOR_VAULT 固定位置
node .claude/skills/verify/scripts/verify.mjs launch --issue 91 --vault none         # 尚未選 Vault，從 Onboarding 開始
node .claude/skills/verify/scripts/verify.mjs launch --issue 91 --label baseline --checkout /Users/derektu/projects/km/xr-collector   # 基準
node .claude/skills/verify/scripts/verify.mjs launch --issue 91 --evidence /tmp/evidence/91       # 證據寫到指定目錄
```

`launch` 從受測 checkout build Web UI 與 Extension、以 `tsx scripts/server.mts` 背景啟動 runtime，等到 `/api/health` 成功且 `/api/search/status` 為 `ready`（`--vault none` 只等 health）才回傳。輸出的 JSON 是 `run.json`：`runDir`、`url`、`ports`、`pid`、`commit`、`sourceHash`、`evidence`，合成模式另有 `synthetic`（可用的頻道、影片、feed 網址）。之後的指令都用 `--run <runDir>`。

**資料模式**：

| `--data` | YouTube | RSS |
| --- | --- | --- |
| `synthetic`（預設） | 合成頻道，讀 `catalog.json`，不連網 | 真的 RSS 與網頁 plugin，讀這個 instance 在 feeds port 提供的合成 feed 與網頁 |
| `real` | yt-dlp＋Deno，連 YouTube | 真的 plugin 讀網路上的 feed 與網頁 |

**Vault 模式**：`selected`（預設）建立 Vault 並寫進 profile 的 `vault-selection.json`，與使用者選過 Vault 的狀態相同，開啟其他知識庫可用。`fixed` 走 `XR_COLLECTOR_VAULT`，開啟其他知識庫顯示「這次啟動指定了固定的知識庫位置」。`none` 不建立 Vault，畫面從 Onboarding 開始。

合成資料的頻道、feed、失敗注入與停住放行見 [reference/library.md](reference/library.md#合成資料)。每次 `launch` 有自己的 slot、run 目錄與證據資料夾，互不干擾；規則見 [reference/runs.md](reference/runs.md)。

## 流程腳本（主要方式）

票的流程放在票的 worktree 的 `.local/ticket-artifacts/<issue>/scripts/flow.mjs`，從 [examples/collect-video.mjs](examples/collect-video.mjs) 複製起手：

```js
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: o } = parseArgs({ options: { checkout: { type: 'string' }, label: { type: 'string' } } });
// 從受測 checkout 自己的 skill import，版本才會和它的 src/ 一致；--checkout 換成基準時一起換（見 reference/flows.md 的「基準」）。
const checkout = path.resolve(o.checkout ?? execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
const { launchWeb, openPage, recorder, apiState, subscribe, idle } = await import(
  pathToFileURL(path.join(checkout, '.claude/skills/verify/scripts/lib/index.mjs')).href);

const instance = await launchWeb({ issue: 91, label: o.label, checkout });   // 或 attach(runDir) 接手 CLI 啟動的 instance
const { page, consoleErrors, close } = await openPage(instance, { route: '/' });
const record = recorder(instance, page);
try {
  await subscribe(instance, 'https://www.youtube.com/@verify-a');   // 前置狀態，非證明
  await idle(instance);
  await record.scenario('N91-W1', '標題', async ({ expect, shot, themed, note }) => {
    await page.getByTestId('nav-jobs').click();
    expect(await page.getByTestId('jobs-empty').count() === 1, '沒有進行中的工作');
    await shot('empty');                                   // N91-W1-empty.png
  });
} finally {
  await record.finish({ consoleErrors, state: await apiState(instance) });
  await close();
  await instance.stop();                                   // 開發中想留著看就跳過，之後用 CLI stop
}
```

在票的 worktree 執行：`node .local/ticket-artifacts/91/scripts/flow.mjs`。`launchWeb` 預設驗證工作目錄所在的 checkout，證據寫進同一個 worktree；`playwright` 從 import 的 skill 所在 checkout 的 `node_modules` 解析。

讀資料狀態用 `instance.state()`：`api`、`vault`、`profile`、`index` 四個來源，「真的存下來了」這類斷言優先讀 `vault`、`profile`、`index`。細節見 [reference/runs.md](reference/runs.md#state)。

## 已收錄流程

已收錄流程是 commit 進 repo 的回歸流程，放在 `flows/<名稱>.mjs`，每張改到它涵蓋功能的票都跑它。

```sh
V=.claude/skills/verify/scripts/verify.mjs
node $V flows list                                                   # 每支流程與它涵蓋的子功能
node $V flows run --feature subscriptions --web --issue 91 --label subscriptions --jobs 3 # 涵蓋訂閱功能檔子功能的 Web 流程
node $V flows run subscribe-a-b --issue 91 --checkout /Users/derektu/projects/km/xr-collector --label baseline
node $V flows run --issue 91 --label ticket                          # 不給名稱就跑全部
node $V flows run search-normalization --issue 91 --label search      # 片段的條件／分頁、UI 與 Agent 一致、重建與重啟
node $V flows run --web --issue 91 --label web --jobs 3              # nightly：動態跑全部 Web 流程（Desktop 以外），同時三支
node $V flows run --desktop --issue 91 --label desktop               # Desktop 流程，視窗隱藏
node $V flows run --desktop --visible --issue 91 --label visible     # 有 visibleScenarios 的 Desktop 流程，視窗會跳出來
```

- **斷言讀什麼**：比對 API 的值與產品元素的 `data-*`（例如狀態的 `data-phase`、文件摘要的 `data-mode`／`data-total`、檢查紀錄的 `data-job`），不比對整句中文；文字與排版規則放在下層的單元測試。外觀（焦點框、置中、背景延伸、tooltip 位置、窄視窗換行）不在流程裡斷言。
- **等畫面換狀態**：等的是只有新狀態才有的標記，通常是讀取那段畫面的元素自己的 `data-phase` 之類屬性，標記與內容由同一次 render 寫入，看到標記時內容也已經是新狀態。前後兩個狀態都有的按鈕或元素不能當訊號，它在畫面換之前就已經成立。

選取、同時執行、流程的形式與共用輔助見 [reference/flows.md](reference/flows.md)。

**收錄規則**：

1. 票的驗收流程涵蓋功能地圖上的子功能、以合成資料就能重跑，且符合 [回歸流程的收錄條件](../../../docs/project-validation.md#驗收計畫與回歸流程) 時，同一張票把它收進 `flows/`，隨 PR 一起 commit：斷言寫成帶 `id` 的形式，並在功能地圖的 `Regression flows` 標明涵蓋的功能，從 `Backlog` 移除已補上的項目。票的 worktree 在 merge 後刪除，之後的票從 repo 才拿得到流程，所以流程在寫出它的那張票收錄。
2. 只對本票有意義的步驟，例如重現特定 bug 的資料、一次性的資料檢查，留在票的 worktree 的 `.local/ticket-artifacts/<issue>/scripts/`。
3. 票改變了已收錄流程所檢查的行為時，同一張票更新該流程與功能地圖；改過的斷言在基準上失敗、在本票版本通過。
4. 已收錄流程涵蓋的功能，票不另寫重複的 `.local` 流程；需要多檢查的項目加進已收錄流程。

## Evidence

證明的標準：

- 走使用者的路：經畫面點選與輸入。`seed`／`collect`／`subscribe` 只建立前置狀態，不當作被測功能的證明；不用內部 setter 或測試專用路由。
- 截動作與結果，不只最後畫面：對話框、進行中狀態、完成狀態各一張。需要淺深色時用 `themed(name)`。
- 驗證副作用：Vault 內的 Markdown 檔、`settings/*.json`、profile 的紀錄、搜尋索引（`instance.state()`），匯出的 zip、垃圾桶（`.trash/`）與已清除紀錄、API 回應（`apiState`）。`results.json` 的每個 check 寫出實際觀察值。
- 合成資料只替代 production 已經隔開的外部系統（yt-dlp、網路上的 feed）。截圖與結果標示資料模式（`results.json` 的 `data`）；需要真實 YouTube 的 scenario 用 `--data real`，合成結果不能代替。
- Web 模式截圖標示為 Web 模式，不代替原生 Desktop 證據。
- 看過每張 PNG 再交付：確認不是錯誤頁、過期畫面或空白。

輸出在 `.local/ticket-artifacts/<issue>/[<label>-]<本地時間>/` 或 `--evidence` 指定的目錄。交付或引用證據前，以 `check` 確認證據對應目前的程式：

```sh
node .claude/skills/verify/scripts/verify.mjs check --issue 91 [--platform darwin --platform win32] [--scenario <ID>]... [<dir 或 results.json>...]
```

內容與比對規則見 [reference/runs.md](reference/runs.md)。

## Cleanup

```sh
node .claude/skills/verify/scripts/verify.mjs stop --run <runDir>          # 停止、複製 server.log、釋放 slot、刪 scratch
node .claude/skills/verify/scripts/verify.mjs stop --run <runDir> --keep   # 同上但保留 profile 與 Vault 供檢查
```

`stop` 的細節見 [reference/runs.md](reference/runs.md#cleanup)。清理不刪 `.local/ticket-artifacts/`。
