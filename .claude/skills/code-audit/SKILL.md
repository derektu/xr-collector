---
name: code-audit
description: 對 XR Collector 執行定期全倉唯讀程式碼結構巡檢。聚焦結構性程式碼壞味道與設計漂移（而非邊界條件抓蟲），依基準 commit 檢視量化趨勢、按六個結構面向掃描、跨面向彙整並實檔核對後提出分級報告，供使用者拍板與結案推進基準。任何模型皆可獨立唯讀執行，不直接修改產品程式，也不未經同意開立清理 issue。
---
# code-audit：定期全倉唯讀程式碼結構巡檢

本 skill 定義定期全倉程式碼結構巡檢的唯讀執行流程。核心目標是找出**結構性程式碼壞味道（code smells）與設計漂移**——程式目前雖能正常運作，但會墊高維護與擴充成本、擴散耦合或削弱邊界的結構問題。檢視面向與「不要報什麼」的判準在 [程式碼巡檢清單](../../../docs/code-audit-checklist.md)；每週提醒與開票自動化在 `.github/workflows/code-audit-reminder.yml` 與 `scripts/ci/code-audit-reminder.mjs`。

## 必讀檔案

開始掃描前先讀完以下五份檔案：

- `docs/code-audit-checklist.md`
- `docs/code-guidelines.md`
- `AGENTS.md`
- `tooling/source-structure.ts`
- `eslint.config.ts`

## 執行步驟

### 1. 鎖定起迄基準與範圍

1. **同步 `origin/main`、固定終點 SHA 並驗證歷史歸屬**：
   ```sh
   git fetch origin main
   END_SHA=$(git rev-parse HEAD)
   git status --short -uall
   git merge-base --is-ancestor "$END_SHA" origin/main
   ```
   若 `"$END_SHA"` 不在 `origin/main` 歷史上，停止掃描並請使用者切換至 `origin/main` 的 commit，避免白掃。工作樹須無未提交修改（`git status --short -uall` 為空）才可推進基準；若存在未提交修改，於報告中明確記錄（並另列 `src/` 是否有追蹤差異或未追蹤檔）且停止於報告階段。
2. **讀取上次授權基準、驗證前進方向與閱讀前次決議**：
   ```sh
   BASELINE_JSON=$(node scripts/ci/code-audit-reminder.mjs --print-baseline)
   printf '%s\n' "$BASELINE_JSON"
   BASELINE_SHA=$(printf '%s' "$BASELINE_JSON" | node -e "const d = JSON.parse(require('node:fs').readFileSync(0,'utf8')); console.log(d.baseline?.commit ?? '');")
   BASELINE_DATE=$(printf '%s' "$BASELINE_JSON" | node -e "const d = JSON.parse(require('node:fs').readFileSync(0,'utf8')); console.log(d.baseline?.date ?? '');")
   ```
   腳本以分頁 GraphQL 查詢已關閉的 `code-audit` issues（單票留言超過 50 則時自動往前翻頁），**只從 `authorAssociation` 為 `OWNER`、`MEMBER` 或 `COLLABORATOR` 且於關票前（`createdAt <= closedAt`）送出的留言**解析獨立成行、非程式碼區塊的單行標記（不從 issue body 解析，亦不採信非上述身分或關票後的留言）：
   ```html
   <!-- code-audit-baseline: commit=<40碼SHA> date=<YYYY-MM-DD> -->
   ```
   來源優先順序為：已關閉授權 `code-audit` issue（`source: "issue"`）→ 成對環境變數 `INITIAL_AUDIT_COMMIT` 與 `INITIAL_AUDIT_DATE`（`source: "env"`）→ `.github/workflows/code-audit-reminder.yml` 中的初始設定（`source: "workflow"`）。記錄輸出中的 `source` 欄位，確認 `BASELINE_SHA` 為 40 碼小寫十六進位且 `BASELINE_DATE` 為合法曆法日期，並驗證前進方向（允許起迄相同，禁止終點倒退到基準之前、缺少物件或分叉）：
   ```sh
   git merge-base --is-ancestor "$BASELINE_SHA" "$END_SHA"
   ```
   驗證失敗時停止並回報原因，不得推進基準。每次開啟新 shell 執行後續步驟時，皆須重新填入本輪實際固定的 `BASELINE_SHA` 與 `END_SHA`。

   同時檢視最近已關閉 `code-audit` issue 中 `OWNER`、`MEMBER` 或 `COLLABORATOR` 的結案決議；前次拍板維持現狀的項目依 `docs/code-audit-checklist.md` 的「不要報什麼」原則處理（未出現新的結構退化時不重複翻出）。
3. **核對產品範圍**：
   以 `tooling/source-structure.ts` 的 `LAYERS` 為產品原始碼範圍，並檢查 repo 頂層與 `src/` 第一層是否出現尚未納入 `LAYERS` 的產品目錄。

### 2. 固定量化起手指令

執行以下唯讀指令，記錄本輪客觀數據與結構熱點供報告附錄與跨輪對照（若為新 shell，先帶入步驟 1 固定的 `BASELINE_SHA` 與 `END_SHA`）：

```sh
node -e "
const fs = require('node:fs');
const data = fs.existsSync('eslint-suppressions.json')
  ? JSON.parse(fs.readFileSync('eslint-suppressions.json', 'utf8'))
  : {};
const totals = {};
const byFile = [];
for (const [file, rules] of Object.entries(data)) {
  let fileTotal = 0;
  for (const [rule, entry] of Object.entries(rules)) {
    totals[rule] = (totals[rule] || 0) + entry.count;
    fileTotal += entry.count;
  }
  byFile.push([fileTotal, file, rules]);
}
byFile.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
console.log('eslint-suppressions totals:', totals);
for (const [count, file, rules] of byFile) {
  const detail = Object.entries(rules).map(([r, e]) => r + ':' + e.count).join(', ');
  console.log(' ', count, file, '(' + detail + ')');
}
"
find src -type f | wc -l
grep -rn '?:' src/shared --include='*-types.ts' | wc -l
grep -rn '| null' src/shared --include='*-types.ts' | wc -l
find src -type f -exec wc -l {} + | awk '$1 > 350 && $2 != "total"' | sort -nr
grep -rn 'interface .*Options\b' src/
if [ "$BASELINE_SHA" != "$END_SHA" ]; then
  git log --stat "$BASELINE_SHA".."$END_SHA" -- src
fi
```

`grep -rn '?:'` 與 `grep -rn '| null'` 的輸出均為符合行數（供跨輪趨勢參考，非違規筆數）；`grep -rn 'interface .*Options\b'` 僅列出介面宣告，以 `type` 定義的選項於面向 1、2 另行查閱；起迄相同時略過 `git log --stat`。

### 3. 依 6 個結構面向（lens）唯讀掃描與跨批彙整

1. **聚焦結構壞味道，不把巡檢做成邊界抓蟲**：依 `docs/code-audit-checklist.md` 的 6 個面向執行唯讀掃描：
   - 模組深度、職責邊界與目錄結構
   - 型別設計、契約健康度與舊債清償
   - 重複邏輯、單一事實來源與信任邊界集中度
   - React 元件結構與狀態管理
   - 擴充摩擦力與橫切一致（散彈槍式修改演練）
   - 測試維護性與規則升級評估

   可由單一審查者循序逐面向檢查，或以多個唯讀子代理依面向平行分工；每個面向都允許跨目錄追蹤同一概念的定義、實作與呼叫端。針對死公開面（面向 1）與擴充演練（面向 5），可在記憶體中使用 TypeScript API 唯讀查詢跨檔引用（查死匯出時優先針對 `export` 函式、常數與型別，避免經介面呼叫的類別成員產生誤報，並區分「全無引用／僅檔內／僅測試／透過入口或動態使用」）或於記憶體中模擬新增一個設定／狀態／聯集成員後跑 `tsconfig.node.json` 與 `tsconfig.web.json` 檢查，取得客觀的編譯器漏報清單（不寫入 repo）。
2. **近期深讀、全倉對照**：
   - 當 `"$BASELINE_SHA"` 與 `"$END_SHA"` 不同時，深讀區間內改動到的模組，並對照全 `src/` 檢查跨處重複與邊界退化。
   - 當 `"$BASELINE_SHA"` 與 `"$END_SHA"` 相同（建立初始基準或全倉盤點）時，以全倉結構清冊搭配主要模組與熱點檔案深度檢視執行，並在報告中註明起迄相同。
3. **跨批彙整與實檔核對**：
   - 將各面向發現做跨批彙整，合併指向同一根因的症狀（例如某個淺包裝同時出現在模組邊界與重複邏輯面向時，合併成一項結構問題）。
   - **寫進報告前必須親自打開每一筆發現指向的檔案與行號核對原始碼**，過濾過時印象、漏看既有設計意圖或已受靜態規則保護的誤報。

### 4. 產出報告並停下來讓使用者拍板

報告主體呈現**結構性程式碼壞味道與設計漂移**，依以下判準分級（同一項目只歸一級，不重複跨級列舉）：

- **可升級為自動檢查**：能將整類壞味道收斂到第 1 層（API／型別）或第 2 層（lint／結構測試）永久擋下的問題；若同時有既有項目需清理，併寫在該筆的處置建議裡。
- **值得重構**：現在已存在多處同步修改成本、正式環境走不到的死路徑或死測試，或明顯侵蝕模組邊界與契約的結構問題，且難以單靠靜態規則攔截。
- **持續觀察**：目前代價有限或已封裝在局部範圍、要等特定擴充發生才值得動手的結構。

若掃描過程順手發現明確的執行期缺陷，另置於獨立附錄，不與主體混排。

1. **「可升級為自動檢查」與「值得重構」的必填欄位**：
   - **壞味道類型與面向**：例如 `淺模組／轉手層`、`職責混雜`、`鬆散介面／死路徑`、`可空欄位袋`、`重複規則`、`多頭狀態`、`驗證散落`、`散彈槍式修改`、`測試耦合內部`、`豁免舊債`。
   - **檔案與行號**：所有相關檔案與精確行號範圍（含重複兩端、膨脹介面或受影響呼叫端）。
   - **結構證據與維護代價**：目前程式碼結構的具體事實（介面大小、重複邏輯、散落位置、耦合路徑等），以及未來修改或擴充時會遭遇什麼具體阻力或出錯風險。
   - **既有防線**：目前有哪些型別、lint 或結構測試存在，為何沒擋住。
   - **處置建議**：`重構邊界`、`收斂重複`、`正向化型別`、`收窄介面`、`清掉豁免`、`升級為自動檢查` 或 `維持現狀`。若提議拆分模組，必須明列隱藏的複雜度、單一狀態擁有者與對外唯一邊界。
   - **規則升級評估**（列為「可升級為自動檢查」時必填）：對應五層防線（API／型別 → lint／結構測試 → 執行期測試 → 文件 → 人工）的哪一層，並附違規正例、合法反例、適用範圍與報錯修正指引。
2. **「持續觀察」的精簡欄位**：
   - 僅需簡列檔案與行號、為何目前選擇維持現狀，以及**何時值得重新評估的具體觸發條件**。
3. **附錄：順手發現的行為缺陷（附帶，無則略過）**：
   - 僅記錄閱讀結構時順手看到的明確執行期錯誤、資料損壞或安全缺口，每筆簡列檔案行號、問題描述與確認方式（`由程式推得` 或 `已確認`），不為湊數額外構造邊界故障探針。
4. **HTML 報告**：先整理並核對完整結構化文字摘要與檔案行號，再產出結構清晰、方便瀏覽的 HTML 報告至：
   ```text
   .local/code-audit-<YYYY-MM-DD>-<7碼SHA>.html
   ```
   `.local/` 不納入 git；若在嚴格唯讀任務中呼叫端指定了外部報告路徑，寫入該指定路徑。
5. **對話分級摘要與停下等待**：
   - 在對話中以繁體中文提出分級摘要，附起迄 SHA、基準來源（`source`）、量化數據、整體結構健康度評估，以及覆蓋範圍（清楚區分**逐行讀過／只看介面與局部／未檢視**三類區域）。
   - **停下來等使用者拍板**：本階段不修改產品程式碼，也不未經使用者同意就開立巡檢產出的清理 issue。

### 5. 巡檢結案（推進基準，零 commit）

待使用者確認本輪結論（包含要開立的重構票與決定維持現狀的項目）後，才執行結案（若為新 shell，先重新帶入本輪實際固定的 `END_SHA`）：

1. **再次確認工作樹無未提交修改且終點 SHA 仍屬於 `origin/main` 歷史**：
   ```sh
   git status --short -uall
   test "$(git rev-parse HEAD)" = "$END_SHA"
   git merge-base --is-ancestor "$END_SHA" origin/main
   ```
   確認工作樹無任何未提交修改、目前 `HEAD` 仍等於 `"$END_SHA"` 且屬於 `origin/main`。只記錄本輪實際完整掃描到的終點 40 碼 SHA，不記錄掃描結束後才合併進 `main` 的新 commit。
2. **確認或建立本次巡檢 issue**：
   ```sh
   gh issue list --label code-audit --state open --json number,url
   ```
   若已有開著的 `code-audit` issue，直接使用該票；若尚無開著的巡檢票，以 `gh workflow run code-audit-reminder.yml -f force=true` 建立，並等待該次 workflow 執行完成後再重新查詢 open `code-audit` issue 與看板狀態。若該 workflow 尚未進入 `main`，經使用者同意後手動建立帶 `code-audit` label 的巡檢 issue 並依 `AGENTS.md` 加入看板。
3. **於關閉前留下授權結案留言與獨立成行的單行基準標記**：
   由具 `OWNER`、`MEMBER` 或 `COLLABORATOR` 身分的帳號留言，摘要開出的後續重構票號、維持現狀決議與理由，並附上**獨立成行、非程式碼區塊**的單行 HTML 註解標記：
   ```html
   <!-- code-audit-baseline: commit=<實際完整掃描的40碼SHA> date=<YYYY-MM-DD> -->
   ```
   必須先送出結案標記留言再關閉該 issue（自動化只採信 `createdAt <= closedAt` 的授權留言；若日後需人工更正基準，先重開該票補留言後再關閉）。
4. **關閉巡檢 issue**：確認留言已成功寫入且標記格式正確後，再關閉該 `code-audit` issue。

若本輪巡檢沒有需要修改清單或新增規則，整個巡檢結案不需要任何 commit 或 PR。
