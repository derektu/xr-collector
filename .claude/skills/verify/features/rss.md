# RSS

訂閱 RSS 2.0／RDF／Atom feed 或從網頁探索宣告的 feed，定期收集新文章存進知識庫，並獨立處理各網站的限流與錯誤。

## Entry points

- 訂閱頁「新增訂閱」→「RSS」。
- 文件頁「新增」→「網址」貼 feed 網址提示改為訂閱，或貼宣告 feed 的網頁按「改為訂閱」。

## Sub-features

- `rss-add-feed`：直接以 feed 網址建立 RSS 訂閱。
- `rss-add-page`：從一般網頁的 `<link rel="alternate">` 探索並訂閱宣告的 feed。
- `rss-atom`：支援 RSS 2.0、RDF 與 Atom feed。
- `rss-articles`：文章轉 Markdown 入庫與閱讀頁呈現（僅有摘要時標示「只有摘要」並提供原始文章連結）。
- `rss-check`：後續檢查只收新文章。
- `rss-failure`：5xx 與連線錯誤於工作頁「進行中」重試；404／410／429／非 feed 記失敗並計入連續失敗；429 僅影響該訂閱，不進共用冷卻。
- `rss-settings`：詳情頁調整收集設定（含預設正式／草稿狀態）與套用到所有 RSS。

## Gotchas

- 非 YouTube 的 `http(s)` 網址只在訂閱對話框（`intent: 'subscribe'`）會直接落到 RSS；在文件頁「加入網址」（`intent: 'collect'`）會先交給網頁 plugin，內容本身是 feed 時才轉交 RSS。
- 訂閱辨識階段 feed 回 5xx 會直接顯示無法讀取、無法按訂閱；測讀取失敗須先完成訂閱再注入錯誤。
- 合成 feed 的 port 隨 slot 變動，流程一律用 `instance.feedsOrigin`，不可寫死 port；網路錯誤恢復後訂閱列可能短暫顯示排隊中，斷言須用 `waitFor`。
- 10 分鐘 feed 快取只用於擷取單篇，訂閱檢查每次都重抓 feed。

## Regression flows

- `rss-rate-limit`：`rss-atom`、`rss-check`、`rss-failure`
- `workspace-content`：`rss-add-feed`、`rss-add-page`、`rss-articles`、`rss-settings`

## Backlog

- `rss-failure`：503 恢復後同一工作完成，以及 404／410／非 feed 的代表畫面。
- `rss-add-page`：頁面宣告 canonical feed 辨識，以及文件頁貼 feed 網址切換訂閱。
- `rss-atom`：RDF feed 實際收集代表流程。
- `rss-articles`：閱讀頁「開啟原始文章」與「只有摘要」副標畫面流程。
