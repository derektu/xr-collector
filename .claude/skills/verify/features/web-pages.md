# 收集網頁

使用者在文件頁「新增」→「網址」貼上一般網頁的網址並按「加入」，App 讀取網頁、擷取正文存成一份文件，出現在文件列表與閱讀頁。網頁宣告了 RSS 時，辨識卡片多一行可改為訂閱；網址本身是 RSS 時，對話框提示改為訂閱。

## Sub-features

- `web-add`：文件頁「新增」→「網址」→ 貼網頁網址 →「加入」，文件出現在文件列表。
- `web-feed-offer`：網頁宣告 feed 時，辨識卡片顯示「這個網站有 RSS」＋「改為訂閱」，「加入」仍可按；按「改為訂閱」切到訂閱 RSS 的對話框，網址保留。
- `web-feed-url`：貼 RSS feed 網址時顯示「這是 RSS，要改為訂閱嗎？」，「加入」停用。
- `web-fail`：找不到網頁、網站拒絕讀取、不是網頁、找不到正文、連不上，工作頁「失敗」區各自顯示原因。
- `web-read`：閱讀頁顯示擷取的正文，原始連結按鈕為「開啟原始網頁」。

## How to get to it (user POV)

- 文件頁右上「新增」→「網址」；空知識庫另有相同的新增入口 `add-document-empty`。

## Driving it with verify

Preconditions:

- 基準狀態。合成網頁 `<feedsOrigin>/news/web-1`（`kind: 'article'`，宣告 `/feed.xml`，canonical 是自己）。其他網頁以 `instance.updateCatalog` 加進 `feeds`：`{ kind: 'article', title }` 是一般文章，`{ kind: 'nav', title }` 是只有導覽的頁面，`{ status: 404 | 403 | 503, body, contentType: 'text/html' }`、`{ body, contentType: 'application/pdf' }` 是失敗情境。

- **開對話框。** `add-document` → `add-item-url`，`add-url` 填 `<feedsOrigin>/news/web-1`。
- **辨識。** 等 `add-confirm` 為「加入」且 enabled，`data-action` 是 `collect`。`recognition-title` 是網頁標題「【合成】網頁文章」；`add-alternative` 出現，`add-alternative-switch` 的 `data-switch-to` 是 `rss-feed`。
- **改為訂閱。** 點 `add-alternative-switch`：標題變「訂閱 RSS」，網址保留，辨識結果是 `/feed.xml` 的訂閱卡片，`add-confirm` 的 `data-action` 是 `subscribe`。
- **feed 網址。** 「加入網址」對話框填 `<feedsOrigin>/feed.xml`：`add-mismatch` 出現，`add-confirm` disabled，`add-switch` 切到訂閱。
- **加入。** 點 `add-confirm`，對話框關閉；`GET /api/documents?sourceType=web` 出現這份文件，`sourceUrl` 是去掉追蹤參數與 `#` 的 canonical 網址；文件列表有 `a.document-row[href="/documents/<id>"]`。
- **失敗。** 對失敗情境的網址重複加入；工作頁 `jobs-failed` 各列顯示原因，`GET /api/jobs/overview` 的 `failed[].error.code` 依序是 `page_not_found`、`page_refused`、`not_web_page`、`no_content`、`network_error`（503 自動重試兩次後才失敗）。
- **閱讀。** 開文件：`reader-body` 有合成正文的段落，沒有導覽列與頁尾的文字；`reader-source-link` 指向 canonical 網址。
- **副作用。** run 目錄 `vault/documents/web/<16 碼>.md`，frontmatter `collector.source` 是 `web`、`content_extent` 是 `full`。

## Gotchas

- 同一網址（含追蹤參數、canonical 變體）只收一次；需要新文件就換路徑。
- 合成網頁與 feed 同在 feeds port，`publisher_id` 是 `127.0.0.1`。
- 網頁通道每次請求之間等 1–3 秒（合成資料 100–250 ms）。

## Regression flows

- `workspace-content`：斷言 `web-add`。帶追蹤參數加入合成網頁文章，文件的來源網址是 canonical 網址，文件列表有這一列。

## Backlog

- `web-feed-offer`：「改為訂閱」切換後的訂閱卡片；網址辨識的類型分派由 `tests/transport/server/routes/subscriptions.web.test.ts` 保護，切換的目標由 `tests/transport/web/adding/add-menu.test.ts` 保護。
- `web-feed-url`：feed 網址的停用狀態；辨識結果由 `tests/transport/server/routes/subscriptions.web.test.ts` 保護。
- `web-fail`：工作頁失敗列的原因文字；錯誤碼與自動重試由 `tests/transport/server/routes/subscriptions.web.test.ts` 保護。
- `web-read`：閱讀頁的正文與「開啟原始網頁」。
