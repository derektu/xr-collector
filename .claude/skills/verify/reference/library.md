# 函式庫、合成資料與 CLI 單步操作

## 合成資料

**合成資料**（`scripts/lib/synthetic.mjs` 的 `defaultCatalog()`，標題都有【合成】）：

- 頻道 A（`@verify-a`，5 支）、B（`@verify-b`，3 支）：訂閱用。
- 頻道 D（`@verify-d`，3 支，影片 `vD000000001`…）：單支加入用。
- feed：`<feedsOrigin>/feed.xml`（RSS 2.0，4 篇）、`/atom.xml`（Atom，3 篇）、`/blog`（以 `<link rel="alternate">` 宣告 `/feed.xml` 的網頁）。
- 網頁：`<feedsOrigin>/news/web-1`（一般文章，宣告 `/feed.xml`）。`feeds` 的 `kind: 'article'` 是文章頁、`kind: 'nav'` 是只有導覽的頁面，格式見 `scripts/server.mts` 開頭。
- 失敗注入：在流程中以 `instance.updateCatalog(c => { c.youtube.failVideo = '<id>'; })` 改 `catalog.json`，server 每次請求重讀。欄位：`youtube.failListing`（頻道 ID，列出影片失敗）、`youtube.failVideo`（影片 ID，收集失敗）、`youtube.rateLimitNext`（下一次收集回 `rate_limited`，YouTube 通道開始冷卻）、`youtube.captureDelayMs`（每支收集的時間，預設 600 ms）、`feeds["/path"].status`。新增影片或文章同樣改 catalog。
- 停住與放行：「進行中」「冷卻中」要持續多久由流程決定，不靠調慢或固定秒數。設下列旗標停住，改回來放行：`youtube.holdCaptures`（收集停在送出前，YouTube 請求通道保持空閒，key `capture:<影片 ID>`）、`youtube.endCooldown`（冷卻持續到它為 true，key `cooldown`）、`updates.holdPayload`（更新檔傳到 62 % 停住，key `payload`）、`feeds["/path"].hold`（feed 等放行才回應，回應內容在放行時讀，key `feed:/path`）、`holdRetries`（到期的工作重試等放行，key `retry`）。`instance.held()` 讀 run 目錄的 `held.json`，回傳目前停住的請求數 `{ <key>: 數量 }`，流程等請求真的停住再操作。

**真實資料 smoke**：`node .claude/skills/verify/examples/smoke-real.mjs [--issue smoke]` 收一支真實影片（`REAL.video`）並訂閱一個真實 feed（`REAL.feed`，GitHub Blog），經畫面操作。需要網路；YouTube 限流會顯示為失敗的工作。

## 函式庫

| 函式 | 用途 |
| --- | --- |
| `launchWeb({ issue, label, evidence, checkout, data, vault, catalog })` | 同 CLI `launch`，回傳 instance |
| `attach(runDir)` | 接手已啟動的 instance |
| `instance.api(path, init)` | 呼叫 UI 用的同一組 HTTP API，錯誤狀態會 throw；只有帶 `body` 的請求才送 `content-type: application/json` |
| `instance.catalog()`／`instance.updateCatalog(fn)`／`instance.held()` | 讀／改合成資料；目前停住的請求（見「停住與放行」） |
| `instance.restart({ crash, page })` | 在同一個 run 上重啟 server（見 [Run](runs.md#重啟)） |
| `instance.stop({ keep })` | 同 CLI `stop` |
| `openPage(instance, { route, colorScheme, viewport })` | headless Chromium，zh-TW、Asia/Taipei，收集 console error 與未捕捉的例外 |
| `recorder(instance, page)` | `scenario(id, title, body)`、`shot(name)`、`finish(extra)`；寫 `results.json`。scenario 內的 `expect(ok, text, { id, expected, actual })` 第三個參數可省略，`shot(name, page)` 可截另一個分頁。`page` 可以是回傳目前頁面的函式（Electron `relaunch()` 後換了視窗） |
| `apiState(instance)` | Vault、訂閱、工作、文件（所有分頁）、搜尋的 API 快照 |
| `instance.state()`、`readState(runDir)` | `api`、`vault`、`profile`、`index` 的資料狀態（見 [Run](runs.md#state)） |
| `collect(instance, url)`／`subscribe(instance, url)`／`idle(instance)` | 以辨識網址＋執行動作建立前置狀態；等工作清空 |
| `waitFor(check, label, { timeout })` | 輪詢等待狀態 |
| `observeFor(ms)` | 具名的觀察窗：證明一段時間內某件事沒有發生（例如閒置的畫面不讀取） |
| `channel()`、`articles()`、`defaultCatalog()`、`REAL` | 合成資料與真實 smoke 來源 |
| `launchElectron({ issue, label, evidence, app, vault, hidden })`、`stubDialogs(app, { open, save })`、`recordOpenExternal(app)` | 原生 Desktop（見 [Desktop](desktop.md)） |
| `trayMenu(app)`、`trayShown(app)`（`{ menu, reads, reading }`）、`clickTray(app, action)`、`windowState(app)`、`closeWindow(app)`、`notifications(app)`；handle 的 `api()`、`launchAgain()`、`exited()` | 選單列／系統匣與視窗（驗證通道，見 [features/tray.md](../features/tray.md)） |

## CLI 單步操作

```sh
V=.claude/skills/verify/scripts/verify.mjs
node $V seed --run <runDir> --subscribe 'https://www.youtube.com/@verify-a' --collect 'https://www.youtube.com/watch?v=vD000000001' --wait
node $V snapshot --run <runDir> --name N91-overview --route /documents [--theme light]
node $V state --run <runDir>
```

網址含 `?`，在 zsh 必須加引號。`seed` 走 `POST /api/url-recognitions`（`intent` 是 `subscribe` 或 `collect`）再執行辨識結果提供的 `subscribe`／`collect` 動作，與新增對話框送出的請求相同。`snapshot` 存 `<name>.png` 與 `<name>.state.json`（`apiState`）。

## 畫面上的穩定把手

- 頁面根元素 `page-sources`／`page-documents`／`page-jobs`／`page-activity`／`page-settings`／`page-reader`／`page-source-detail`；側欄 `nav-sources`、`nav-documents`、`nav-jobs`、`nav-activity`、`nav-settings`。路由 `/`、`/documents`、`/documents/<id>`、`/jobs`、`/activity`、`/settings`、`/sources/<type>/<id>`。
- 新增：訂閱頁 `add-subscription` → `add-item-youtube-channel`／`add-item-rss-feed`；文件頁 `add-document` → `add-item-url`。對話框 `add-dialog`、`add-url`、`add-confirm`（文字「加入」或「訂閱」且 enabled 才可按）、`add-mismatch`、`add-switch`、`add-unsupported`；單篇卡片的標題 `recognition-title`，網頁宣告 feed 時的 `add-alternative` 與 `add-alternative-switch`（`data-switch-to` 是切換後的對話框）。
- 其餘見各功能檔。優先用 `data-testid` 與 role＋名稱，不用座標。
