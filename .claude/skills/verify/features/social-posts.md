# 社群貼文

把客戶端讀好的 X、Threads 與 Facebook 貼文存成文件，在 App 裡篩選、閱讀與搜尋。

## Entry points

- 以 Extension 金鑰或 Agent 金鑰呼叫 `POST /api/posts`。
- Chrome／Edge 在 X、Threads 的單篇貼文頁開啟擴充功能 popup，見 [瀏覽器擴充功能](browser-extension.md)。
- 文件頁的來源選單與列表、閱讀頁。

## Sub-features

- `post-save`：保存三個平台的貼文，同一則再送回報已存在，刪除後再送重新收集。
- `post-read`：閱讀頁顯示多則內文、引用、回覆對象連結，圖片與影片是可以點的文字連結；內文沒有讀全時在細節列標示。
- `post-find`：來源選單依三個平台與作者篩選，全文搜尋找得到內文。

## Gotchas

- 在 App 貼上這三個網站的網址，或以 `POST /api/pages` 送出它們的頁面，得到的是 `web` 類型的文件，不是貼文。
- 閱讀頁的連結平點不開啟，要按住修飾鍵；圖片連結指向外部網站，驗證時檢查開啟的網址，不等頁面載入。
- 貼文不建立工作，也沒有訂閱，所以帶底色的類型徽章目前不會出現在貼文的畫面：文件列表只有類型名稱，閱讀頁是單色圖示，記錄頁的完整事件是上色的圖示。

## Regression flows

沒有已收錄的流程。

## Backlog

沒有待補項目。
