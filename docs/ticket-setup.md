# 做票的專案設定

做票時本 repo 用到的設定：工作目錄、讓使用者試用、回報時要點名的共用檔案，以及 commit 之後的 merge 程序。怎麼證明一張票做對了，見 [專案驗證設定](project-validation.md)。

## 工作目錄

每個 session 在開 session 時給的目錄做票，可能是 worktree，也可能是主 checkout。不另建 worktree、不換目錄，也不改名或搬移這個目錄。branch 從最新的 `origin/main` 開，命名為 `ticket/<票號>-<短名>`。開好 branch 後，把票在看板上移到 `In Progress`。

`node_modules`、下載的 runtime 與證據會跨票留在這個目錄。沒有 `node_modules`，或票改了 `package-lock.json` 時，跑 `npm ci`；第一次跑 verify 之前，跑 `npm run download:runtime`。

## 讓使用者試用

有改畫面或操作流程時，在這個目錄起 dev instance，只給網址，不開瀏覽器，也不開任何視窗：

```sh
node scripts/dev.mjs start    # build、從 dev slot 池取 port、在背景啟動，印出網址與 PID
node scripts/dev.mjs status   # 網址、PID、是否還在跑
node scripts/dev.mjs stop
```

- port 與 slot 的規則見 [建置說明](building.md#執行)。改完程式再 `start` 一次，就是重新 build 並重啟。
- Vault 固定接使用者實際在用的 `~/Downloads/XRData`，profile 用這個目錄的 `.data`。
- 票改了 Vault 的格式時，給網址之前先說明改了什麼。
- 網頁證明不了的行為才開 App（`npm run electron`，用使用者平常的資料）。開 App 會跳出視窗，先取得使用者同意。

## 共用的檔案

回報時點名動到的下列檔案，它們最常跟其他票衝突：`docs/` 的規格、`AGENTS.md`、verify skill、`skills/xr-collector-agent/`、前後端共用的 API 型別。

## 定期健檢

累積約 6 張使用者功能票或發版前，由使用者手動執行 [codebase-checkup skill](../.claude/skills/codebase-checkup/SKILL.md)，不設排程或自動開票。每張功能票合併交付後，自上次 `audit/checkup/<YYYY-MM-DD>` 基準標籤起累積滿 6 張功能票時，於交付報告提一句，由使用者決定是否啟動。

## commit 之後

1. rebase 到最新的 main，跑 [merge 門檻](project-validation.md#門檻)。只改 Markdown 時依該節的兩種例外執行（未受測試引用的 `docs/**/*.md` 兩者皆免；其他 Markdown 仍跑 `npm run verify` 與 CI `Verify (Linux)`，免跑本機全部回歸流程）。
2. commit、push、開 PR（帶 `Closes #<票號>`），等 CI 通過後 rebase merge。commit 訊息與 PR 描述寫系統現在的樣子。GitHub 因 main 已前進（別張票先 merge）而擋下 merge 時，rebase 到最新的 main，依第 1 步重跑 merge 門檻，push，等 CI 再次通過後 merge，不需停下來回報。
3. 用 `node scripts/dev.mjs stop` 停掉 dev instance，開過 App 就關掉 App。把 `.local/ticket-artifacts/<issue>/` 複製到主 checkout 的同一路徑，不覆寫已有的檔案；主 checkout 是 `git worktree list` 的第一行。
4. 回到最新的 main：worktree 用 `git fetch origin && git checkout --detach origin/main`，主 checkout 用 `git checkout main && git pull --ff-only`。之後刪除本機與遠端的 ticket branch。
5. 看板移到 Done。
6. 不另外觸發事後的驗證文件大掃除：功能地圖與回歸流程在開工與交付該票時同步維護，流程與功能檔的對應由 `tests/tooling/verify-flows.test.ts`、merge 門檻與 nightly 自動把關（規則見 [專案驗證設定](project-validation.md#驗收計畫與回歸流程)）。

只有 CI 或回歸流程失敗、或 rebase 的衝突解不掉時，才停下來回報。
