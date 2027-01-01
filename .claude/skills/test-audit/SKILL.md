---
name: test-audit
description: 對 XR Collector 的非產品程式（測試、輔助碼、verify 流程、腳本、檢查工具與 CI 設定）執行定期唯讀巡檢。先讀產品擁有者與呼叫端定出契約，再依長青原則提出刪除、合併下沉、修強斷言或補缺口的證據化報告，由使用者拍板後以輕量標籤零 commit 結案。
---

# test-audit：定期非產品程式與測試唯讀巡檢

本 skill 定義定期檢視 `src/` 以外可執行非產品程式的唯讀流程。判斷原則、五個長青提問、噪音特徵、保留門檻與驗證紀律集中在 [非產品程式與測試巡檢清單](../../../docs/test-audit-checklist.md)，本入口只保留執行骨架。

**職責邊界**：
- `src/` 產品程式碼的結構壞味道交給 `code-audit`。
- 單票開發的實機操作與截圖驗收交給 `verify`。
- 單一不穩定測試或 CI 執行變慢另案排查，不把例行巡檢演變成除錯工作。

## 必讀檔案

掃描前先讀完以下四份檔案：

- `docs/test-audit-checklist.md`
- `docs/project-validation.md`
- `tests/README.md`
- `AGENTS.md`

## 執行步驟

### 1. 鎖定起迄基準與前次決議

1. **同步 `origin/main` 與標籤，固定終點 SHA 並檢查工作樹**：
   ```sh
   git fetch origin main --tags
   END_SHA=$(git rev-parse HEAD)
   git status --short -uall
   git merge-base --is-ancestor "$END_SHA" origin/main
   ```
   若 `"$END_SHA"` 不在 `origin/main` 歷史上，停止掃描並請使用者切換至 `origin/main` 的 commit。工作樹須無未提交修改（`git status --short -uall` 為空）才可結案推進標籤；若有未提交修改，於報告記錄並停在報告階段。

2. **讀取上次巡檢標籤、驗證前進方向並閱讀前次決議**：
   ```sh
   BASELINE_TAG=$(git tag -l 'audit/test/*' --sort=-refname | head -n 1)
   test -n "$BASELINE_TAG"
   BASELINE_SHA=$(git rev-parse "${BASELINE_TAG}^{commit}")
   echo "BASELINE_TAG=$BASELINE_TAG BASELINE_SHA=$BASELINE_SHA END_SHA=$END_SHA"
   git merge-base --is-ancestor "$BASELINE_SHA" "$END_SHA"
   ```
   驗證失敗時停止並回報原因，不得推進標籤。每次開新 shell 皆須帶入本輪固定的 `BASELINE_SHA` 與 `END_SHA`。

   同時讀取最近已關閉的 `test-audit` issue 結案留言，確認前次「看過但決定不動」的項目與重看條件：
   ```sh
   gh issue list --label test-audit --state closed --limit 3 --json number,title,closedAt,url
   ```

### 2. 五區維護面量化起手指令

執行以下唯讀指令，分五區列出追蹤檔案行數與自上次標籤以來的淨變化，辨識成本是否在測試與輔助檔或工具之間搬移（數字只用來引導先讀哪裡，不當成門檻或績效）：

```sh
BASELINE_SHA="$BASELINE_SHA" END_SHA="$END_SHA" node -e '
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const buckets = ["src", "tests", "tests-support", "verify", "tooling-ci"];
const rootCfg = /^(eslint\.config\.ts|vitest\.config\.ts|tsconfig.*\.json|package\.json)$/;
const bucketOf = (p) => {
  if (p.startsWith("src/")) return "src";
  if (p.startsWith("tests/support/")) return "tests-support";
  if (p.startsWith("tests/")) return "tests";
  if (p.startsWith(".claude/skills/verify/")) return "verify";
  if (p.startsWith("scripts/") || p.startsWith("tooling/") || p.startsWith(".github/workflows/") || rootCfg.test(p)) return "tooling-ci";
  return null;
};
const totals = Object.fromEntries(buckets.map((b) => [b, { files: 0, lines: 0 }]));
const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
for (const file of tracked) {
  const b = bucketOf(file);
  if (!b || !fs.existsSync(file)) continue;
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) continue;
  totals[b].files += 1;
  totals[b].lines += (buf.toString("utf8").match(/\n/g) || []).length;
}
console.log("=== 五區目前總量 ===");
for (const b of buckets) console.log(b.padEnd(14), String(totals[b].files).padStart(5), "files", String(totals[b].lines).padStart(7), "lines");
const base = process.env.BASELINE_SHA;
const end = process.env.END_SHA;
if (base && end && base !== end) {
  const delta = Object.fromEntries(buckets.map((b) => [b, { added: 0, deleted: 0 }]));
  const hot = [];
  const raw = execFileSync("git", ["diff", "--numstat", "-M", base, end], { encoding: "utf8" }).trim();
  for (const line of raw ? raw.split("\n") : []) {
    const [a, d, ...rest] = line.split("\t");
    if (a === "-" || d === "-") continue;
    const p = rest.join("\t").replace(/\{[^{}]*=>\s*([^{}]*)\}/g, "$1").replace(/^.*=>\s*/, "");
    const b = bucketOf(p);
    if (!b) continue;
    const add = Number(a); const del = Number(d);
    delta[b].added += add; delta[b].deleted += del;
    if (b !== "src") hot.push({ net: add - del, add, del, b, p });
  }
  console.log("\n=== 自基準起五區淨變化 ===");
  for (const b of buckets) {
    const { added, deleted } = delta[b];
    const net = added - deleted;
    console.log(b.padEnd(14), ("+" + added).padStart(7), ("-" + deleted).padStart(7), ("net " + (net >= 0 ? "+" : "") + net).padStart(11));
  }
  hot.sort((x, y) => Math.abs(y.net) - Math.abs(x.net));
  console.log("\n=== 非產品程式變動最大的前 15 個檔案 ===");
  for (const item of hot.slice(0, 15)) console.log(item.b.padEnd(14), ("+" + item.add + "/-" + item.del).padStart(12), item.p);
}
'
```

### 3. 先讀擁有者、再審檢查的唯讀掃描

1. **強制閱讀順序**：每個檢視區域都先讀產品擁有者（或腳本／工具本體）與正式呼叫端，確認使用者或開發流程真正依賴的契約、以及整項工作是否仍有人需要；再回頭讀對應的單元／整合／E2E 測試、參數列與執行條件，避免從測試名稱或行數倒推。
2. **近期深讀、舊區抽查**：
   - 當 `"$BASELINE_SHA"` 與 `"$END_SHA"` 不同時，深讀區間內變動與淨增最大的非產品區域，沿產品契約追查未改動的相鄰防護，另輪流抽查 1～2 個近期未動到的舊區域。
   - 起迄相同時，以高成本測試、E2E 流程、輔助工具與檢查規則為重點，並在報告註明起迄相同。
3. **依清單核對實檔**：套用 `docs/test-audit-checklist.md` 的五個長青提問、四種處置（保留／修強斷言／合併下沉／刪除）與雙向假綠燈提問。寫進報告前親自開啟每個檔案與行號核對原始碼，不憑記憶推論，也不修改任何工作樹檔案。

### 4. 產出分級唯讀報告並停下拍板

依以下三類整理報告（同一項目只歸一類；沒有發現時直說本輪無需調整）：

- **優先精簡或修強**：有明確證據可刪除、合併下沉或修強假綠燈的項目。
- **高風險保護缺口**：資料遺失、不可逆清除、安全／授權隔離或跨平台高風險路徑缺乏任何一層守門的項目。
- **待確認或持續觀察**：查不到歷史加入原因、外部用途不明、代價有限暫維持現狀，或掃描時順手發現的疑似產品缺陷（單獨標註，不與精簡建議混排）。

**「優先精簡或修強」每筆候選必填六項證據**：

1. **處置與位置**：`刪除`、`合併下沉` 或 `修強斷言`，附精確檔案與行號。
2. **守住什麼與反例**：對應的產品行為或工具責任，以及哪個具體故障會讓它紅（修強時寫出哪種錯誤結果仍會讓現有斷言通過，或哪種無害改動會讓它誤報）。
3. **當初為何加入**：從 git 歷史、註解或關聯票號查得的理由；查不到則移入「待確認」，不列為可刪。
4. **剩餘或接手防線**：刪減／合併時指明哪支既有測試、下層套件或靜態規則擋住同一故障（或以呼叫端與排程證明責任已不存在）。
5. **連帶解鎖清理項**：刪減後可一併移除的孤兒輔助檔、測試資料、未用匯出或測試專用內部入口（涉及 `src/` 只標註供後續票決定，不越權修改）；無則寫無。
6. **風險與後續驗證方式**：交給後續實作票時該跑的指令與故障驗證方法（依 `docs/test-audit-checklist.md` 區分精簡、修假綠燈與修誤報）。

視篇幅需要可另產出一份易讀的 HTML 報告至 `.local/test-audit-<YYYY-MM-DD>-<7碼SHA>.html`（不進 git）。在對話中以繁體中文提出摘要，附起迄 SHA、基準標籤、五區量化表、成本搬移說明與覆蓋範圍（清楚區分**逐行讀過／只看介面與局部／未檢視**），然後**停下來等使用者拍板**，不自行修改檔案或開立清理票。

### 5. 零 commit 結案

待使用者拍板本輪結論後才執行結案（新 shell 須先重新帶入固定的 `END_SHA`）：

1. **確認工作樹乾淨與終點歸屬**：
   ```sh
   git status --short -uall
   test "$(git rev-parse HEAD)" = "$END_SHA"
   git merge-base --is-ancestor "$END_SHA" origin/main
   ```
   只記錄本輪實際完整掃描到的終點 40 碼 SHA。

2. **確認或建立本次巡檢 issue**：
   ```sh
   gh issue list --label test-audit --state open --json number,url
   ```
   若已有開著的 `test-audit` issue，直接使用；否則在取得使用者同意後建立一張帶 `test-audit` label 的巡檢 issue。

3. **建立並推送輕量基準標籤**：
   ```sh
   AUDIT_TAG="audit/test/$(date +%Y-%m-%d)"
   git tag "$AUDIT_TAG" "$END_SHA"
   git push origin "$AUDIT_TAG"
   ```

4. **留存跨輪決議並關閉巡檢 issue**：在 `test-audit` issue 留言記錄固定結案摘要，確認標籤已推送後關閉該 issue：
   - **起迄範圍**：基準標籤、起迄 40 碼 SHA、本次推送的新標籤。
   - **五區淨變化**：五區總量與淨增減，簡述重大增減買到的新保障或是否屬於測試與輔助碼之間的搬移。
   - **本輪後續票**：開出的清理、修強或補洞票號（無則寫無）。
   - **看過但決定不動的項目**：每筆列路徑、保留理由（哪個獨有防護擋下它）與**重看條件**（例如出現新呼叫端、下層補齊同觀察點測試或 nightly 出現漏網時再重評）。
   - **未檢視與缺證據範圍**：本輪未深讀的區域，以及因證據不足暫緩的項目。

整個巡檢結案不需要任何 commit 或 PR。
