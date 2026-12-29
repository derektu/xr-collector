# Run：隔離、狀態、重啟、證據與清理

## 隔離與共用規則

- **Port**：port registry 為本 skill 預留 10 個 slot（7250–7289），每個 slot 占四個連續 port：第一個是 UI/API，第三個是 Agent API，第四個是合成 feed，第二個保留不用。`launch` 取第一個 lock 沒被占用、三個使用中的 port 都空著的 slot。lock 在使用者家目錄的 `.xr-collector/verify-slots/<slot>.json`（Mac 是 `~/.xr-collector`，Windows 是 `%USERPROFILE%\.xr-collector`），跨 worktree 共用，內容是持有者的 PID 與 run 目錄；PID 已不在執行的 lock 由下一個 launch 接手。移交或更新持有者 PID 時原地覆寫 lock 檔，讓檔名在跨平台下持續存在、避免 Windows 改名鎖檔衝突；空檔或無法解析的 lock 視為忙碌而不接管（若寫入中途當機留下空鎖檔，手動刪除即可）。10 個都忙時 `launch` 等其中一個空出來，最多 10 分鐘。
- **資料**：每次 `launch` 在執行指令的 worktree 建立新的 `.local/verify-runs/<issue>[-<label>]-<本地時間>-<PID>/`，內含 profile、Vault、這次的 Web UI、`catalog.json`、`server.log`、`run.json`。同一 issue 同時啟動也各有自己的目錄。匯出與備份的預設目錄（產品的「XR Collector 匯出／備份」）也在 run 目錄的 `documents/` 內，不碰 `~/Documents`。啟動的程序不繼承 shell 的 `XR_COLLECTOR_*` 設定。
- **程序**：`run.json` 記錄 run 的程式：Web run 的 `pid` 是 detached 啟動的 server，Electron run 的 `appPid` 是 App。`stop` 只在這個 PID 的命令列帶有 `--xr-verify-run=<run 目錄>/` 標記時才介入；Mac 對它的程序群組送訊號，它啟動的程式（例如 yt-dlp）在同一個群組，跟著結束。群組的 leader 已結束而群組還有程序時，群組 ID 在群組存在期間不會被新程序使用，所以照樣對群組送訊號。Windows 的 Web run 先透過 run 目錄內的 `shutdown-request` 請求 `server.mts` 正常關閉，15 秒內未結束再以 `taskkill /T /F` 結束程序樹；Desktop run 則直接以 `taskkill /T /F` 結束記錄的 PID 與它啟動的程序。永遠不按程序名稱結束程序，不碰使用者正在用的 App（它用自己的 profile 與 7222／7175 等 port），也不碰命令列只是提到 run 目錄的其他程序（`pgrep -f`、`tail` 它的 log）。
- **證據**：預設是執行指令所在 worktree 的 `.local/ticket-artifacts/<issue>/`（gitignored，不 commit），與票的流程腳本放在一起；`--checkout` 只決定受測版本，不影響證據位置。每次 run 都建立新的資料夾 `<issue>/<label>-<本地時間>/`（沒有 label 時是 `<issue>/<本地時間>/`；同一秒的第二個 run 加 `-2`），label（CLI `--label baseline`、`launchWeb({ label })`）只含英數、`.`、`-`、`_`，不能是 `.` 或 `..`。前一次 run 的截圖與 `results.json` 不會混進這一次。實際的資料夾記在 instance 的 `evidence`、`launch` 的輸出；報告引用證據時寫這個路徑。在另一台機器跑完再整批取回時，以 `--evidence <dir>`（函式庫的 `evidence` 選項）指定證據目錄：`results.json`、截圖與 log 只寫進該目錄，預設位置不寫入；目錄必須不存在或是空的，已有檔案時拒絕啟動。`stop` 把 `server.log` 複製進去後才刪 scratch；清理永遠不刪證據。
- **受測版本**：預設是執行指令所在的 Git worktree，可用 `--checkout` 指定。`run.json` 記錄啟動時的 commit 與未提交內容的雜湊；每次 `launch` 都從受測 checkout build Web UI 與 Extension 進 run 目錄，伺服器用受測 checkout 自己的 `server.mts` 載入它的 `src/`。程式改了（commit 或未提交都算）就重新 `launch`；`check` 會把舊程式的證據列為不計入。

## State

`instance.state()`（或 `readState(runDir)`、CLI `state --run <runDir>`）一次讀出 run 的資料狀態，四個來源分開列出。只讀：不建目錄、不寫檔，搜尋資料庫以唯讀開啟；run 執行中或以 `stop --keep` 停止後都能讀。讀不到的來源是 `{ unavailable: <原因> }`。

| 來源 | 內容 |
| --- | --- |
| `api` | `apiState`：`/api/vault/status`、`/api/subscriptions`、`/api/jobs/overview`、`/api/documents`、`/api/search/status`；`documents` 依 `nextOffset` 讀完所有分頁，為 `{ documents, total, pages }`，`nextOffset` 缺少或沒有往前時停止並附 `error`。只在 run 記錄的 server 程序存活且帶有 run marker 時才發請求：run 停止後同一個 port 可能已經是取得這個 slot 的另一個 run。run 停止、或是 Electron run（沒有 HTTP 位址）時 unavailable |
| `vault` | profile 的 `vault-selection.json` 選的 Vault（流程中換過時跟著換），沒有時為 run 目錄的 `vault/`。`documents`：每個 `.md` 的 `path`、`bytes`、`frontmatter`（解析後的物件，沒有時為 null）、`contentHash`（frontmatter 之後正文的 sha256）；`files`：每個 `.json` 解析後的內容、`.jsonl` 逐行解析的陣列；`other`：其他檔案的 `path`、`bytes`、`sha256` |
| `profile` | 與 `vault` 相同的結構，讀 run 的 profile，例如 `jobs/jobs.json`、`vault-selection.json`、工作事件的 `.jsonl`；搜尋資料庫的檔案（`search*`）不列，由 `index` 讀；文件目錄的檔案（`catalog*`）是 Vault 的衍生資料，也不列 |
| `index` | 目前 Vault 的搜尋資料庫：`file`（profile 內的 `search-<Vault 路徑 sha256 前 16 碼>-v<索引版本>.sqlite`，有多個版本時取最高版本）、`documents`（文件數）、`ids`（所有文件 ID，例如 `youtube:abc`，排序）。這個 Vault 還沒有資料庫或打不開時 unavailable |

路徑一律相對於該來源的根目錄、以 `/` 分隔，依檔名排序。正在被改寫或無法解析的檔案記為 `{ error }`，列不出內容的資料夾（例如讀取時被 App 刪除或改名）在 `files` 記為 `<資料夾>/: { error }`，其他檔案照讀。讀取依檔案格式與搜尋資料庫的文件 ID 進行，不分功能，新增功能不需要改 `state`；只有四個來源都讀不到的狀態才擴充它。

搜尋資料庫由 App 自己的 server 程序以 SQLite 開啟。`index` 不經 App，直接以唯讀開啟同一個檔案：App 開著時讀得到還沒寫回主檔的寫入，App 已關閉時不產生 `-wal`／`-shm` 檔。兩個平台都能讀，run 停止後（`--keep`）也能讀。

**分工**：`apiState` 證明 API 的行為（回傳什麼、UI 會看到什麼）。API 是票會改的程式，它算錯時讀出的狀態跟著錯，所以「真的存下來了」這類資料面斷言優先讀 `vault`、`profile`、`index`，再與 `api` 比對。各來源之間的對應（例如文件 ID 與 Vault 路徑、index 的文件 ID 與 API 列表）屬於該功能的規則，寫在票的流程腳本。

```js
const state = await instance.state();
expect(state.vault.documents.length === 5, `Vault 有 ${state.vault.documents.length} 份文件`);
expect(state.index.documents === state.api.documents.total, '索引筆數與 API 相同');
```

## 重啟

當機後接續、重啟後狀態保留這類 scenario，用 `instance.restart()` 在同一個 run 上重啟 server：同一份 runtime 程式、profile、Vault、`catalog.json`、port 與 slot。

```js
await instance.restart({ page });                // 正常關閉（Mac 送 SIGTERM；Windows 寫入 shutdown-request，讓 server.mts 走自己的關閉流程）後重啟
await instance.restart({ crash: true, page });   // 非正常結束：Mac 送 SIGKILL、Windows 以 taskkill /T /F 強制結束，不走關閉流程
const { jobs } = await instance.api('/api/jobs?state=all&limit=100');   // 例如 crash 後 recovery.lastStop 為 crash
```

`restart` 等到重啟的 server ready（health 成功、search 為 `ready`）才回傳，之後 `api`、`openPage`、`snapshot` 照常可用；傳入 `page` 時，重啟期間它停在 `about:blank`，完成後回到原本的路由，沒傳的頁面自己 `reload()`。Vault 只在 run 第一次啟動時建立，重啟時從 profile 的 `vault-selection.json` 開回同一個 Vault（流程中換過 Vault 時開的是換過的那個）。重啟期間 slot lock 由流程程序持有，其他 launch 不會把它當成空的；新的 server 起來後，`run.json` 與 slot lock 換成它的 PID。server 已經死掉、slot 被其他 run 取得時，`restart` 拒絕並報錯，改用新的 `launch`。server.log 是同一個檔案，往後附加，兩段之間以一行 `--- verify restart (graceful|crash) <時間> ---` 分隔。

## 證據的內容

輸出在 `.local/ticket-artifacts/<issue>/[<label>-]<本地時間>/` 或 `--evidence` 指定的目錄：`<scenario>-<name>.png`、`results.json`（label、受測 checkout、commit、dirty、未提交內容的雜湊 `sourceHash`、執行的機器 `environment`、資料模式、驗證層級、Desktop run 的 `target`、每個 scenario 的 checks 與 observations、console error、API 快照）、`<run>-server.log`（runtime 的輸出，另記每個 4xx／5xx 請求的 method、path、status、錯誤碼與訊息；重啟過的 run 依序包含每一段）、`snapshot` 的 `.png`＋`.state.json`。

## 證據與程式的比對

**證據與程式的比對**：交付或引用證據前，以 `check` 確認證據對應目前的程式：

```sh
node .claude/skills/verify/scripts/verify.mjs check --issue 91 [--platform darwin --platform win32] [--scenario <ID>]... [<dir 或 results.json>...]
```

讀 `--issue` 的證據目錄與列出的資料夾底下每一份 `results.json`，並與執行指令的 checkout 比對。計入的條件：記錄的 checkout 在這台機器存在時，它必須就是執行指令的 checkout，且目前的 commit 與 `sourceHash` 都等於記錄值（這台機器上別的 checkout 的結果，例如主 checkout 的基準，不計入）；不存在時（在另一台機器跑完取回的證據），記錄的 commit 等於這個 checkout 的 commit，且兩邊都沒有未提交的內容（那台機器測的是 commit，不含這裡尚未提交的修改）。不計入的檔案列在 `ignored` 並寫出原因（別的 checkout、commit 不同、未提交的內容不同、無法解析）。計入的結果中，每個 scenario 在每個 `--platform` 都要有 pass，同一平台的 fail 不會被另一次 pass 蓋掉；不給 `--platform` 時任一平台通過即可。`--scenario` 列出流程應有的 scenario，沒有任何結果記錄的列為 pending。計入的 run 本身失敗（`results.json` 有 `error`，或 `passed` 為 false）時列在 `failedRuns`。輸出每個 scenario 每個平台的 `pass`／`fail`／`pending`；`complete` 為 false 時 exit code 為 2，不計入的舊證據針對目前的程式重跑。

## Cleanup

```sh
node .claude/skills/verify/scripts/verify.mjs stop --run <runDir>          # 停止、複製 server.log、釋放 slot、刪 scratch
node .claude/skills/verify/scripts/verify.mjs stop --run <runDir> --keep   # 同上但保留 profile 與 Vault 供檢查
```

`stop` 在 Mac 對 run 記錄的程式的程序群組送 SIGTERM，讓 runtime 正常關閉，等到群組內沒有程序；30 秒內沒結束才送 SIGKILL。記錄的 PID 若仍在執行卻不帶 run marker（PID 已被別的程式使用），`stop` 拒絕並報錯。Windows 沒有程序群組與 POSIX 結束訊號：Web run 先在 run 目錄寫入 `shutdown-request`，由 `server.mts` 執行正常關閉，15 秒內未結束再以 `taskkill /T /F` 強制結束程序樹；Desktop 流程的 `close()` 先經 Electron 正常結束 App，`stop` 只以 `taskkill /T /F` 收拾 crash 留下的程序。流程腳本中途 crash 時，server 仍在跑：拿 `runDir` 跑 `stop`；slot lock 內容寫有持有它的 run 目錄。`launch` 失敗時會結束自己的 server、把 `server.log` 複製進證據資料夾供診斷、釋放 slot 並刪掉 run 目錄。清理不刪 `.local/ticket-artifacts/`。
