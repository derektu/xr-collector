# 文件、閱讀與搜尋

文件頁列出 Vault 內的所有文件（YouTube 字幕、RSS 文章與使用者寫的筆記），可依來源與狀態（正式／草稿）篩選、全文搜尋、分頁。點文件進閱讀頁看全文並直接編輯標題與內文、開原始來源、發布或改回草稿、刪除。文件頁「新增」選單的「寫筆記」開空白筆記頁。刪除的文件進側欄「垃圾桶」開啟的垃圾桶頁，可還原、永久刪除或清空；已清除的文件開啟時顯示已刪除狀態，可重新收集。

## Sub-features

- `docs-list`：列表、摘要「共 n 份文件」、每頁 20 份的分頁。
- `docs-filter`：來源選單 `documents-source`（「全部（n）」；每個類型一組，有發布者的類型先列「<類型>・全部（n）」，例如「YouTube・全部（4）」，再列各頻道與 feed、已移除的訂閱；筆記沒有發布者，只有一個「筆記（n）」）。
- `docs-search`：搜尋框，結果與「沒有符合「<搜尋詞>」的文件」。
- `docs-search-normalization`：query 與 title、publisher、body 共用完整 NFKC、ASCII 小寫、簡轉繁／繁體字形與 Unicode 空白正規化；地區用詞不互換。列表、摘要與閱讀頁顯示 Vault 原文，正文命中標記映回原始字元。
- `docs-search-fragments`：COCT 分詞後的每個中文詞或查詢片段，各自在單一欄位連續出現；多個群組採 AND，可分處不同位置或欄位。詞內任意連續片段可召回；引號要求整段正規化文字連同空白、標點連續出現。
- `docs-search-unavailable`：搜尋引擎不可用時的提示。
- `docs-status`：搜尋列下方的「全部／正式／草稿」切換 `documents-status`（各附篇數，跟著來源篩選與搜尋詞），草稿列標題前的「草稿」標記，每列 `document-more` 選單的「發布」／「改回草稿」，閱讀頁日期前的「草稿」標記與 `reader-status` 按鈕（草稿為主要按鈕「發布」，正式為一般按鈕「改回草稿」）。
- `reader-view`：閱讀頁內文、發布者、原始來源連結。筆記的發布者位置是筆記圖示與「筆記」，日期是「建立 YYYY-MM-DD HH:MM」，沒有原始來源連結；列表的來源是「筆記」，日期只有「建立 MM-DD」。開啟不存在的 ID 顯示 `reader-missing`「找不到這份文件」。
- `reader-edit`：閱讀頁直接編輯。標題是 `reader-title-input`（純文字，Enter 移到內文），內文是 `reader-body`（所見即所得，Milkdown），上方固定的 `editor-toolbar` 依序是復原、重做｜內文、H1、H2、H3｜粗體、斜體、刪除線｜項目符號清單、編號清單、核取清單｜程式碼區塊（`format-<動作>`，游標所在處的格式 `aria-pressed="true"`）。有未儲存的修改時 `reader` 的 `data-dirty` 為 `true`，按鈕列取代發布、開啟原始來源與刪除：草稿是 `reader-discard`「捨棄修改」、`reader-save`「存成草稿」與主要按鈕 `reader-publish`「發布」，正式文件是 `reader-discard` 與 `reader-save`「儲存」（存完仍是正式）；存檔按鈕的 `data-status` 是存完的狀態。⌘S 與 `reader-save` 相同；儲存失敗（例如文件已在別處修改）顯示 `reader-save-problem`，修改保留。有修改時離開閱讀頁（返回、側欄、發布者連結）先出現 `confirm-leave`「修改還沒儲存」：`leave-cancel`、`leave-discard`「捨棄修改」、`leave-save`（草稿為「存成草稿」，正式為「儲存」，`data-status` 是存完的狀態）；已經沒有未儲存的修改時，`leave-save` 直接離開。工具列提示的快捷鍵在 Mac 是 ⌘，其他平台是 Ctrl。垃圾桶裡的文件不能編輯。
- `reader-links`：內文的連結以強調色加淡底線顯示，滑過時底線變實線。一般點擊只放游標、不開啟；Mac 按住 ⌘、其他平台按住 Ctrl 時連結變成手指游標與實線底線，點擊以 `window.open(網址, '_blank', 'noopener')` 開啟（桌面版交給系統瀏覽器，只開 http／https；Web 版開新分頁）。滑鼠停在連結上約 450 ms 後，連結下方出現 `link-tip`：完整網址（`.link-tip-url`，一行，過長省略），能開啟的 http／https 連結另有「⌘＋點擊開啟」（其他平台「Ctrl＋點擊開啟」）；移開、捲動或打字時消失。垃圾桶裡的唯讀內文同樣適用。
- `note-write`：文件頁 `add-document` → `add-item-note`「寫筆記」開 `/documents/new` 的空白筆記頁（`reader` 帶 `data-new-note`），標題 `reader-title-input` 的 placeholder 是「標題」，內文是空的編輯區。按鈕是 `reader-save`「存成草稿」與主要按鈕 `reader-publish`「發布」，標題空白時不能按；第一次存檔才建立 `documents/note/<16 位十六進位>.md`，網址換成該文件的閱讀頁（取代歷史紀錄，返回回到原入口），仍可繼續編輯。有內容時離開先出現 `confirm-leave`：`leave-discard`「捨棄」不留下文件，`leave-save`「存成草稿」；沒有輸入任何內容時直接離開。沒有網路時「寫筆記」照常可用。
- `reader-delete`：閱讀頁或列表更多動作的刪除確認；確認後回原列表，文件在垃圾桶。
- `docs-trash`：側欄 `nav-trash`「垃圾桶」（不顯示份數，位在「設定」上方）開啟 `/trash` 的垃圾桶頁（`page-trash`，標題「垃圾桶」）：每列 `trash-row` 有標題，第二行是來源與「刪除日期 MM-DD」，原本是草稿時的 `trash-draft-chip`、`trash-restore`「還原」與 `trash-more` 選單的 `trash-purge`「永久刪除」；頁首右側 `empty-trash`「清空垃圾桶」；空的時只有 `trash-empty` 標題，沒有「清空垃圾桶」。文件頁的狀態篩選只有全部／正式／草稿。垃圾桶的文件開啟時，閱讀頁返回按鈕是「垃圾桶」，動作是 `reader-restore`「還原」與 `reader-purge`「永久刪除」，資訊列有 `reader-deleted-at`「刪除日期 YYYY-MM-DD」。永久刪除與清空各有 `confirm-purge` 確認（`data-kind` 為 `document` 或 `all`，`data-count` 為份數）。設定頁「知識庫」卡片的 `trash-retention`「垃圾桶保留」選 7、30、90 天。
- `reader-recollect`：能由 ID 還原來源網址的已清除文件可重新收集，目前是 YouTube；RSS 與筆記不提供此按鈕。

## How to get to it (user POV)

- 側欄「文件」（`/documents`）；刪除的文件在側欄「垃圾桶」（`/trash`）。
- 列表點標題，或直接開 `/documents/<id>`（id 如 `youtube:vD000000001`）。
- 訂閱詳情的收集文件、記錄中的文件連結也進入閱讀頁；閱讀頁的發布者仍在訂閱時可開啟該訂閱詳情。

## Driving it with verify

Preconditions:

- 基準狀態加上文件：`subscribe(instance, 'https://www.youtube.com/@verify-a')`、`subscribe(instance, '<feedsOrigin>/feed.xml')`、`collect(instance, 'https://www.youtube.com/watch?v=vD000000001')`，再 `idle(instance)`。得到 A 的 5 支、RSS 4 篇、D 1 支，共 10 份。

- **列表。** `nav-documents`。`documents-summary` 為「共 10 份文件」，`document-list` 含各標題。
- **篩選。** `documents-source` 的選項以 `locator('option').allInnerTexts()` 讀出；`selectOption` 選頻道 A 後列表只剩 A 的 5 支。
- **分頁。** 另備至少 21 份同來源文件。`documents-pagination` 的下一頁顯示第 21 份起的文件；URL 保留頁碼、搜尋與來源。第二頁開啟閱讀後按「文件」返回，保留頁碼。改來源或搜尋回第一頁；刪除最後一頁的唯一文件後回退頁碼。
- **搜尋。** `documents-search` 填「頻道 A 第 3 集」，以 `waitFor` 等到搜尋摘要與相符列表，不固定睡一秒。填不存在的詞出現 `documents-no-results`，搜尋框的 × 按鈕（`aria-label`「清除搜尋」）回相同來源的瀏覽列表。同時以 `GET /api/search?q=…` 對照。
- **文字等價與原文。** 執行 `search-normalization`：查台積電／台积电／臺積電、ＡＩ／AI、CoWoS／cowos、００５０／0050，命中同組 ID；50 不等於 0050，服务器不替換為伺服器。純 Unicode 空白回到瀏覽。檢查簡體正文的原文 mark、ﬃ→ffi 的長度映射，並開 Reader 比對簡體、連字與 emoji。
- **詞界與連續片段。** 半導／導體找到半導體，股找到個股，金找到現金流量；觀光不能從直觀與賣光、觀 光、觀、光或分散於不同欄位的觀與光拼成。無空白的「離岸風電」依 COCT 得到多詞 AND，可命中「離岸設備帶動風電」；`"離岸風電"` 則要求字面連續。顯式「半 導」是兩個 AND 群組，與單一片段「半導」不同。`"半導體、個股"` 與 `"半導體 個股"` 的分隔字元須分別符合原文。
- **召回與條件。** 用 21 份同來源「晶片」文件查片段「晶」，UI 依來源篩選後兩頁為 20＋1，ID 不重複、total 為 21；另以 API 單獨驗日期排除。逐題從 run-private UI 取得 Agent 連線資料，對照授權 Agent 的完整回應，重啟後重新取得連線資料。
- **草稿與正式。** 前置狀態以預設的正式收集：`documents-status-all`／`-published`／`-draft` 的 `.count` 為 22／22／0。D 的影片列 `document-more` →「改回草稿」（`document-status-action`），該列標題前出現 `document-draft-chip`，篇數變 22／21／1，Vault frontmatter 的 `status` 為 `draft`、`collector.updated_at` 寫入、正文雜湊不變。按「草稿」只剩這一列，網址帶 `status=draft`；來源選 RSS 時沒有結果，RSS 的篇數 0／16；搜尋 D 的標題仍找到它。開啟它：`reader-draft-chip` 在日期前，`reader-status` 是主要按鈕「發布」；按下後標記消失、按鈕變一般按鈕「改回草稿」，API 與 Vault 為 `published`。返回列表不必重新整理，篇數回到 22／22／0。
- **閱讀。** 點 A 第 1 集。`reader-body` 含「【合成字幕】」，`reader-publisher` 顯示頻道，`reader-source-link` 指向影片網址。
- **編輯。** 執行 `document-editing`：收一支 D 的影片，把正文換成含 `\>\>`、`\[music\]`、表格、`~~~` 程式碼區塊、HTML 與清單的內容，在閱讀頁點段落打字，`reader` 的 `data-dirty` 變 `true`；⌘S 後讀 Vault 檔案，只有那一段改變、frontmatter 只多 `collector.updated_at`，`GET /api/search` 找得到新字。工具列以 `format-h2`、`format-bullet`、`format-bold` 套用後存檔，檔案有 `## `、清單與 `**`。離開確認的三個選項、`reader-discard` 回到儲存的內容，以及編輯中以 `PATCH /api/documents/:id` 改同一份後按儲存出現 `reader-save-problem`、檔案是 API 寫入的版本。
- **寫筆記。** 執行 `note-writing`：文件頁新增選單的「寫筆記」，空白筆記頁在存檔前 Vault 沒有筆記檔；填標題與內文按 `reader-save`，網址換成 `/documents/note%3A…`，Vault 多一份 `status: draft`、沒有 `resource` 的筆記，`GET /api/documents` 的 `statusCounts.draft` 與列表的 `documents-status-draft` 篇數加一。開啟它改內文後按 `reader-publish`，API 與 Vault 都是 `published`、內容有改過的字。另開一份打字後返回，`leave-discard` 後文件數與筆記檔數不變；沒輸入就返回不出現 `confirm-leave`。
- **刪除。** `reader-delete` → `confirm-delete-document`，先取消確認仍可閱讀，再按「刪除」。畫面返回原入口，文件從列表與搜尋消失，檔案搬到 `vault/.trash/<type>/<id>.md`（frontmatter 有 `collector.deleted_at`）。重新開啟同一 ID 顯示垃圾桶裡的閱讀頁。列表每列的 `document-more` →「刪除」也有相同確認。
- **垃圾桶。** `nav-trash` 開啟垃圾桶頁，網址是 `/trash`；垃圾桶裡的文件不論從哪裡開啟，側欄都標示「垃圾桶」，返回、還原或永久刪除後回到 `/trash`（從垃圾桶頁開啟的回上一頁）。`trash-restore` 或閱讀頁 `reader-restore` 還原後文件回到 `vault/documents/` 與索引。`trash-purge`／`empty-trash` 的確認按取消不送出 `DELETE /api/trash…`；確認後檔案離開 `.trash/`，`vault/settings/purged-documents.json` 多一筆。改 `trash-retention-days` 後 `GET /api/trash-retention` 讀到新值，`vault/settings/trash.json` 寫入。
- **重新收集。** 永久刪除後開啟該 YouTube ID 顯示 `reader-deleted`，點 `reader-recollect`，完成後 `reader-body` 再次出現，已清除紀錄移除。已清除的 RSS ID 不提供此按鈕。
- **搜尋索引設定。** 設定頁 `settings-search-index` 的 `search-index-state` 顯示索引狀態；背景收集新增文件後，「已索引 N 份／知識庫 M 份」在搜尋狀態改變時（change feed 的 `search`）重新讀取，不必離開頁面。
- **重建索引。** 設定頁按「重建索引」（`search-rebuild`），等 `search-index-state` 的 `data-state` 回到 `ready`（「就緒」）；與 `GET /api/search/status` 的 `status` 物件比對，索引筆數應等於 Vault 文件數，Vault 文件內容不變。索引與 Vault 篇數不同時，卡片提示可以重建。
- **搜尋不可用。** 搜尋 API 回 `search_unavailable` 時，`search-unavailable` 提示保留搜尋字串，下方退回相同來源的 Vault 瀏覽列表，仍可閱讀；「前往設定」開啟索引設定。路由 stub 可證明此 UI 分支，回報須明說未造成真實引擎故障。

## Gotchas

- 搜尋走 Meilisearch，寫入後有短暫的索引延遲；斷言用 `waitFor` 而不是固定等待。
- 中文精簡引擎在啟動時讀外置的 `resources/search/coct-main.txt`。詞庫缺檔、不是 UTF-8、格式錯誤（含重複詞）或 Meilisearch `--version` 與 pin 不符時，App 不啟動引擎，搜尋狀態為 `unavailable`，設定頁顯示「無法啟動搜尋引擎。」且沒有「重建索引」，原因只寫進程式記錄，App 其他功能照常。索引目錄是 `<搜尋資料目錄>-<Vault 雜湊>-v<SEARCH_INDEX_VERSION>`，啟動時刪除同一 Vault 其他版本的目錄；何時調版本見 [docs/storage-and-search.md](../../../../docs/storage-and-search.md) 的「索引版本」。UI 流程不修改共用詞庫；壞資源與啟動失敗使用獨立 profile／資源副本驗證。
- 正文摘要才有 mark；只命中標題或發布者時，可顯示未標記的正文摘要。完整詞優先的固定案例不能當成所有查詢的相關性保證：合格的 Meili 結果在前，片段補回結果依當次投影順序接續。完整重建後同級片段的相對順序可能改變；記錄重建前後順序，另驗重啟沿用投影的順序。Latin typo／prefix 沿用 Meili，中文不加名稱錯字或公司別名擴張。
- `page-documents` 出現只代表已切回頁面；截取刪除後的列表前，等摘要與來源選單的文件數完成更新，避免把載入中的畫面當成完成證據。
- `documents-source` 是原生 `<select>`，展開的選單截不到；把選項文字寫進 observations，必要時在頁面加一個標示「驗收註記」的浮層再截圖，截完移除。
- 垃圾桶內與已清除的項目會讓後續訂閱檢查略過該影片；之後的 scenario 依賴同一支影片時改用別支。
- `state.vault.documents` 含 `.trash/` 的檔案；只算文件時用 `flows/lib/document-ids.mjs` 的 `vaultIds`，垃圾桶用 `trashedIds`。
- 編輯區是 Milkdown 非同步掛上的 ProseMirror 元素，`reader-body` 出現前不能點；點段落用 `[data-testid="reader-body"] p` 加文字定位，`Meta+ArrowRight` 移到該行結尾（Mac 的 `End` 不移動游標）。編輯區的 `reader-body` 是 contenteditable，`innerText` 照常讀得到內文。
- `--vault none` 是尚未選 Vault 的 onboarding；已就緒但零文件的 Vault 才顯示 `documents-empty-vault`，內有 `add-document-empty` 新增入口。
- 已清除紀錄以 `sourceType` 與 `sourceId` 辨識文件，不直接儲存 UI 的完整文件 ID。

## Regression flows

- `core-journey`：斷言 `docs-list`、`docs-filter`、`docs-search`、`reader-view`、`reader-delete`。6 份文件的列表、頻道 A 篩選、搜尋無結果與命中（畫面、API、標示），從結果閱讀（內文、發布者連結、原始來源），閱讀頁刪除先取消再確認，API、Vault、索引只少這一份且它在 Vault 的垃圾桶。
- `subscription-remove`：斷言 `docs-filter`、`reader-view`。移除訂閱並保留文件後，來源選單列出這個已移除的訂閱且 API 標示已移除與份數，篩選列出全部文件，閱讀頁可讀且發布者不再是連結。選項文字「<標題>・已移除（n）」在 tests/transport/web/documents/document-presentation.test.ts。
- `documents-reader-search`：斷言 `docs-list`、`docs-search`、`docs-status`、`reader-delete`、`docs-trash`、`reader-recollect`。以 22 份合成文件驗列表與第二頁，頁碼記在網址、閱讀後返回同一頁、搜尋從第一頁開始；從列選單改回草稿（標記、篇數、Vault 只改狀態與修改時間），草稿篩選與來源、搜尋一起作用，閱讀頁兩種狀態的標記與按鈕，發布後回列表篇數已更新；從搜尋結果刪除後回文件頁並保留搜尋詞，直接開刪除的文件顯示垃圾桶裡的閱讀頁、不能編輯、側欄標示「垃圾桶」，返回鈕到 /trash；側欄「垃圾桶」開啟 /trash，標題「垃圾桶」、列出刪除的文件與「清空垃圾桶」；閱讀頁「還原」後回到 /trash（空的時沒有「清空垃圾桶」），列上的「還原」也讓文件回到 Vault 與索引；列選單的「永久刪除」先取消（不送出、Vault 不變），再從閱讀頁「永久刪除」確認後回到 /trash、檔案移除並留下已清除紀錄；「清空垃圾桶」的確認（類型為全部，帶出份數）先取消再確認，每份都有已清除紀錄；設定頁改保留天數後 API 讀到新值；開啟已清除的影片從畫面重新收集，已清除紀錄移除。
- `document-editing`：斷言 `reader-edit`、`reader-links`。打字後按鈕列換成捨棄與儲存，⌘S 儲存後重新載入看到新內容、Vault 檔案只有編輯的段落改變（跳脫字元、表格、程式碼區塊、HTML、清單照抄）、frontmatter 只多修改時間、搜尋找得到新字；工具列的 H2、項目符號清單、粗體在游標處標示並存成對應的 Markdown；捨棄修改回到儲存的內容；離開確認的取消、捨棄修改、儲存各自生效；編輯中被 API 修改時儲存顯示錯誤、修改保留、檔案是 API 的版本；儲存途中再打的標題仍是未儲存；確認框開著時以 ⌘S 存好後「儲存」直接離開；編輯中文件在別處被刪除後離開不再詢問；內文連結一般點擊不開啟、游標留在內文，⌘／Ctrl＋點擊以網址呼叫 window.open，停留時網址卡片顯示完整網址、打字時消失。區塊保留的規則與 API 的檢查在 tests/domain/vault/documents/markdown-blocks.test.ts 與 tests/transport/server/routes/documents.edit.test.ts。
- `note-writing`：斷言 `note-write`。寫筆記的空白頁在存檔前不建立文件，存成草稿後 Vault 多一份草稿筆記（沒有來源網址）、API 與列表的草稿數加一、頁面換成它的閱讀頁；草稿改了內容的按鈕是捨棄修改、存成草稿、發布，按發布後 API 與 Vault 都是正式且內容已寫入；另一份打字後離開選捨棄、以及沒寫就離開，都不留下文件，後者不詢問。按鈕規則在 tests/transport/web/documents/save-actions.test.ts，內容與狀態一次寫入在 tests/transport/server/routes/documents.edit.test.ts。
- `workspace-content`：斷言 `docs-list`、`docs-filter`、`docs-search`、`docs-search-unavailable`、`reader-view`、`reader-delete`、`reader-recollect`。刪除的 RSS 在 Vault 的垃圾桶、已清除的 RSS 不提供重新收集、最後一頁刪除回退，以及明示為 UI fixture 的搜尋不可用分支。
- `search-normalization`：斷言 `docs-search-fragments`、`docs-filter`、`docs-search`。片段查詢套用來源、日期與 20＋1 分頁，UI API、授權 Agent 與畫面第二頁相同；從設定頁重建索引與重啟後，片段結果、原文與 Vault 不變。文字規則（簡繁與異體、NFKC、地區詞、連續片段、詞界、引號、原文標示）在 tests/domain/search/managed-transcript-search.real-engine.test.ts 與旁邊的單元測試。均為 Mac Web 合成資料；不代表兩平台封裝資源或壞資源啟動驗收。
- `live-updates`：斷言 `docs-list`、`docs-search`、`reader-view`。文件頁開著時 Agent 刪除文件，總數與 API 相同；閱讀頁開著時 Agent 刪除同一份，顯示垃圾桶裡的閱讀頁；設定頁開著時 Agent 刪除文件，搜尋卡的已索引與知識庫數、搜尋狀態 API 與引擎實際索引數都等於文件數。

## Backlog

- `reader-view`：從訂閱詳情與記錄進入閱讀頁的入口，以及發布者連結實際點回訂閱詳情。
- `docs-search`：搜尋索引筆數與知識庫不一致（已索引 N 份／知識庫 M 份）時的提示。
- `docs-search-normalization`：沒有流程；正規化、地區詞與原文標示在 `tests/domain/search/managed-transcript-search.real-engine.test.ts` 與 `tests/domain/search/` 的單元測試。外置詞庫的缺檔、非 UTF-8、格式錯誤與引擎版本不符，整理成使用資源副本的參數化 smoke，不放進一般文件流程。
- `reader-links`：按住修飾鍵時的游標與實線底線、捲動時網址卡片消失、桌面版把網址交給系統瀏覽器（`setWindowOpenHandler` 只交出 http／https）。
