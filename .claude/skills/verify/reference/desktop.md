# 原生 Desktop、打包版與 Windows

## 原生 Desktop（Electron）

只用於依賴 Electron 或平台能力的 scenario（原生對話框、preload bridge、視窗、`shell.openExternal`、同 profile 重啟），並在票的結尾執行；Windows 驗收也用這個模式。受測 checkout 先 `npm run build`（node 與 web 都要；Electron 讀 checkout 的 `dist/web`，只 build node 會看到舊畫面）與 `npm run download:runtime`（Windows 是 `npm run download:runtime:win`）；`node_modules/electron/dist` 不存在時跑 `node node_modules/electron/install.js`。`launchElectron` 在啟動前檢查這些前置條件：Electron 執行檔、`dist/node` 存在，且 `dist/node` 比 `src/` 新、`dist/web` 比 `src/transport/web` 新（`electronBuildCurrent`、`electronWebCurrent`），build 比原始碼舊時拒絕啟動並寫出 `npm run build`，舊 build 的結果不會記成目前的程式。同一支流程腳本在 Mac 與 Windows 都能跑：路徑用 `path.join`，比對路徑時 Windows 不分大小寫。

```js
import { launchElectron, stubDialogs } from '/<受測 checkout 的絕對路徑>/.claude/skills/verify/scripts/lib/index.mjs';
const desktop = await launchElectron({ issue: 91 });       // XR_COLLECTOR_VALIDATION_HIDDEN=1
await stubDialogs(desktop.app, { open: '/…/run 目錄內的資料夾' });
await desktop.window.getByTestId('nav-settings').click();
await desktop.window.screenshot({ path: `${desktop.evidence}/N91-D1.png` });
await desktop.relaunch();                                  // 同一 profile 重啟
await desktop.close();
```

`vault` 預設 `selected`：以 checkout 的 `dist/node` 建立 Vault 並寫進 profile，畫面直接進到 App。`vault: 'none'` 不建立 Vault，畫面從 Onboarding 開始，用 `stubDialogs` 回答選擇目錄的對話框，經畫面建立或開啟 Vault。

Electron 用產品自己的 plugin，所以 YouTube 是真的 yt-dlp；合成 YouTube 只在 Web 模式，需要合成 YouTube 的 scenario 改用 Web 模式，或在 Desktop 用真實資料。profile、Vault、Agent port、匯出與備份目錄都隔離在 `.local/verify-runs/<issue>-<本地時間>-<PID>-electron/`，`run.json` 記錄持有它的流程程序（`pid`）與 App（`appPid`）。Electron 只活在啟動它的流程程序裡，CLI 沒有 Electron 的 `launch`；流程還在跑時 `stop` 會拒絕。流程 crash 而 Electron 還活著時，`stop --run <run 目錄>` 會以 SIGTERM 關閉這個遺留的 Electron，再清掉 run 目錄。Electron 自己 crash 而流程還在時，`close()`／`relaunch()` 會先收掉它留下的程序。`close()`／`relaunch()` 在兩個平台都經 App 自己的結束流程關閉 App；60 秒內沒結束算失敗。主程序的輸出寫進 run 的 `server.log`，`close()` 時複製到證據目錄。App 有沒有顯示或隱藏視窗，背景模式以 `windowState().shown` 判斷；聚焦、最小化還原、Dock、Tray 本身需要畫面上的視窗，改用 `hidden: false`（收錄流程是 `--visible`），並在 issue 註明會跳出視窗。

`launchElectron` 預設設定 `XR_COLLECTOR_VALIDATION_CONTROL=1`（`validationControl: true`）以開啟開發版的驗證通道：主程序在 `globalThis.__xrCollectorValidation` 提供選單列／系統匣的選單、點選單項目、視窗狀態（含 App 最後一次顯示或隱藏視窗的 `shown`）、關閉視窗與已發出的提示，函式庫的 `trayMenu`、`clickTray`、`windowState`、`shownIn`、`closeWindow`、`notifications` 經 Playwright 在主程序呼叫它。控制通道受 `!app.isPackaged` 門檻保護：未設變數的一般啟動不開啟通道，打包版無論環境變數為何一律關閉；`launchElectron` 接受 `validationControl: false` 供啟動負面檢查使用。

## 打包版

`launchElectron({ app })` 啟動打包好的 App（Mac 是 `npm run package:mac` 產生的 `release/mac-arm64/XR Collector.app`；Windows 是 `npm run package:win` 在包成安裝程式前留在 `release/win-unpacked/` 的 `XR Collector.exe`，resources 在它旁邊的 `resources/`），其餘與開發版相同：同一套隔離的 profile、Vault 與 port，同樣的背景模式、`stubDialogs` 與證據格式。經過連結的路徑（例如 `/tmp`，實際是 `/private/tmp`）會換成實際路徑，與 App 回報的路徑一致。下列行為只有打包版看得到，相關 scenario 用打包版驗證：

- `app.asar` 封裝：載入路徑、讀 asar 內的 Web UI 與 plugin；
- 打包版 resources 內 `bin` 的 yt-dlp、Deno 路徑與執行權限；
- Mac 的 ad-hoc 簽署後的啟動；
- `electron-builder.yml` 的打包設定，例如帶進 `.app` 的檔案與 `extraResources`。

共用畫面、API 與資料流平常用 Web 模式或開發版驗證；打包版另驗上列項目、發版前的 startup 與安裝包相關的票。[登入自啟](../features/login-startup.md) 是明確的平台差異：Web／開發版拒絕設定，打包版可操作真實 OS 登入項目，正向驗收使用 VM 的安裝版。

打包版不需要 checkout 的 build：用 `vault: 'none'` 經 Onboarding 建立 Vault，就只需要 `.app` 與這個 skill 的 `node_modules`（Playwright）。`vault: 'selected'` 仍需要 checkout 的 `dist/node`。

Playwright 以 `_electron.launch` 啟動打包版，靠 Electron fuses 的 `EnableNodeCliInspectArguments` 連線；打包設定沒有關閉任何 fuse，所以驗證用的就是正式的打包產物，不為驗證另做一個放寬安全設定的版本；這個 fuse 被關閉的版本，`_electron.launch` 直接失敗。`launchElectron` 啟動受測程式後立即比對主程序回報的 `process.arch` 與 Node 架構，不符時拒絕啟動並留下失敗結果，在模擬下執行的別的架構不會被當成受測版本。`results.json` 的 `target.connection` 記錄連線方式（`playwright-electron`）。

Windows 的 NSIS 安裝程式本身（安裝、捷徑、解除安裝）不經過 verify；verify 啟動的是安裝程式包進去的同一個 `win-unpacked` 內容。

打包版與使用者安裝的 App 是同一個 bundle id（`com.moneydj.xrcollector`）。profile、Vault、匯出與備份可導進 run 目錄，但 OS 登入項目不受這些路徑隔離。startup 的打包版使用全新隔離 profile、不切換登入自啟。登入項目的真實註冊、外部停用與登入行為依 [login-startup.md](../features/login-startup.md) 的 VM 前置條件與時段執行。

**startup**：App 能正確啟動的檢查，開發版 Electron 與打包版、Mac 與 Windows 同一支，視窗隱藏、不需要互動與網路，不訂閱、不收集。全部通過 exit code 為 0，任一項失敗不為 0。平日 Windows 本機排程 nightly 會執行開發版與打包版（排程與範圍見 [專案驗證設定的門檻](../../../../docs/project-validation.md#門檻)）：

```sh
npm run build
node .claude/skills/verify/scripts/startup.mjs [--evidence <dir>] [--issue <N>] [--label <name>]   # 開發版 Electron
npm run package:mac
node .claude/skills/verify/scripts/startup.mjs --app "release/mac-arm64/XR Collector.app"
```

```powershell
node .claude\skills\verify\scripts\startup.mjs --evidence <dir>
npm run package:win
node .claude\skills\verify\scripts\startup.mjs --app "release\win-unpacked\XR Collector.exe" --evidence <dir>
```

**打包未 commit 的改動**：`package:mac`／`package:win` 要求乾淨的 Git checkout，包內 build 資訊記錄當時的 commit。驗證還沒 commit 的改動時，在暫存區開一份 clone，把改動（含新檔與刪除）套進去，做一個不推、不建分支的暫時 commit 再打包。`node_modules` 從原 checkout 複製；yt-dlp 與 Deno 由打包從每個使用者共用的 runtime 快取安裝，不重新下載。`startup.mjs --app` 從同一份 clone 執行：STARTUP-04 比對包內 build 資訊的 commit 與執行 skill 的 checkout，從原 checkout 執行時 commit 不同，STARTUP-04 失敗，這不是產品問題。證據用 `--evidence` 寫回原 checkout，驗完刪除 clone；它的 commit 是暫時 commit，`check` 不把它計入原 checkout 的結果，只作為 commit 前的打包確認。整段在原 checkout 的同一個 shell 依序執行，`$CLONE` 空了時指令中止，不會動到原 checkout（Mac）：

```sh
SRC="$PWD"; CLONE="$(mktemp -d "${TMPDIR:-/tmp}/xr-package-XXXXXX")"
git clone -q --no-checkout "$SRC" "$CLONE" && git -C "$CLONE" checkout -q --detach "$(git rev-parse HEAD)"
git diff --binary HEAD | git -C "${CLONE:?}" apply --index --allow-empty
git ls-files -z --others --exclude-standard | rsync -a --from0 --files-from=- "$SRC/" "${CLONE:?}/"
git -C "${CLONE:?}" add -A && git -C "${CLONE:?}" -c user.name=verify -c user.email=verify@localhost commit -qm "verify: uncommitted changes"
cp -cR "$SRC/node_modules" "${CLONE:?}/node_modules"
(cd "${CLONE:?}" && npm run package:mac && node .claude/skills/verify/scripts/startup.mjs --app "release/mac-arm64/XR Collector.app" --evidence "$SRC/.local/ticket-artifacts/<N>/packaged-<label>")
rm -rf "${CLONE:?}"
```

打包回報 runtime 快取缺檔時，先在原 checkout 執行 `npm run prepare:runtime -- mac` 填快取。Windows 的打包版驗證已 commit 的版本（見 [專案驗證設定](../../../../docs/project-validation.md#windows-的原生-desktop-驗收)），不套未 commit 的改動。

啟動前在隔離的 Vault 預放一份合成文件，之後依序檢查：

| Scenario | 檢查 | 產品壞掉時 |
| --- | --- | --- |
| `STARTUP-01` | 跑的是受測程式（`isPackaged` 與種類相符；打包版從受測 App 的 `app.asar` 載入、resources 在 App 內）、profile 在 run 目錄、架構與 Node 相同，受測程式自己 bin 底下的 yt-dlp 與 Deno 可執行（打包版是 `.app/Contents/Resources/bin` 或 `.exe` 旁的 `resources\bin`，開發版是 checkout 的 `resources/bin/<平台>`），且驗證控制通道關閉（開發版以 `validationControl: false` 啟動、打包版帶入 `XR_COLLECTOR_VALIDATION_CONTROL=1` 啟動，兩者主程序的 `globalThis.__xrCollectorValidation` 皆為 `undefined`） | 打包漏掉 runtime、載入別的程式，或驗證控制通道在一般／打包環境開啟 |
| `STARTUP-02` | 主視窗讀到 server 並列出預放的文件，沒有 console error 與未捕捉的例外 | 畫面啟動時丟錯 |
| `STARTUP-03` | `/api/health` 回 200，搜尋狀態為 `ready` | 搜尋起不來（詞庫或搜尋資料庫打不開） |
| `STARTUP-04` | Agent API 帶金鑰回 200、不帶回 401；經 Agent 讀的 build 資訊的種類與 commit 等於受測 checkout，打包版沒有未提交內容，開發版的 `sourceDirty` 與 checkout 相同 | Agent 不驗金鑰；跑到舊的 build |
| `STARTUP-05` | 搜尋 API 找到預放的文件 | 索引沒有建立 |
| `STARTUP-07` | 在 `STARTUP-05` 之後、關閉與 `STARTUP-06` 之前執行：讀取 `fixtures/startup-extract.pdf`、`fixtures/startup-extract.docx` 與最小 CSV，透過 Agent API 帶金鑰呼叫 `POST /api/files` 上傳入庫並進入全文搜尋，三份皆可由 `/api/search` 查到文件 ID | `utilityProcess` 或 `asarUnpack` 原生模組載入失敗，導致桌面版無法擷取檔案 |
| `STARTUP-06` | App 經自己的結束流程關閉（`close()` 的判定），App 結束後沒有命令列含有 run 目錄的程序（`close()` 在收掉任何程序之前讀取，連同 `STARTUP-07` 使用的檔案擷取子程序一併確認） | 關閉卡住或留下程序 |

開發版的 build 資訊記錄 `npm run build` 當時的 commit，build 之後才 commit 時 `STARTUP-04` 失敗，重新 build 再跑。證據預設在新的 `.local/ticket-artifacts/<issue>/<label>-<本地時間>/`（issue 預設為 `startup`，label 預設為 `development` 或 `packaged`），`--evidence` 指定時只寫該目錄。

登入項目與真實收集不在 startup 的範圍，見 [登入自啟](../features/login-startup.md) 與 [真實資料 smoke](library.md#合成資料)。

**受測程式的紀錄**：Desktop run 的 `results.json` 以 `target` 記錄受測的程式，開發版與打包版、Mac 與 Windows 的欄位都相同：`kind`（`packaged`／`development`）、`app`（打包版的 `.app` 或 `.exe` 路徑，開發版為 null）、`executable`、`version` 與 `arch`（程式自己回報的 `app.getVersion()` 與 `process.arch`）、`platform`、`connection`。`commit`、`sourceHash` 記錄的是執行 skill 的 checkout，打包版的版本以 `target` 為準。每個 `results.json` 另以 `environment` 記錄執行的機器：`platform`、`osRelease`、`osVersion`、`node`、`nodeArch`、`hostArch`、`emulated`。

## 平台

- **Mac arm64**：Web 模式與原生 Desktop（開發版、`.app`）。
- **Windows x64**：Web 模式與原生 Desktop（開發版 Electron、`release/win-unpacked/XR Collector.exe`）；開發機在 Windows 11 ARM64 上以模擬執行的 x64 Node 驗證時，`results.json` 的 `environment.emulated` 為 true，原生 x64 主機則為 false。
  - Web 模式在 Windows 以 `process.execPath` 直接呼叫 Vite 與 `--import` 載入 `tsx` loader 在單一 Node 程序執行 `server.mts`，並透過 run 目錄內的 `shutdown-request` 觸發 `server.mts` 正常關閉。
  - 從 SSH 執行（session 0，沒有桌面）可以完成開發版與打包版的驗證：視窗不顯示，Playwright 照常操作頁面。session 0 的特性與 verify 的對應：
    - 從未顯示的視窗，Playwright 的頁面截圖每隔一次逾時，所以 Windows 的 `window.screenshot()` 由 Electron 的 `webContents.capturePage()` 產生，只寫 `path`、回傳 PNG，`clip`、`fullPage` 不適用。從未顯示的視窗不會畫新的畫面，capturePage 會拿到它上一次畫的內容，所以 verify 訂閱視窗的畫面（`beginFrameSubscription`）讓它持續繪製，每次截圖前再等兩個 animation frame。
    - 螢幕是 1024x768，視窗被限制在螢幕內（內容約 1008x717），截圖比 Mac 的 1280x900 小，窄寬度的版面因此出現在 Windows 的截圖中。
    - log 會出現 GPU process 的錯誤（`GPU process exited unexpectedly`），不影響操作與截圖。
    - Windows 的 `close()`／`relaunch()` 在視窗開著時經 Playwright 結束 App，走 App 自己的結束流程（與系統匣的「結束」相同）。App 結束後 Node 因 Playwright 連著 inspector 印出 `Debugger ending on …` 而不退出，verify 看到這一行才以 `taskkill /T` 結束程序樹。60 秒內沒有走到這一步，`close()`／`relaunch()` 都算失敗，startup 的 `STARTUP-06` 因此不通過。需要使用者桌面的能力在 session 0 無法驗證：視窗顯示與聚焦（`hidden: false`）、系統匣、通知、原生對話框本身、整個螢幕的截圖；這類 scenario 在驗收計畫標為實機目視，在登入的桌面上執行。
  - Desktop run 的 `stop` 以 `taskkill /T /F` 結束 run 的程序；Web run 的 `stop` 與 `restart()` 先寫入 `shutdown-request` 等待 `server.mts` 正常關閉，逾時才回退 `taskkill /T /F`（見 [Run](runs.md#cleanup)）。
