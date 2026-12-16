# 收集網頁

從網址擷取一般網頁正文存成文件；網頁宣告 RSS 或網址本身是 RSS 時可切換為訂閱。

## Entry points

- 文件頁右上「新增」→「網址」（含空清單中央入口）。
- 瀏覽器擴充功能送出目前頁面（見 [browser-extension.md](browser-extension.md)）。

## Sub-features

- `web-add`：加入一般網頁（含選正式／草稿與 canonical 正規化）並出現在文件列表。
- `web-feed-offer`：網頁宣告 RSS 時提供切換為訂閱 RSS 並保留網址。
- `web-feed-url`：貼上 RSS 網址時提示改為訂閱並停用加入。
- `web-fail`：辨識階段無法讀取時直接阻擋加入；擷取階段無正文或失敗時進工作頁失敗區。
- `web-read`：閱讀頁顯示擷取正文與原始網頁連結。

## Gotchas

- 同一網址（含追蹤參數與 canonical 變體）會去重並保留原狀態，測新建須換路徑；垃圾桶內的網頁再次加入會重新收集並移出垃圾桶，永久刪除後不提供重新收集。
- `404`／`403`／`application/pdf`／`503` 在加入對話框的辨識階段（`POST /api/url-recognitions`）即顯示錯誤並停用加入按鈕，只有無正文頁面（`kind: 'nav'`）會經畫面進工作頁失敗區；要測前四類在失敗區呈現須經 `POST /api/items` 送出或辨識後再注入失敗。
- 合成網頁與 feed 共用 feeds port，網頁通道每次請求間隔 100–250 ms（正式版 1–3 秒）。

## Regression flows

- `workspace-content`：`web-add`

## Backlog

- `web-feed-offer`：畫面切換為訂閱 RSS 的流程。
- `web-feed-url`：畫面顯示停用狀態與切換訂閱。
- `web-fail`：辨識階段停用與工作頁失敗列原因呈現。
- `web-read`：閱讀頁正文與原始網頁連結。
