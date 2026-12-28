# Agent 工作入口

開工前讀：

- [做票的專案設定](docs/ticket-setup.md)：工作目錄、讓使用者試用、要點名的共用檔案、commit 之後的 merge 程序
- [專案驗證設定](docs/project-validation.md)：驗收計畫、回歸流程、指令、驗證層級、平台、門檻、真實資料、nightly 與打包簽章
- [verify skill](.claude/skills/verify/SKILL.md)：實際操作 App 並留下證據
- [程式規範](docs/code-guidelines.md)：lint 與結構測試強制的寫法，以及尚未強制的規則
- [詞彙表](GLOSSARY.md)：程式、規格與討論共用的詞；畫面、伺服器訊息與 Agent Skill 的用字由 `tests/tooling/terminology.test.ts` 檢查

新讀者先從 [README 文件導航](README.md#從這裡開始閱讀) 了解現況。開發依據為當前 issue，以及 issue 引用的 `docs/` 規格與 [Agent Skill](skills/xr-collector-agent/SKILL.md)。

issue 只寫本票特有的內容：問題、預期行為、本票的驗收計畫與相依關係。預期行為與驗收計畫寫成條列或表格，不用 checkbox。適用每張票的規則寫在本檔與上面的文件，不複製進 issue；規則改變時只改這幾處。

建立 issue 的完成條件：每張新票（包含工作途中拆出的 bug／後續工作）都要加入 GitHub Project #3「XR Collector」看板（`gh project item-list 3 --owner derektu`）、設定為 `Todo`，再重新讀取確認看板名稱與狀態。回報時提供票號、連結及已確認的看板狀態；任一步驟失敗時回報「issue 已建立，看板設定尚未完成」及原因。查補既有票時，已有的其他狀態保留。Todo 欄內的順序就是開發順序。

畫面能做的事，Agent 也要能做。新增或修改業務 API 時，同一張票一起更新 Agent Skill，以及 API 的錯誤、工作狀態與需要留下紀錄的事件。

審查時特別確認三件事：驗證專用的控制通道在一般執行時打不開；新增的 API 有檢查 Agent 的授權；`npm run verify` 提示改動命中跨平台高風險區時，交付／merge 前須於 Windows 實機以正式入口驗證並附證據（需要 VPN 或公司內網才能連線時，先向使用者確認）。

畫面上不寫的說明，放進文件與 Agent Skill。新畫面先出設計稿：一頁 HTML，用 App 實際的 CSS 與真實資料，以目前 App 的實際畫面為底，經使用者確認後才實作；開始實作後以 App 的畫面為準，設計稿不跟著更新。

App 尚未對外發布、目前沒有外部使用者，本機存的資料與衍生快取（例如 `jobs.json`、設定、訂閱檔、文件目錄與搜尋索引）不保證跨版本相容。對外發布前，修改資料格式、欄位名或快取內容時，只讀寫目前的格式，不寫舊格式的轉換或相容層，也不留指稱舊格式的命名與註解，且不動任何資料或快取的版本編號；改動導致本機舊檔不相容時，在回報與交付時提醒手動刪除舊檔即可。寫 issue 的預期行為與驗收計畫時，同樣不列升級相容或舊紀錄接續。一旦對外發布後，凡涉及相容性的格式或快取變動，都必須遞增對應的版本編號，並在規格文件中記錄各版本的差異，以及讀取舊檔或升級相容的維護方式。
