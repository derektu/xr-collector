# 程式規範

本 repo 的程式規則。每條標出由什麼強制；標 review 的由人工審查把關。定期全倉程式碼巡檢的人工檢視面向見 [程式碼巡檢清單](code-audit-checklist.md)。

lint 規則在 `eslint.config.ts`，執行的指令見 [建置與發布](building.md#測試)；例外與基準線規則見 [既有違規的基準線](#既有違規的基準線)。

## 模組與依賴

層級、模組入口與同層允許的 import 見 [架構](architecture.md#執行與業務邊界)，由 `tests/tooling/import-layers.test.ts` 強制。

| 規則 | 強制 |
| --- | --- |
| 領域模組維持單向依賴，不形成雙向循環；啟動組裝由底層到高層線性完成，不先建立轉接物件再回填實作，也不用延後賦值（`let x!: T`、`private x!: T`）或跨模組 `Proxy` 硬解循環。線性組裝範例見 `src/app/runtime/job-executors.ts` 的 `assembleJobManager` 與 `src/app/runtime/vault-workspace.ts` 的 `makeBundle`（`src/app/runtime/collector-runtime.ts` 的 `forwarding()` 用於熱切換 Vault，非解除模組循環） | `tests/tooling/import-layers.test.ts`；lint（`xr-collector/no-definite-assignment`，`src/**`）；review |
| 基礎設施與排程引擎只定義具體的執行器契約與單向事件，不持有來源 plugin 或收集器實作；`src/domain/jobs/**` 不匯入 `src/shared/subscriptions/`、`DocumentCollector` 或來源 plugin 契約，`src/domain/vault/**` 僅允許 `exchange/` 匯入 `subscription-exchange.ts`，`src/domain/vault/documents/**`（`catalog-file.ts` 讀寫本機 SQLite 目錄快取除外）與 `src/domain/subscriptions/storage/**` 只經 `src/domain/vault/vault-files.ts` 寫檔。範例：`JobRunner`／`JobExecutor`（`src/domain/jobs/`）、`ItemCapturer`（`src/domain/sources/item-capture.ts`） | lint（`eslint.config.ts` 的 `no-restricted-imports`）；review |
| 依使用角色拆分服務並最小化公開介面，不把面向使用者／HTTP route 的操作與面向背景工作／事件記帳的協調混在同一類別。需要拆分或收斂的訊號：options 裡某群依賴只被少數方法使用、跨生命週期欄位混放，或同一類別同時承接同步互動與背景結案。範例：`SubscriptionService` 與 `SubscriptionJobCoordinator`（`src/domain/subscriptions/`） | review |
| 路由與上層不手抄重複介面，直接以 `Pick` 明列實作型別中實際呼叫的方法窄出視圖，避免未來新增方法自動外露；公開方法必須有正式呼叫端。範例：`src/transport/server/routes/subscriptions.ts` 的 `SubscriptionServiceView` | review |
| `src/` 的模組層級 `export`（函式、常數、類別、型別）須有非測試檔的引用（同檔正式引用計入存活，供 `presentation-assertions` 規則投影或測試共用組裝函式使用）；只給測試使用的資料建構工具放 `tests/support/`，類別公開成員由 review 把關 | `tests/tooling/dead-exports.test.ts`；review |
| 依功能分子目錄的例子：`src/transport/web/sources/`、`scripts/package/`。子目錄之間直接 import 檔案，不為子目錄加 `index.ts` 轉出 | review |

### 測試注入邊界

| 規則 | 強制 |
| --- | --- |
| 時間、上限與外部動作的可選注入只放在直接使用它的那一層，以可選 options 欄位提供，不用位置參數讓正式呼叫端補佔位值 | review |
| 以 `startCollectorServer` 啟動整套 runtime 的入口程式（包括驗證 server `.claude/skills/verify/scripts/server.mts`）需要的控制點可以留；只有單元或整合測試會傳的選項，不往上透傳，高層測不到時將該測試下移到對應層級 | review |
| 另起背景執行緒、啟動成本高且會在背景發布狀態事件的獨立子系統，允許在組裝入口透過可選工廠替換（`WorkspaceOptions.createSearch`），讓不測搜尋的整合測試避開額外啟動時間與背景事件干擾 | review |
| 不為了測試在公開介面暴露內部實作，也不在公開介面留下沒有呼叫端的選項 | review |

## 時間與非同步

| 規則 | 強制 |
|---|---|
| 不直接用 `setTimeout`、`setInterval`（含經 `globalThis`、`window`、`global`、`self`）、`timers` 模組或 Playwright 的 `waitForTimeout`。範圍是 `src`、`tests`、`scripts` 與 `.claude/skills/verify` | lint（`xr-collector/no-timers`） |
| 產品程式需要時間時（排程、節流、重試間隔、心跳），由呼叫端傳入 `src/shared/lib/time.ts` 的 `Timers`（`after`、`every`），預設 `systemTimers`；不該讓 Node 程序撐著的計時用 `backgroundTimers`。測試傳入自己控制的計時器（`tests/support/timers.ts`） | lint |
| 外部操作的期限用同檔的 `deadline(ms, reason?)`，它回傳到期中止的 signal；`AbortSignal.timeout` 也是計時器，同樣禁用 | lint |
| 輪詢外部狀態（程序起來或結束、檔案鎖放開）用同檔的 `waitUntil(check, { interval, timeout, label })`，到上限以帶 label 的錯誤結束。`retryOn` 指定哪些錯誤算「還沒好」，到上限時丟出最後一個這類錯誤。時間模組不提供 sleep | lint |
| 畫面等使用者的計時（停止打字後再查、通知自動消失、hover 延遲關閉）用 `src/transport/web/infra/timing.ts` 的 `useDebouncedValue`、`useTimeout` | lint 擋下直接計時 |
| 測試的等待方式見 [專案驗證設定](project-validation.md#自動檢查) | lint（`eslint.config.ts` 涵蓋 `tests/` 與 `.claude/skills/verify/tests/`，擋下睡眠、`vi.waitFor`、`vi.waitUntil`、`expect.poll` 與個別上限） |
| 測試的字串與樣板字面值不含 `setTimeout`、`setInterval`、`Start-Sleep`、`sleep`、`timers/promises`；等著被結束的待機子程序經 `tests/support/idle-process.ts` 或 `.claude/skills/verify/tests/support.ts` 的具名 helper 建立。範圍是 `tests/` 與 `.claude/skills/verify/tests/` | lint（`xr-collector/no-string-timers`） |
| 測試不用 `setImmediate`、`process.nextTick`、`queueMicrotask`；純記憶體測試的 microtask 等待經 `tests/support/wait.ts` 的 `flushMicrotasks`。範圍是 `tests/` 與 `.claude/skills/verify/tests/` | lint（`xr-collector/no-test-ticks`） |
| 測試斷言不用 `Date.now()`、`performance.now()` 的差值；改注入計時器、期限或時鐘並斷言行為或狀態。範圍是 `tests/` 與 `.claude/skills/verify/tests/` | lint（`xr-collector/no-elapsed-time-assertions`） |
| `scripts/` 經 `scripts/lib/wait.mjs` 的 `waitFor`、`deadline`、`raceWithTimeout` 等待；verify skill 的腳本經 `.claude/skills/verify/scripts/lib/wait.mjs`，證明一段時間內某件事沒有發生的觀察窗用其中具名的 `observeFor(ms)`。兩份 `wait.mjs` 各自獨立，不互相 import | lint |

`eslint.config.ts` 為下列路徑保留直接計時的例外：`src/shared/lib/time.ts`、`src/transport/web/infra/`、`src/transport/extension/deadline.ts`（Extension 不能 import `time.ts`）、`tests/support/held-captures.ts`（`HeldCaptures` 的等待上限）、`scripts/lib/wait.mjs`、verify 的 `scripts/lib/wait.mjs`，以及 verify 的 `scripts/lib/simulated-latency.mjs`（合成服務模擬回應耗時）。`tests/support/wait.ts` 例外於 `xr-collector/no-test-ticks`（提供 `flushMicrotasks`）。兩份 `wait.mjs` 都不對外提供 sleep。

用延遲閃過的時序問題是 bug：查出根因再修，不用延遲、重跑或拉長上限讓它消失。共享的狀態只有一個擁有者；時序問題要修成能保證正確，不靠計數或等待。

## React

| 規則 | 強制 |
|---|---|
| 不用 `useEffect`、`useLayoutEffect`（從 `react` named import，或 `React.useEffect` 這類屬性存取）。只有 `src/transport/web/infra/` 可以用，並受 `eslint-plugin-react-hooks` 的 `rules-of-hooks` 與 `exhaustive-deps` 檢查 | lint（`xr-collector/no-effect-hooks`） |
| 使用者觸發的事在 event handler 裡處理；畫面顯示的值在 render 時算出 | review |
| 跟外部狀態同步用 `useSyncExternalStore`；媒體查詢與網址用 `infra/browser-state.ts` 的 `useMediaQuery`、`useLocation`，改網址經同檔的 `writeHistory` | review |
| 跟著輸入或網址變的草稿，在 render 時比對上一次的輸入，不同就重設 state（記下上一次的值，不用 `key` 重掛元件）；從讀取結果算得出的值在 render 時算 | review |
| 對話框以 `infra/dialog.ts` 的 `showModalOnMount` 當 ref，在掛上 DOM 時 `showModal()`；開啟時焦點落在標了 `data-initial-focus` 的元素，沒有標的落在第一個可聚焦的元素。受控的對話框只在開啟時 render | review |
| 個別元件不寫 `:focus` 或 `outline` 樣式；焦點外框由 `styles.css` 開頭的兩條全域規則決定，行為見 [App Shell 擴充](app-shell-extension.md) | `styles.css` 開頭的兩條全域規則；個別元件由 review 把關 |

畫面需要跟外部同步時，用 `src/transport/web/infra/` 提供的 hook：

| hook | 用途 |
|---|---|
| `useLiveRead`、`useChangeRead`、`useChanges`、`useChangeStream`（`use-changes.ts`） | 讀取會隨 `/api/events` 變動而過時的資料 |
| `useRead`（`use-read.ts`） | 依參數讀一次；參數改變或卸載時中止，過期的回應丟棄；回傳 `value`、`error`、`pending` |
| `useDebouncedValue`、`useTimeout`（`timing.ts`） | 停止輸入後才用的值；延遲執行，`ms` 為 `null` 時不計時，`restartKey` 改變時重新計時 |
| `useDismiss`（`dismiss.ts`） | 開啟中的選單或說明卡在外面按下指標或按 Esc 時關閉 |
| `useFloatingPosition`、`menuPlace`（`floating-position.ts`） | 以視窗座標放置浮動元素，捲動或縮放視窗時跟著錨點移動 |
| `useController`、`useWindowEvent`、`useDesktopNavigation`、`useUnmountSignal`、`useDialogSignal`、`useFocusAfterChange`（`lifecycle.ts`） | 具對稱 `start`／`close` 的命令式控制器生命週期（資料讀取一律用上方的 `useRead`／`useLiveRead`／`useChangeRead`，使用者觸發的操作一律在 event handler 啟動）、視窗事件、桌面端導覽通知、卸載時中止 event handler 啟動的工作、重開／關閉／卸載皆自動中止的對話框訊號、換頁後移動焦點 |
| `openInApp`（`shell/history-navigation.ts`） | 攔截 `<a>` 一般左鍵點擊走 SPA 導覽，保留修飾鍵與中鍵開新分頁 |

## Log

| 規則 | 強制 |
|---|---|
| `src` 裡只有 log 模組（`src/domain/log`）用 `console`（含經 `globalThis`、`window`、`global`、`self`）。其他程式從呼叫端拿 `LogWriter`（`src/shared/log/log-types.ts`）並呼叫 `write`，由組裝處（`src/transport/server/main.ts`、`src/desktop/electron/main.ts`）傳入；log 模組把每筆同時印到 stdout／stderr。畫面經 `src/transport/web/api/page-log.ts` 的 `logPageProblem` 寫 | lint；log 模組是 `eslint.config.ts` 裡的例外 |
| 測試傳入 `tests/support/log.ts` 的 `recordingLog()`，檢查 `records`，不攔 `console` | review |
| log、錯誤訊息與診斷輸出在寫的地方就不放金鑰、query string、網址帳密或請求帶入的值；出口不做遮蔽。規則與已知限制見 [架構](architecture.md#機密資料) | review |

## Comment

| 規則 | 強制 |
|---|---|
| 自己的程式碼不寫 comment。需要解釋時改名、拆函式、加型別或寫測試；設計理由寫進 `docs/` | lint |
| `//` 只寫別的系統（依賴、平台、協定）的事實，以 `// External:` 開頭，可附證據連結。相鄰各行的 `//` 是同一則，只有第一行需要前綴。事實之外我們自己的推論不放進 comment | lint；是否真的是外部事實由 review 把關 |
| `/** */` 只放在公開檔案的 export 宣告上，或這些宣告的公開成員上（interface 與 type 的欄位、非 `private`／`protected`／`#` 的 class 成員、enum 成員、export 的 const 物件的欄位）；不放在未 export 的宣告與函式內 | lint |
| 公開檔案是 `src/shared` 的檔案、模組入口（`src/<層>/<模組>/` 下的入口檔，定義在 `tooling/source-structure.ts`，見 [架構](architecture.md#執行與業務邊界)），以及入口以 `export … from` 轉出的檔案（轉出的檔案再轉出的也算） | lint |
| 程式碼之前的 `SPDX-License-Identifier:` 授權聲明、`/// <reference`、`prettier-ignore` 不受限制 | lint |

測試檔（`tests/`）同樣適用，另有下列不同：

| 規則 | 強制 |
|---|---|
| 程式碼之前可以有 `//` 檔頭，寫出這個測試防什麼，見 [專案驗證設定](project-validation.md#驗收計畫與回歸流程) | lint |
| 案例的理由寫進 `it` 名稱，setup 以 helper 名稱說明 | review |
| `tests/support/` 是測試共用的檔案，視同公開檔案：export 宣告可以有 `/** */` | lint |

`IMPORTANT`、`do not remove`、很長的辯解，都表示那段程式碼該改。

強制：lint（`xr-collector/comment-policy`，在 `tooling/eslint/comment-policy.ts`）。

## 型別

| 規則 | 強制 |
|---|---|
| `strict`、`noUncheckedIndexedAccess` 與 `exactOptionalPropertyTypes` 在 Node／測試（`tsconfig.node.json`、`tsconfig.tests.json`、`tsconfig.tests.web.json`）與 Web／Extension（`tsconfig.web.json`）皆開啟 | tsconfig |
| 不用 `any`；用 `unknown` 加型別判斷，或寫出實際型別。範圍是所有 lint 的檔案 | lint（`no-restricted-syntax`） |
| 不用 `@ts-ignore`、`@ts-expect-error`、`@ts-nocheck`。範圍是 `src/` 與 `tests/` | lint（`xr-collector/comment-policy`） |
| 禁用鏈式雙重轉型（如 `x as unknown as T`、`(x as unknown) as T`）、不安全型別斷言（含對 `JSON.parse`、`yaml.parse`、`response.json()`、`workerData` 或 `unknown` 直接 `as T`）與不改變型別的多餘斷言；外部或 `unknown` 資料以 type guard 或 parser 函式驗證，或調整型別讓兩端自然相容。範例：`isRecord`（`src/shared/lib/records.ts`）、`subscriptionsFromJson`（`src/domain/subscriptions/storage/subscription-files.ts`）。範圍是 `src/**` | lint（`xr-collector/no-double-assertion`、`@typescript-eslint/no-unsafe-type-assertion`、`@typescript-eslint/no-unnecessary-type-assertion`；既有基準線見 `eslint-suppressions.json`） |
| 讀取未知錯誤碼使用 `errorCode(error)`（`src/shared/lib/errors.ts`），禁用 `as NodeJS.ErrnoException` 轉型；範圍是 `src/**` | lint（`xr-collector/no-errno-assertion`） |
| 檢查 `unknown` 是否為純物件一律用 `isRecord(value)`（`src/shared/lib/records.ts`），不手寫 `typeof x === 'object'`（例外清單見 `eslint.config.ts`） | lint（`xr-collector/no-raw-object-guard`） |
| `src/domain/sources/**` 不以 `declare module` 擴充核心型別；`src/**` 不重複宣告與 `src/shared/lib/` 公開函式同名的函式；repo 內不放 `.ps1` 腳本，跨平台工具一律以 Node `.mjs` 撰寫 | `tests/tooling/code-hygiene.test.ts` |
| 檔案覆寫與改名在 `src/` 走 `replaceFile`／`writeTextFile`／`writeJsonFile`（`src/shared/lib/json-file.ts`）、在 `scripts/` 與 `.claude/skills/verify/`（排除 `tests/`）走 `renameRetry`／`writeJsonAtomic`（`scripts/lib/file-ops.mjs`；verify skill 經 `.claude/skills/verify/scripts/lib/platform.mjs` 轉出 `renameRetry`），不直接匯入或呼叫 `rename`／`renameSync`（例外清單見 `eslint.config.ts`） | lint（`eslint.config.ts`） |
| 不以非空斷言 `!` 繞過檢查；以條件縮窄或提取 helper 讓型別系統證明非空。範例：`SourceRegistry.requireSubscribing`（`src/shared/sources/source-registry.ts`）、`isNonEmpty`（`src/shared/jobs/work-status.ts`）。範圍是 `src/**` | lint（`@typescript-eslint/no-non-null-assertion`；既有基準線見 `eslint-suppressions.json`） |
| 對聯集型別以 `switch` 分支時須窮舉所有成員，不以 `default:` 略過未處理的狀態；範圍是 `src/**` | lint（`@typescript-eslint/switch-exhaustiveness-check`） |
| 封閉字串聯集的執行期值清單採單一來源：由非 `*-types.ts` 檔案的 `as const` 陣列推導聯集型別（`*-types.ts` 以 `import type` 推導），或以窮舉鍵表 `{ readonly [K in T]: K }` 配 `Object.values(...)` 產生（範例：`src/shared/jobs/job-values.ts`、`src/shared/documents/document-status.ts`、`src/shared/api/changes.ts`）；不手寫 `readonly Union[] = [...]` 讓新增聯集成員時靜默漏值。刻意只取真子集合傳給值域驗證函式（`isOneOf`、`oneOf`、`sqlOneOf`）時，以 `as const satisfies readonly Union[]` 標明（列滿全部成員時仍須改採單一來源）。範圍是 `src/**` | lint（`xr-collector/no-unverified-union-list`） |
| 不寫型別系統已能判定的多餘條件、死分支，或對非空值使用可選鏈與 `??`；跨 `await` 或回呼可能變動的可變狀態透過函式讀取而非重複判斷同一屬性。範圍是 `src/**` | lint（`@typescript-eslint/no-unnecessary-condition`） |
| 型別由小到大正向擴充（範例：`Subscription extends SubscriptionBase`、`SubscriptionRecord extends SubscriptionBase`，見 `src/shared/subscriptions/subscription-types.ts`；`SourceDefinition extends SourceDefinitionBase`，見 `src/shared/sources/source-contract.ts`）；允許以 `Omit`／`Pick` 窄化介面，不用 `Omit<Big, 'k'> & { k: Other }` 逆向挖補覆寫契約層級的同名欄位（泛型 helper 依執行期改寫單一欄位而轉換該欄位型別者不在此限，例如 `WithCommonSubscription`） | review |
| 互斥或成對出現的狀態以帶 tag 的判別聯集表示，不用多個可空欄位袋讓非法組合存在。範例：`CheckEnd`（`src/domain/subscriptions/checks/subscription-work.ts`）、`JobSettlement`（`src/domain/jobs/job-runner.ts`）、`JobExecutionResult`（`src/domain/jobs/job-executor.ts`）、`ItemCaptureOutcome`（`src/domain/sources/item-capture.ts`） | review |
| 持久層與 API 契約的單值空值統一採必填 `T | null`（可空清單欄位可省略代表空清單），不混用省略／`undefined` 與 `null`，也不留舊格式相容層。範例：`SubscriptionRecord` 的 `lastCheckedAt`、`lastDispatchedAt`、`nextCheckAt`、`checkFailures`、`autoPausedAt`（`src/shared/subscriptions/subscription-types.ts`） | review |
| 跨層或 Web／server 共用型別只定義在擁有它的 `src/shared/<domain>/*-types.ts`（範例：`WorkStatus`、`RetryCause` 在 `src/shared/jobs/job-types.ts`）；同層模組依架構表經模組入口只取型別者只定義於擁有該契約的模組（範例：`JobExecutor`、`JobSettlement` 在 `src/domain/jobs/index.ts`）。呼叫端直接引用，不留多層 `export type` 轉出鏈 | `tests/tooling/shared-type-files.test.ts`；review |

## 共用工具索引

寫新的私有 helper 之前，先查下表確認是否已有共用實作（前端 hook 與 SPA 導覽工具見上方 [React](#react) 段落；`src/transport/extension/` 受 `import-layers` 邊界限制，不引入外部執行期值）：

| 檔案 | 環境 | 用途 |
| --- | --- | --- |
| `src/shared/lib/guards.ts` | Browser-safe | `isOneOf(value, allowed)`（封閉字串聯集型別守衛）與 `assertNever(value)`（窮舉分支防呆斷言） |
| `src/shared/lib/records.ts` | Browser-safe | `isRecord(value)`（判斷非 `null`、非陣列的純物件）與 `findUnknownKey(record, allowed)`（找出第一個不在允許集合或述詞內的自有鍵，包含空字串鍵；全部合法時回傳 `null`） |
| `src/shared/lib/errors.ts` | Browser-safe | `errorCode`（安全取錯誤碼）、`errorMessage`（日誌用訊息）、`errorText`（UI 預設退回文案） |
| `src/shared/lib/serial.ts` | Browser-safe | `SerialQueue`（FIFO 單線非同步寫入鏈，含 `idle()`）與 `throwFirstRejection`（`Promise.allSettled` 重拋首錯） |
| `src/shared/lib/date-format.ts` | Browser-safe | 本地日期時間原語：`pad2`、`localDate`、`localMonthDay`、`localClock`、`localDateTime`、`sameLocalDay` |
| `src/shared/lib/url.ts` | Browser-safe | `isHttpUrl`、`resolveUrl`（去除空白後解析相對網址並可限協定）與 `trimUrlsToPath`（文字中的每個網址只留 origin 與 pathname） |
| `src/shared/lib/canonical-json.ts` | Browser-safe | `canonicalJson`：依 key 排序產生穩定 JSON 字串 |
| `src/shared/lib/collector-error.ts` | Browser-safe | `CollectorError` 與核心錯誤碼型別 `CoreErrorCode`／`CollectorErrorCode` |
| `src/shared/lib/text.ts` | Browser-safe | `limitText`：依字元數截斷文字，保留開頭或結尾 |
| `src/shared/lib/time.ts` | Browser-safe | `Timers`、`systemTimers`、`backgroundTimers`、`deadline`、`waitUntil` |
| `src/shared/lib/json-file.ts` | Node-only | `readJsonFile`、`writeJsonFile`、`writeTextFile`、`replaceFile`（含 Windows `EPERM`／`EBUSY` 暫態鎖檔重試、允許刪除共享的開啟目標先移開再取代，目標為目錄時直接失敗）、`placeNewFile`（不覆蓋放置新檔） |
| `src/shared/lib/sqlite-rows.ts` | Node-only | `requireSqlRow`、`sqlString`、`sqlNullableString`、`sqlNumber`、`sqlOneOf`：SQLite 列驗證 |
| `src/shared/lib/worker-process-types.ts` | 型別專用 | 隔離子程序契約 `WorkerProcess`、`WorkerSpawner` |
| `scripts/lib/file-ops.mjs` | Node-only（`scripts/` 與 verify skill 共用） | `renameRetry`（Windows `EPERM`／`EBUSY` 3 秒重試）、`writeJsonAtomic`（建立父目錄、暫存檔寫入、可選 `mode` 權限與 `renameRetry` 取代）與 `fileSha256`（計算檔案 SHA-256） |
| `scripts/lib/pid-lock.mjs` | Node-only（`scripts/` 共用） | `withPidLock`（單機獨佔 PID 鎖檔：以 `{ flag: 'wx' }` 建立、遇已結束或損毀鎖檔自動清理重試、仍存活時回報 `PID_LOCK_BUSY`，`finally` 僅在仍為自身 PID 時移除） |
| `scripts/lib/node-runtime.mjs` | Node-only（`scripts/` 共用） | `checkNodeMajorVersion`（比對執行中 Node 與 `.nvmrc` 主版本）、`npmExecPath`（驗證絕對路徑的 `npm_execpath`）與 `resolveNpmCommand`（Windows 安全解析 npm 呼叫） |
| `scripts/lib/run-captured.mjs` | Node-only（`scripts/` 共用） | `runCaptured`（執行子程序並擷取 `stdout`／`stderr`，支援 `AbortSignal`，失敗訊息省略命令列參數） |

## 既有違規的基準線

導入新規則而既有違規一時未清完時，以根目錄的 ESLint bulk suppressions（`eslint-suppressions.json`）記錄既有舊債；沒有記錄在 `eslint-suppressions.json` 裡的規則不帶基準線：

- 按檔案與具名規則記數量，只能減少、不能增加。每條規則有自己的名稱，所以一個檔案不能拿掉一種違規換成另一種。
- 檔案的違規多於記錄的數量時，lint 列出該檔案這條規則的全部違規並失敗。
- 違規少於記錄的數量時，lint 也失敗，提示以 `npx eslint --prune-suppressions .` 把記錄降到目前的數量；全部清掉後，連同空的 `eslint-suppressions.json` 一併刪除。

新寫的違規一律修正，不加進基準線。程式碼裡的 `eslint-disable` 這類 inline 指令不生效（`noInlineConfig`），本身也報錯；規則真的需要長期例外時，只寫進 `eslint.config.ts` 集中在一處 review。
