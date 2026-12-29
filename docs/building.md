# 建置、測試與發布

XR Collector 是 Node.js／TypeScript 專案：Fastify 提供 API 與 Web UI，Electron 包成 Mac 與 Windows 桌面 App。App 隨附兩個外部執行檔：字幕擷取的 yt-dlp，以及 yt-dlp 需要的 Deno，兩者都使用上游釘住版本的官方 release。搜尋用 Node 內建的 `node:sqlite`（FTS5），不另附執行檔。這份文件說明開發機與建置機要先安裝什麼、怎麼開發與測試，以及怎麼建置安裝包與發布。

指令範例中，Mac 使用 Terminal（zsh），Windows 使用命令提示字元（cmd）。

`package.json` 的指令與 CI 呼叫的工具在 `scripts/`：根目錄是開發用的 `dev.mjs` 與系統匣圖示的 `render-tray-icons.mjs`，`runtime/` 準備隨附的 runtime 與釘住的版本，`package/` 檢查建置環境、打包、簽章與上傳發布，`ci/` 是只在 CI 執行的工具，`doc-engine-verify/` 是本機文件轉換引擎的語料與探針回歸評測工具（用法見 [scripts/doc-engine-verify/README.md](../scripts/doc-engine-verify/README.md)），`lib/` 是這些工具共用的程序、鎖、檔案操作與等待工具。

## 先安裝

| 項目 | Mac（Apple Silicon） | Windows x64 |
| --- | --- | --- |
| Git | Xcode Command Line Tools 內附（`xcode-select --install`） | [Git for Windows](https://git-scm.com) |
| Node.js 22.22.3 | [nvm](https://github.com/nvm-sh/nvm)：`nvm install` 讀取 repo 的 `.nvmrc` | [nvm-windows](https://github.com/coreybutler/nvm-windows)：`nvm install 22.22.3 64`，再以系統管理員執行 `nvm use 22.22.3` |
| GitHub CLI（只有發布需要） | `brew install gh` | [GitHub CLI](https://cli.github.com) 的 Windows 安裝檔，或 `winget install GitHub.cli` |

Windows 不需要 Visual Studio 或其他 C++ 工具。

Mac 的 Node 是原生 arm64（不經 Rosetta），Windows 的 Node 是 x64。`node -p process.arch` 應印出 `arm64`（Mac）或 `x64`（Windows）。Windows 可以是 x64 硬體，也可以是 ARM64 硬體上以 x64 模擬執行的 Node，兩者建置的安裝包都可以發布；artifact manifest 記錄建置機的平台與 Node 架構。

**nvm-windows 與 PowerShell**：PowerShell 預設的執行原則不允許 `npm.ps1`，打 `npm` 會失敗。使用 cmd，或在 PowerShell 打 `npm.cmd`。

## 第一次 clone 之後

```sh
git clone https://github.com/derektu/xr-collector.git
cd xr-collector
npm ci
npm run doctor:build
npm run prepare:runtime -- mac
```

Windows 的最後一行是 `npm run prepare:runtime -- win`。

`npm ci` 結尾列出的 deprecated 與 vulnerabilities 警告不影響建置。不要在建置機執行 `npm audit fix`：它會改寫 `package.json` 與 `package-lock.json`，套件版本不再是 lock 檔驗證過的版本，checkout 也不再乾淨，`package:*` 會拒絕打包。已經改了時，以 `git checkout -- package.json package-lock.json` 還原後重跑 `npm ci`。相依套件的升級在 repo 裡以一般修改進行。

### `npm run doctor:build`

逐項檢查這台機器建置本平台安裝包的條件，每項標示 `ok`、`missing` 或 `note`，`missing` 與 `note` 附上下一步的指令。任一項 `missing` 時以非零結束。它只檢查、不安裝；上面「先安裝」的項目要先自己裝好。

| 項目 | Mac | Windows |
| --- | --- | --- |
| Host | Apple Silicon 上的 arm64 Node | x64 Node |
| Node／npm／Git | Node 主版本符合 `.nvmrc`（patch 不同標為 `note`），Git 可用 | 同左 |
| npm 套件 | 已執行 `npm ci` | 同左 |
| Developer ID 簽章 | 有 `keys/mac/.env` 時檢查設定、檔案權限（只允許擁有者讀取）與公證用的 `xcrun notarytool` 是否可用；不改動使用者的 keychain 與搜尋清單。沒有 `.env` 時只能建 ad-hoc 包 | 不適用 |

`prepare:runtime` 與 `package:*` 開工前執行同一套檢查（不含簽章狀態），缺少時立即停止並列出修正方式。

### `npm run prepare:runtime`

下載釘住版本的 yt-dlp 與 Deno，核對 SHA-256 後放進使用者層級的 runtime cache，再安裝到這個 checkout 的 `resources/bin`。版本與 SHA-256 釘在 `scripts/runtime/runtime-dependency-pins.json`。

- 第一次要連網下載；之後從 cache 安裝。
- cache 位置：Mac 是 `~/.cache/xr-collector/runtime`，Windows 是 `%LOCALAPPDATA%\xr-collector\runtime`；可用絕對路徑的 `XR_COLLECTOR_RUNTIME_CACHE` 改位置。同一台機器的所有 checkout 與 worktree 共用，第二個 checkout 只需從 cache 安裝。
- App 執行時只讀 `resources/bin`，不讀 cache。

### 隨附資源的位置

App 隨程式附帶 runtime 程式（yt-dlp、Deno）、搜尋詞庫、Agent Skill 與系統匣圖示。開發版從 checkout 讀取 `resources/bin/<mac|win>`、`resources/search`、`resources/tray` 與 `skills`；安裝包從 App 的 resources 資料夾讀取 `bin`、`search`、`tray` 與 `skills`，由 `electron-builder.yml` 放進去。`tests/app/runtime/bundled-resources.test.ts` 檢查兩邊的位置一致。

- 開發版可用環境變數指定其他位置的檔案：`XR_COLLECTOR_YTDLP`、`XR_COLLECTOR_DENO` 指定程式，`XR_COLLECTOR_SEARCH_LEXICON` 指定搜尋詞庫。安裝包不讀這些變數，一律用自己附帶的檔案。
- `resources/tray` 的系統匣圖示由 `node scripts/render-tray-icons.mjs` 產生，圖示改了要重新執行並一起提交圖檔。

## 功能開發

### 執行

| 指令 | 用途 |
| --- | --- |
| `npm run dev` | Web 開發模式：API 在 `127.0.0.1:7175`，Vite 在 `http://127.0.0.1:7176/`，修改後自動重載 |
| `npm run electron` | build 後以 Electron 開啟桌面版 |
| `npm run build` 後 `npm start` | 單一 Web Server 在 `http://127.0.0.1:7175/` 同時提供 UI 與 API |
| `node scripts/dev.mjs start` | 這個 worktree 的 dev instance：build 後在 dev slot 池的 port 背景啟動單一 Web Server，印出網址；`status` 看網址與是否在跑，`stop` 停掉 |

第一次開啟時在開始使用畫面建立或開啟知識庫（Vault）。Web 開發模式的裝置資料放在 checkout 的 `.data/`；`XR_COLLECTOR_VAULT` 直接指定 Vault 並略過 Onboarding，`XR_COLLECTOR_PROFILE` 指定裝置資料目錄。

`npm run dev` 與 `npm start` 用固定的 7175／7176，同一台機器同時只有一個 checkout 用得了。幾個 worktree 要同時開給人試用時用 `dev.mjs`（只支援 Mac）：

- port registry 為它預留 6 個 slot（7311–7319、7330–7338，每個 slot 有三個 port，UI/API 用第一個、Agent API 用第三個，第二個不用），slot lock 在 `~/.xr-collector/dev-slots/`，同一台機器的所有 worktree 共用。
- 同一個 worktree 優先拿回上次的 slot，所以網址通常不變；6 個都被占用時 `start` 直接失敗，並指出要到哪個 worktree `stop`。
- 這個 worktree 已經有 dev instance 在跑時，`start` 先停掉它，所以再 `start` 一次就是重新 build 並重啟；`--no-build` 略過 build。
- Vault 預設是 `~/Downloads/XRData`（`--vault` 指定別的），profile 是 worktree 的 `.data/`。`.local/dev.json` 記錄網址與 PID，輸出在 `.local/dev-server.log`。
- `stop` 只對 `dev.json` 記錄、命令列帶有這個 worktree 標記的程序群組送訊號。

### 測試

| 指令 | 內容 |
| --- | --- |
| `npm test` | 全部 Vitest 測試 |
| `npm run test:watch` | Vitest watch 模式 |
| `npm run lint` | ESLint，規則見 `eslint.config.ts` 與 [程式規範](code-guidelines.md) |
| `npm run typecheck` | 產品程式 typecheck；`build` 先跑它 |
| `npm run typecheck:tests` | 測試（`tests/`）、lint 規則（`tooling/`）、verify skill 的 server（`.claude/skills/verify/scripts/*.mts`）與 `eslint.config.ts` 的 typecheck。server 是受測 checkout 自己的檔案，以一般的 import 使用同一個 checkout 的產品模組；傳給產品的選項物件，不論直接寫在呼叫裡、先存成變數或放在條件展開裡，都以 `satisfies` 宣告它要符合的選項型別，所以刪掉 server 仍在傳的選項時 typecheck 失敗；不在 `build` 裡，測試還沒跟上產品簽章時仍能 build 與啟動 |
| `npm run verify` | lint、Vitest、測試 typecheck、產品程式 typecheck 與 Node／Web build，每個步驟有[時間上限](project-validation.md#自動檢查)；PR 前必跑，CI 執行同一個指令 |

`npm run build` 的輸出在 `dist/`：`build:node` 先清空 `dist/node` 再以 `tsc` 編譯，Vite 也先清空 `dist/web`，`build:extension` 以 `vite.extension.config.ts` 清空並建置 `dist/extension`。`tsc` 不會刪除對不到 src 檔的輸出，先清空讓 `dist/` 只有這次 build 的檔案，打包收進的 `dist/node/**` 因此不含舊檔。

typecheck 與 build 用 TypeScript 7 的 `tsc`，以 `node node_modules/typescript-7/bin/tsc` 呼叫（套件 `typescript-7`）。`typescript` 套件是 TS 6 的相容套件 `@typescript/typescript6`，給 typescript-eslint 解析程式碼，因為 typescript-eslint 不支援 TS 7，見 [TypeScript 7.0 發布說明](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0)。`node_modules/.bin/tsc` 不一定指向 TS 7，所以腳本與測試不用它。

**Vitest 測試**在 `tests/`，路徑與受測的 `src/` 檔相同（`src/domain/jobs/job-queue.ts` 的測試是 `tests/domain/jobs/job-queue.test.ts`），`scripts/` 的測試在 `tests/scripts/`（`scripts/package/package-app.mjs` 的測試是 `tests/scripts/package/package-app.test.ts`），不對應單一檔案的只在 `tooling` 與 `support`。每個目錄涵蓋單元、HTTP 與檔案系統整合，不連 YouTube。搜尋的測試使用真實的 SQLite 搜尋索引，跟其他測試一起執行。各目錄的責任與平台 skip 見 [測試說明](../tests/README.md)。

**E2E 流程**由 verify skill（`.claude/skills/verify/`）執行：它在隔離的 profile、Vault 與 port 啟動 App，以 Playwright 依使用者的方式操作並留下截圖與 `results.json`。已收錄的回歸流程放在 `.claude/skills/verify/flows/`。

```sh
npx playwright install chromium
node .claude/skills/verify/scripts/verify.mjs flows list
node .claude/skills/verify/scripts/verify.mjs flows run --web --jobs 3 --issue 123
node .claude/skills/verify/scripts/verify.mjs flows run --feature subscriptions --web --issue 123
```

Web 模式與原生 Desktop 流程在 Mac 與 Windows 皆可執行。證據寫進 `.local/ticket-artifacts/<issue>/`。流程清單、功能地圖與操作方式見 [verify skill](../.claude/skills/verify/SKILL.md) 與 [功能地圖](../.claude/skills/verify/features/README.md)；驗證層級見 [專案驗證設定](project-validation.md#驗證層級)。

### CI

GitHub Actions（`.github/workflows/`）與本機排程的工作：

| 工作 | 觸發 | 環境 | 內容 |
| --- | --- | --- | --- |
| Classify changes | 指向 main 的 pull request 與手動觸發 | Ubuntu | 判斷改動是否僅限未被 `tests/` 引用的 `docs/**/*.md`，決定是否執行 Verify (Linux) |
| Verify (Linux) | 同上；只改未受測試引用的 `docs/**/*.md` 時略過，規則見 [專案驗證設定](project-validation.md#自動檢查) | Ubuntu | `npm ci`、`npm run verify`（改動 verify skill 的腳本、流程或測試時加跑 `npm run test:verify-skill`） |
| Nightly（本機 Windows 排程） | 本機排程執行 `scripts/ci/run-local-nightly.mjs` | Windows x64 | 平日 Windows 全套驗證與回報，步驟與主機設定見 [專案驗證設定的門檻](project-validation.md#門檻) |
| Code audit reminder | 每週一 09:00（台北）檢查 `main`；也可手動觸發並以 `force` 強制建票 | Ubuntu | 依最新 `audit/code/<YYYY-MM-DD>` git tag 計算 `src/` 變動與間隔，達門檻時開立 `code-audit` issue |

CI 不建置正式安裝包。各層驗證在哪裡執行見 [專案驗證設定](project-validation.md#門檻)。

## 建置安裝包

每個平台在自己的機器建置，不跨平台編譯：Mac 安裝包在 Apple Silicon Mac 建置，Windows 安裝包在 Windows 建置。

| 指令 | 產物 |
| --- | --- |
| `npm run package:mac` | DMG 與 ZIP，在 `release/` |
| `npm run package:win` | NSIS 安裝檔，在 `release/` |

打包前先執行 `prepare:runtime`；打包只從 runtime cache 安裝，不下載，缺少時指出要執行的指令。打包要求乾淨的 checkout（沒有未 commit 的修改），執行期間以單機 PID 鎖（`.local/package-app.lock`）防止同一 checkout 重疊打包，所有入口都使用 `--publish never`；原持有程序已結束時下次執行會自動清理殘留鎖檔，仍存活時以忙碌錯誤中止。Developer ID 簽章共用的 keychain 搜尋清單鎖採用同一套 PID 鎖。完成後從實際的 `app.asar` 與 resources 讀回並核對版本、commit、runtime 與 SHA-256，任一不一致都不交付；App 內 `app-update.yml` 指向的更新 repository 也一併核對。每次建置另在 `release/` 留下兩份檔案：

- 該平台的更新 feed：electron-builder 產生的 `latest-mac.yml` 或 `latest.yml`，記錄版本與更新檔的檔名、大小與 sha512。打包核對 feed 的版本是這次的版本、指向的檔案都在這次的產物中。它和安裝檔一起上傳，App 的 electron-updater 靠它找到自己平台的更新檔（見 [更新來源](update-source.md)）。
- artifact manifest：`XR-Collector-<版本>-<target>-artifacts.json`，記錄這次建置要上傳的所有產物與 SHA-256、runtime、簽章、工具版本與建置機架構，留在建置機，不上傳。

### 簽章

- **Mac**：預設是 ad-hoc 簽章，可在本機與開發機安裝，但沒有 Gatekeeper 信任；打包的檢查以 `codesign --verify --deep --strict` 驗證 bundle 與 sealed resources。從瀏覽器下載的 ad-hoc 包帶有隔離屬性，macOS 會拒絕開啟；測試時以 `xattr -dr com.apple.quarantine "/Applications/<App 名稱>.app"` 移除，或在「系統設定 → 隱私權與安全性」選「強制打開」。Developer ID 簽章與公證需要 `keys/mac/` 下的憑證與 App Store Connect API key（檔案與設定方式見 [簽署設定](../config/README.md)），步驟見下一節。
- **Windows**：未簽章。預期的簽署設定格式見 [簽署設定](../config/README.md#windows)。

ad-hoc、未簽章包與 Developer ID 各自的使用時機見 [專案驗證設定的打包與簽章](project-validation.md#打包與簽章)。

### Mac 的 Developer ID 建置

以 `--mac-signing-mode developer-id-notarized --mac-signing-env <absolute-env> --mac-signing-root <absolute-root>` 明確啟用 Developer ID 模式：

```bash
npm run package:mac -- --mac-signing-mode developer-id-notarized --mac-signing-env /absolute/signing/root/.env --mac-signing-root /absolute/signing/root
```

env 只接受 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`、`APPLE_TEAM_ID`；兩個檔案路徑都相對 signing root，env、p12、p8 必須只允許 owner 讀取。簽章流程在單一全機 PID 鎖內執行，以專用 temporary keychain 找到該 p12 唯一且 Team 相符的 identity。因 macOS `codesign --keychain` 仍要求 identity 所在 keychain 可被搜尋，流程在保留既有順序下把自己建立的 keychain 暫時 append 到目前 user search list；正常清理由 `delete-keychain` 移除自己的 keychain，若該命令失敗，fallback 只從當下清單刪除自己的 entry，保留其他 session 同時加入的項目，並讓整次建置以包含主錯與清理錯的診斷失敗，不用舊 snapshot 覆蓋新變更。若簽章途中程序被強制終止（如 `SIGKILL`），可以 `security list-keychains -d user` 確認清單並以 `security delete-keychain <路徑>` 手動清除殘留的暫時 keychain。builder child 不取得 App Store Connect key。Mac Developer ID 產物依下列順序建置與檢查，每份產物只做一次完整檢查：

1. electron-builder `--dir` 產 App；afterPack 簽署 staged runtime，再以 Developer ID 簽署 App。
2. 公證前對 App 跑完整 Developer ID gate：Team、hardened runtime、主 App entitlements、sealed resources 與每個已簽署的 runtime 檔案。
3. App 只送公證一次：以 `ditto` 壓成暫存 ZIP 上傳後立即刪除暫存檔，等待 `notarytool wait` 並取回 log；`Accepted`、零 issues 才 `stapler staple` 與 `stapler validate`。
4. 對已 staple 的 App 跑完整 Developer ID gate、`syspolicy_check distribution` 與 `spctl --assess --type execute`；驗證通過的 App 雜湊記為 `stapled`，供後續封裝比對。
5. electron-builder 以 `--prepackaged` 由已 staple 的 App 一次產出 DMG 與 ZIP。
6. DMG 只送公證一次：直接上傳 DMG 本身，等待結果並驗證 log 中的 SHA-256 與成品一致、`Accepted` 且零 issues 後 `stapler staple` 與 `stapler validate`。
7. DMG gate：`codesign --verify --strict` 與 Team，並以 `spctl --assess --type open --context context:primary-signature -vv` 評估；該命令 exit code 非零，或 `source=` 不是 `Notarized Developer ID`，即失敗。`source=` 行印在 log。
8. 唯讀掛載 DMG，其中唯一的 App bytes 必須等於 `stapled`，並對它跑 `stapler validate`、`syspolicy_check distribution` 與 `spctl --assess --type execute` 各一次。
9. 以 `ditto` 解開 ZIP，其中唯一的 App 做與第 8 步相同的比對與檢查。
10. 讀回 `release/mac-arm64` 的 App：bytes 必須等於 `stapled`，再核對 BuildInfo、runtime 與 resources；步驟 2、4 已驗過相同 bytes，不重跑 Developer ID gate。

Developer ID 會改變部分 runtime bytes。簽署 hook 只處理 staging copy，raw source pin 不變；簽署前以 `runtime-dependencies.json` 清單核對 raw source 與 staging tree 的完整檔案雜湊，修復嵌入的 Python.framework 符號連結，再以最多 8 個並行 `codesign` 簽署 runtime Mach-O 葉節點檔案，完成後再簽署 Python.framework 維持由內而外。App 的 Developer ID gate 逐一以 `codesign` 核對每個 runtime Mach-O 檔案與 Python.framework 的 Developer ID 簽章與 Team。Deno 保留固定 upstream 簽章。

## 發布

一個版本是公開 Release repository `derektu/xr-collector-releases` 上的一個 GitHub Release，tag 是 `v` 加上 `package.json` 的版本（例如 `v0.1.0`）。該 repository 僅存放公開說明與 Release 資產，不含私有原始碼歷史。Mac 與 Windows 各在自己的建置機，從私有程式碼 repository（`derektu/xr-collector`）同一個乾淨 commit 打包，再以 `npm run release:upload` 上傳到這個 tag 的 draft Release。兩個平台可以由不同的人、在不同時間、以任意順序上傳；兩個平台都到齊後，以 `gh release edit` 公開，並在私有程式碼 repository 為同一個 commit 建立並推送 `v<版本>` tag。CI 不提供安裝包。

每個平台上傳 artifact manifest 列出的檔案：

| 平台 | 安裝檔 | App 內更新檔 | 更新 feed |
| --- | --- | --- | --- |
| Mac | `XR-Collector-<版本>-mac-arm64.dmg` | `XR-Collector-<版本>-mac-arm64.zip` | `latest-mac.yml` |
| Windows | `XR-Collector-<版本>-win-x64-setup.exe`（同時是更新檔） | 同左 | `latest.yml` |

另有更新檔的 `.blockmap`，electron-updater 從下一次更新起用它做差分下載。App 怎麼從 Release 找到 feed、核對更新檔，以及 Release 缺某個平台的 feed 時的結果，見 [App 更新來源](update-source.md#feed)。artifact manifest 不上傳。

### 第一次：登入 GitHub CLI

每台要上傳的機器（含 Windows VM 裡執行上傳的帳號）各登入一次，帳號要能寫入發布的 repository（正式為 `derektu/xr-collector-releases`）：

```sh
gh auth login
gh auth status
```

`gh auth login` 選 GitHub.com 與 HTTPS，依畫面以瀏覽器授權；在沒有桌面的 SSH 連線中，它印出一次性代碼與網址，在任一台電腦的瀏覽器輸入即可。

### 上傳一個平台

1. 要發布的版本寫在 `package.json` 的 `version`，該 commit 已 push 到私有程式碼 repository（`origin`），讓各平台建置機可以 checkout 同一個 commit。
2. 在建置機 checkout 這個 commit，不留任何修改或未追蹤的檔案，然後打包並上傳：

   ```sh
   npm ci
   npm run prepare:runtime -- mac
   npm run package:mac -- --mac-signing-mode developer-id-notarized --mac-signing-env "$PWD/keys/mac/.env" --mac-signing-root "$PWD/keys/mac"
   npm run release:upload -- v0.1.0
   ```

   Windows（cmd）：

   ```bat
   npm ci
   npm run prepare:runtime -- win
   npm run package:win
   npm run release:upload -- v0.1.0
   ```

`release:upload` 只上傳這台機器 `release/` 裡本平台的檔案，目標 repository 是安裝包內建的更新 repository（正式包是 `derektu/xr-collector-releases`）。它不要求目標 repository 包含私有原始碼 commit，也不會連回私有程式碼 repository 檢查 push 狀態。它依序確認：

- artifact manifest 是這個版本與平台，而且列有本平台的 feed；
- checkout 沒有未 commit 的修改，HEAD 是 artifact manifest 記錄的建置 commit；
- 本機若有同名 tag，它指向 HEAD；
- 每個要上傳的檔案的大小與 SHA-256 等於 artifact manifest；
- 這個 tag 最多只有一個 Release，而且是 draft；已公開或有重複 draft 時停止；
- draft 尚不存在時：目標 repository 的預設分支已有 commit（空倉時停止），且沒有殘留的同名遠端 tag，接著以預設分支為 `target_commitish` 建立 draft，並在 draft body 寫入來源 commit 標記 `<!-- xr-collector-source-commit: <HEAD> -->`；
- draft 已存在時：draft body 必須含有唯一且與本機 HEAD 一致的來源 commit 標記，缺少、重複衝突或不符時停止。

接著上傳 draft 裡還沒有的檔案。draft 已有同名且 SHA-256 相同的檔案時略過，所以重跑不會重複上傳；同名但內容不同時停止，並印出移除那個檔案的 `gh release delete-asset` 指令，由發布者確認後自行執行。上傳後把每個檔案從 draft 下載回來核對 SHA-256，最後列出 draft 目前收齊的平台。任一項不符都會停止並說明原因，不修改已上傳的檔案。

### 在 Parallels 的 Windows VM 建置與上傳

Mac 開發者可以在 Parallels 的 Windows 11（ARM64）VM 建置 Windows 版：VM 裡安裝 x64 Node，建置跑在 x64 模擬下，產出的安裝包可以發布。VM 需要裝好 Git、x64 Node 與 GitHub CLI，並在建置用的桌面帳號完成一次 `gh auth login`。

發布用的建置在 VM 的 `C:\projects\xr-collector`，以 VM 桌面帳號的 cmd 執行。先在 Mac commit 並 push，再在 VM：

```bat
cd C:\projects\xr-collector
git fetch origin && git checkout --detach <要發布的 commit>
git status --porcelain
npm ci && npm run prepare:runtime -- win && npm run package:win && npm run release:upload -- v0.1.0
```

`git status --porcelain` 沒有輸出才往下跑：`package:win` 與 `release:upload` 都要求乾淨的 checkout，並核對 HEAD。VM 的 `C:\projects\crabbox-work` 是 crabbox 驗證用的目錄，不拿來建置發布版。

### 公開

兩個平台都上傳後，先確認 draft 收齊兩份 feed（`latest-mac.yml`、`latest.yml`）：

```sh
gh release view v0.1.0 --repo derektu/xr-collector-releases --json isDraft,assets --jq '.isDraft, [.assets[].name]'
```

寫好版本說明（顯示在 GitHub 的 Release 頁面；App 只顯示版本號），再公開並設為 Latest：

```sh
gh release edit v0.1.0 --repo derektu/xr-collector-releases --draft=false --latest --notes-file release-notes.md
```

在私有程式碼 repository 為同一個發布 commit 建立並推送版本 tag，讓原始碼歷史與公開 Release 的版本號對應：

```sh
git tag v0.1.0 <發布的 commit>
git push origin v0.1.0
```

公開後，已安裝的 App 在下一次檢查更新時看到這一版。`release:upload` 不會公開 Release，也不會上傳到已公開的 Release；公開之後若要換掉某個平台的檔案，就發布下一個版本。

### Mac 版的 Developer ID 憑證

Mac 正式版以 Developer ID 簽章並送 Apple 公證，建置機需要這三個檔案，放在 checkout 的 `keys/mac/`（已列在 `.gitignore`），每個檔案的權限只允許擁有者讀取（`chmod 600`）：

| 檔案 | 內容 |
| --- | --- |
| `Developer ID Application` 憑證的 `.p12` | 簽章用的憑證與私鑰，匯出時設定的密碼 |
| App Store Connect API key 的 `.p8` | 公證用的金鑰 |
| `.env` | 簽章與公證的設定，由 [`config/mac-signing.env.example`](../config/mac-signing.env.example) 複製後填入 |

目錄結構、權限與各欄位的說明見 [簽署設定](../config/README.md)。

建置機還要有 Apple 的 Developer ID G2 中繼憑證（Developer ID Certification Authority），p12 裡的憑證才接得上 Apple 根憑證。裝過 Xcode 的 Mac 通常已有；只裝 Command Line Tools 的新機器沒有，這時 p12 能匯入，但簽章身分被判為無效。下載並匯入 login keychain：

```sh
curl -fsSLo ~/Downloads/DeveloperIDG2CA.cer https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer && security import ~/Downloads/DeveloperIDG2CA.cer -k ~/Library/Keychains/login.keychain-db
```

交接給新的 Mac 建置者時，由持有 Apple Developer 帳號的人提供 p12 與其密碼、p8 與它的 Key ID 和 Issuer ID，以及 Team ID；這些檔案與密碼以不經過 Git、聊天紀錄的方式傳遞。放好後執行 `npm run doctor:build`，`Mac Developer ID signing` 一項為 `ok` 並顯示 Team 時即確認設定完整；設定缺漏、檔案權限過寬或缺少 `notarytool` 時，這一項為 `missing` 並附修正指令。p12 的簽章身分、密碼與中繼憑證信任鏈會在執行 Developer ID 模式的 `package:mac` 啟動簽章時驗證。沒有這些檔案時，`package:mac` 只能產生 ad-hoc 簽章的包，適合開發與驗收，不適合發布。Windows 版不簽章，不需要憑證。

完整的發布前檢查與出錯時的處理見 [Release 發布手冊](release-runbook.md)。
