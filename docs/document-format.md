# 文件格式

本文件描述 `src/domain/vault/documents/document-file.ts` 寫出與讀取的文件檔（由 `markdown-vault.ts` 使用）。共用欄位由它寫入，來源專屬的欄位由各來源類型的 frontmatter codec（plugin 定義的 `frontmatter.write`／`read`）寫入與讀出。

## 身分與保存

每份文件是 UTF-8 Markdown，前方為 YAML frontmatter。檔案位於 `<vault>/documents/<來源類型>/<來源 ID>.md`，文件 ID 為 `<來源類型>:<來源 ID>`。來源 ID 必須符合該類型的格式（`src/domain/vault/documents/document-paths.ts`），不符的檔案不是文件：

| 來源類型 | `type` | 來源 ID |
| --- | --- | --- |
| `youtube` | `Transcript` | 影片 ID（11 個 `[A-Za-z0-9_-]` 字元） |
| `rss` | `Article` | 訂閱 ID 與文章在 feed 中的識別合併後取 SHA-256 的前 16 個十六進位字元；訂閱 ID 是 feed 網址的同一種雜湊 |
| `web` | `Article` | 正規化後的網址取 SHA-256 的前 16 個十六進位字元，規則見下方「網頁」 |
| `note` | `Note` | 建立時隨機產生的 16 個小寫十六進位字元，跟 Vault 裡與垃圾桶、已清除紀錄中的 ID 都不重複，所以兩台裝置各自寫的筆記匯入彼此時不互相覆蓋 |
| `file` | `File` | 原始檔案位元組的 SHA-256 前 16 個小寫十六進位字元；相同內容即使檔名不同也共用同一份文件，重複加入不覆寫 |
| `x`、`threads`、`facebook` | `Post` | 平台的貼文編號：X 是 1 到 20 位數字；Threads 是 5 到 64 個 `[A-Za-z0-9_-]` 字元；Facebook 是 5 到 160 個同樣的字元，例如數字編號或 `pfbid…` |

筆記是使用者在 App 裡寫的文件（`POST /api/documents`），本機檔案是使用者或 Agent 匯入的檔案（`POST /api/files`），兩者都不從網址收集：沒有 `resource`、`collector.publisher` 與 `collector.published_at`，筆記的 `collector.collected_at` 是建立時間，`collector.content_extent` 是 `full`，`status` 是建立或加入時選的狀態。檔案文件另在 `collector.file` 記錄 `file_name`、`original_format` 與 `size_bytes`。

收集到已有文件的項目時回傳既有文件，不覆寫內容。刪除的文件以同樣的格式搬到 `<vault>/.trash/<來源類型>/<來源 ID>.md`，見 [儲存與搜尋](storage-and-search.md#刪除文件)。

| 欄位 | 寫入行為 |
| --- | --- |
| `type` | 該來源類型的文件類型，見上表 |
| `title`、`resource` | 標題與來源 URL。RSS 與網頁沒有標題時寫「無標題」；RSS 文章沒有連結時 `resource` 是 feed 網址；網頁的 `resource` 是採用的 canonical 網址；社群貼文的 `resource` 是貼文網址。筆記沒有 `resource` |
| `tags` | 初始為空陣列 |
| `status` | 文件狀態：`draft`（草稿）或 `published`（正式）。訂閱檢查收集的文件寫該訂閱設定的 `documentStatus`，單篇收集寫請求選的狀態，沒有選時寫 `published`；文件已存在時不改它。沒有這個欄位或值不是這兩者的文件是正式 |
| `collector.id` | 文件 ID |
| `collector.source`、`collector.source_id` | 來源類型與來源 ID |
| `collector.publisher` | 發布者名稱：YouTube 是頻道名稱，RSS 是 feed 標題，網頁是網站名稱，沒有時是去掉 `www.` 的網域，社群貼文是作者名稱；筆記沒有這個欄位 |
| `collector.publisher_id` | 有取得時保存：YouTube 是頻道 ID，RSS 是訂閱 ID，網頁是去掉 `www.` 的網域，社群貼文是轉成小寫的作者帳號 |
| `collector.published_at` | 有取得發布時間時保存，未知不以收集時間代替 |
| `collector.collected_at` | 收集時間，筆記是建立時間，ISO 8601 |
| `collector.updated_at` | 程式修改文件的時間，例如變更 `status`、編輯標題或正文、從垃圾桶還原，ISO 8601；收集時不寫入，沒有這個欄位表示文件自收集後沒有被程式修改 |
| `collector.deleted_at` | 只在垃圾桶的檔案：刪除時間，ISO 8601；還原時移除 |
| `collector.content_extent` | 保存的內容範圍：`full`、`summary`（feed 只提供摘要，閱讀頁顯示「只有摘要」），或 `partial`（社群貼文的內文沒有全部讀到，閱讀頁顯示「內文不完整」）。其他值讀成 `full`。YouTube 一律是 `full`，表示保存了完整字幕，不表示收集了字幕以外的內容；網頁一律是 `full`，付費牆只露出開頭的文章存的是看得到的部分 |
| `collector.subtitle` | 只有 YouTube：`language_code`、`language_name`（有取得時）與 `kind`（`manual` 或 `automatic`） |
| `collector.file` | 只有本機檔案：`file_name`（原始檔名）、`original_format`（原始副檔名）與 `size_bytes`（原始檔案位元組數） |
| `collector.source_tags` | 初始為空陣列 |

寫出 frontmatter 時，`collector` 下的核心保留鍵（`id`、`source`、`source_id`、`publisher`、`publisher_id`、`published_at`、`collected_at`、`updated_at`、`content_extent`、`source_tags`、`deleted_at`）由核心產生與維護，來源 codec 回傳的同名鍵一律略過，不覆寫也不混入。

YouTube 的正文是整理過空白與段落的字幕文字，保留原文，不做摘要或改寫，不含逐句 timestamp。字幕是純文字，寫入時轉成顯示原字的 Markdown，見下方「純文字」。RSS 的正文是文章 HTML 轉成的 Markdown。網頁的正文是擷取出的文章主體（去掉導覽、廣告、留言等區塊）轉成的 Markdown，轉換方式與 RSS 相同；擷取不到夠長的正文時，改用頁面 JSON-LD 宣告的 `articleBody`，每行一段。轉換時去掉圖片與只包著圖片的連結：Reader 不載入外部圖片，留下的圖片標籤只會顯示成破圖，使用者在所見即所得的編輯器裡也刪不乾淨；新聞圖片的說明通常另有一段圖說文字。

## 純文字

字幕與社群貼文是純文字，由 `src/shared/documents/document-text.ts` 的 `escapeMarkdownText` 轉成 Markdown，以 Markdown 呈現時顯示原字；列表節錄與搜尋片段以同檔的 `markdownToPlainText` 還原。

- Markdown 語法字元加上跳脫，例如 `28\*28`、`\<b\>`、`\&amp;`、行首的 `\#`、`1\.` 與 `\---`。
- 段落內的換行寫成行尾的 `\`，空行分隔段落；連續多個空行視為一個，每行開頭與結尾的半形空白不保留。
- http(s) 網址寫成 `<網址>`，顯示完整網址並且可以點；網址裡的 `_`、`*`、`&` 不跳脫，讀檔案的程式拿到的就是原網址。沒有協定的 `www.` 網址與其他協定照一般文字跳脫。

## 社群貼文

X、Threads 與 Facebook 共用一種文件，由 `src/domain/sources/social/` 把 `POST /api/posts` 收到的一份貼文轉成。標題依序取長文章的標題、第一行有字的內文（超過 80 字時截短並加上 `…`）、「某某的貼文」。正文依序是：

1. 貼文是回覆時，一行 `回覆：[對方的貼文](網址)`；不收對方的內文。
2. 每一項內容：文字，接著一行圖片與影片的連結（`[圖片](網址)`、`[影片](網址)`，同一項有多個時加上編號），再接外部連結（卡片標題一行、網址一行）。文字裡已有的網址不再列一次。
3. 引用的貼文，整段是引言：第一行是作者與 `[原貼文](網址)`，之後與一項內容相同；作者未知時寫「引用的貼文」。

圖片與影片只有文字連結，閱讀時不載入外部圖片。同一平台的同一個貼文編號是同一份文件。

已知限制：

- 平台給同一則貼文不同編號時（Facebook 會這樣），存成兩份。
- Threads 與 Facebook 的編號區分大小寫；檔案系統不分大小寫時（macOS 與 Windows 的預設），只差大小寫的兩個編號共用一個檔名。
- 圖片與影片的網址由平台決定，可能在一段時間後失效。

## 網頁

網頁的網址先以 WHATWG `URL` 解析（主機轉小寫、去掉預設 port），再以 `normalize-url` 去掉 `#` 之後的部分與 `utm_*`、`fbclid`、`gclid` 參數。正規化後的網址也是實際下載的網址，所以保留 `www.`、結尾的 `/`、其餘參數的順序與目錄索引檔名，這些都可能讓伺服器回不同的內容。`normalize-url` 一定會合併路徑中連續的 `/` 並統一 percent-encoding 的寫法，這兩項無法關閉，少數把它們當成不同網址的網站會讀到另一頁。同一個正規化網址只存一份，再次加入回傳既有文件、不再下載。

頁面宣告的 canonical 網址只在協定是 http／https、主機與實際抓到的網址相同（忽略開頭的 `www.`），而且不是在非首頁的網址上指向首頁（路徑 `/`）時採用，否則用實際網址。頁面可以宣告任意 canonical，直接採用會讓惡意頁面頂替已保存的文章；有些網站讓每一頁的 canonical 都指向首頁，採用它會把所有文章當成首頁那一份。經網址辨識加入或以 `POST /api/pages` 送出 HTML 時以採用的 canonical 網址算 key，同一篇文章換了網址也只存一份；直接以 `POST /api/items` 加入時以送來的網址算。`POST /api/pages` 擷取不到標題時改用請求帶來的 `title`（去掉控制字元與換行並限制長度），仍沒有時為「無標題」。

網頁先依 HTML 規格解析（夾在 `</head>` 與 `<body>` 之間的元素算進正文所在的 body，與瀏覽器相同），再以 Mozilla Readability 找出正文。標題、網站名稱與發布時間取 Readability 讀到的值（它讀 `og:` 標籤、JSON-LD 與 `<title>`），讀不到時取 JSON-LD 的 `headline`、`publisher.name` 與 `datePublished`；網站名稱都沒有時是去掉 `www.` 的網域。標題前後以分隔符號（`|`、`｜`、`–`、`·` 等，或前後有空白的 `-`、`/`）接著網站名稱時，去掉網站名稱；`Breaking-News` 這種詞裡的 `-` 不算分隔。正文由 Readability 取出，去掉後少於約 200 字時，改用 JSON-LD 類型為 `Article`、`NewsArticle` 或 `BlogPosting`（含 `@graph` 中的）的 `articleBody`；`articleBody` 含 HTML 標籤時取其文字，否則照原文使用。也不夠時判定找不到正文；巢狀太深、解析時超出呼叫堆疊的頁面（標記或 JSON-LD）同樣判定找不到正文。

已知限制：

- 同一篇文章經 RSS 收過、再以網址加入時存成兩份，兩者的來源類型不同。
- 少數列表式的頁面（例如一頁有多則公告或推薦清單比正文長）會擷取到另一段內容，存下的不是那篇文章。
- 正文後面的「相關文章」「推薦閱讀」清單可能跟著存進文件。
- 以 CSS 隱藏的文字仍算正文。
- 接近 5 MB 上限的頁面擷取約需兩秒，這段時間 server 不回應其他請求。

## 讀取

reader 接受 YAML 物件且 `collector.source` 是已登錄來源類型、`type` 等於該類型文件類型的檔案，並驗證 `title` 為字串，`collector.id`、`collector.source_id` 與 `collector.collected_at` 為非空字串，其餘選填欄位型別不符時略過；匯出檔還原另有語意驗證，見 [儲存與搜尋](storage-and-search.md#匯出檔)。

對外的文件是固定欄位投影：`id`、`type`、`sourceType`、`sourceId`、`sourceUrl`、`title`、`publisher`、`publishedAt`、`collectedAt`、`status`、`contentExtent`、`details`，單份讀取另有 `updatedAt`（`collector.updated_at`，沒有時是 `collector.collected_at`）、`revision`（該 `.md` 檔案以 UTF-8 讀出之完整文字的 64 字元小寫 SHA-256 hex，含 frontmatter 與正文，不含檔案路徑）與正文；列表與垃圾桶不含 `revision`。`contentExtent` 在列表、搜尋命中與垃圾桶清單為 null，單份讀取為 `full`、`summary` 或 `partial`。`details` 承載由各來源類型的 frontmatter codec 讀出的來源專屬資訊，無細節時為 null：YouTube 為字幕語言與種類（`languageCode`、`languageName`、`subtitleKind`），本機檔案為原始檔案資訊（`fileName`、`originalFormat`、`sizeBytes`）。沒有 `publisher_id` 的文件以 `publisher.id: null` 呈現；沒有 `resource` 的文件 `sourceUrl` 是 null，沒有 `collector.publisher` 的文件 `publisher` 是 null。未知的 frontmatter 不透過 API 呈現；讀取不改寫檔案，未知欄位保留在 Vault。

只有檔名是 `documents/<來源類型>/<來源 ID>.md` 的檔案是文件；Vault 資料夾中的其他檔案不屬於知識庫，程式不讀取，也不放進匯出檔。文件檔讀不出這個格式，或 frontmatter 的 ID 與檔名不符時，列表與匯出失敗並指出該檔案。

列表依 `collected_at` 由新到舊排列，同時最多讀取 16 個文件檔，讀檔佔用的記憶體不隨 Vault 大小增加。來源統計依來源類型與 `publisher_id` 計算篇數；發布者名稱取訂閱的名稱，訂閱已移除時取移除紀錄的名稱，都沒有時取該發布者最近收集的文件的 `collector.publisher`；沒有 `publisher_id` 的文件歸為未知發布者；沒有發布者的文件（筆記）只計入類型的篇數，不列發布者。

## 修改

Vault 寫入邊界見 [儲存與搜尋](storage-and-search.md#保存責任)。

變更狀態、編輯標題、刪除或還原時，frontmatter 解析為資料物件、套用變更後，以與建檔一致的固定欄位順序整段重新序列化：頂層依序為 `type`、`title`、`resource`、`tags`、`status`、`collector`，其餘未知欄位維持原相對順序接在後面；`collector` 依序為 `id`、`source`、`source_id`、`publisher`、`collected_at`、`updated_at`、`deleted_at`、`content_extent`、來源專屬細節與未知欄位（維持原相對順序），最後為 `source_tags`、`publisher_id`、`published_at`。不認得的欄位以一般 YAML／JSON 值（字串、安全範圍內的數字、布林、null、陣列、物件）保留，不保留手寫 YAML 註解、額外排版或特殊型別（如自訂 tag、二進位）；對 App 寫出的檔案，未變更的欄位行內容保持一致，正文未改時逐位元組保留。狀態已相同時不寫檔。

編輯標題與正文時，frontmatter 更新 `title` 與 `collector.updated_at`；編輯可以同時帶狀態（例如存檔並發布），標題、正文與 `status` 在同一次寫檔改變。正文以頂層的 Markdown 區塊（段落、標題、清單、表格、程式碼區塊、HTML 等）比對原檔與送來的正文：每個區塊經 Markdown 解析再序列化後相同就算沒有改，兩邊依序取最長的共同區塊。沒有改的區塊照抄原檔的位元組，原檔中相鄰的兩個沒改區塊之間的空行也照抄；改過、新增的區塊與它們前後的空行用送來的寫法，刪除的區塊拿掉；正文前後的空行沿用原檔。所以編輯器重新序列化的整份正文送回來時，字幕的跳脫字元、清單符號與表格排版只在改過的段落改變。清單與表格是一個區塊，改其中一項時整個清單或表格換成送來的寫法。編輯標題、正文與變更狀態都必須攜帶讀取時取得的 `revision`。服務在單篇獨佔鎖內先核對檔案目前的 `revision`，不符時立即以 `document_changed` 拒絕（即使送來的標題、正文與狀態與目前相同也不回傳成功），寫入時 Vault 在獨佔寫入鎖內只讀一次磁碟檔案並再次以該份文字的 SHA-256 核對 `revision`，不符同樣拒絕，不寫檔也不更新目錄與索引。`revision` 相符且標題相同、正文比對後沒有區塊改變、狀態也相同時不寫檔，`collector.updated_at` 與 `revision` 不變；內容相同而狀態不同時只更新 `status` 與 `collector.updated_at`。

文件的修改時間是 `collector.updated_at`，沒有時是 `collector.collected_at`；匯入合併以它和另一台的修改時間或刪除時間比較，較新的為準。比較內容時忽略這兩個時間與序列化差異，所以兩台各自收集的同一個項目內容相同。

文件欄位、來源身分、垃圾桶或已清除紀錄的定義與 reader、writer、匯出檔還原及合併一起修改並驗證。
