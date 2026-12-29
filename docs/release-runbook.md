# Release 發布手冊

這份手冊是發布者的檢查清單：一個版本從定版到公開，要依序完成哪些事、各平台的檔案由誰上傳、出錯時怎麼處理。打包與上傳的指令、`release:upload` 的檢查項目、Windows VM 的建置方式與 Mac 憑證的需求，見 [建置、測試與發布的發布一節](building.md#發布)。

## 角色

- **發布者**：決定版本號與發布的 commit、寫版本說明、在兩個平台都上傳後公開 Release，並在私有程式碼 repository 標記版本 tag。
- **平台建置者**：在自己的建置機打包一個平台並上傳。Mac 建置者需要 Developer ID 憑證；Windows 建置者可以用 x64 Windows，或 ARM64 Windows 上模擬的 x64 Node。同一個人可以同時擔任兩個平台的建置者。

每位上傳者的 GitHub 帳號要能寫入公開 Release repository（正式為 `derektu/xr-collector-releases`），並在上傳的機器完成 `gh auth login`。

## 發布步驟

1. **定版**：在私有程式碼 repository（`derektu/xr-collector`）的 `main` 把 `package.json` 的 `version` 改成要發布的版本，以 PR merge。merge 後的 commit 就是這一版的 commit，記下它的完整 SHA。
2. **驗收候選**：兩個平台以這個 commit 的 ad-hoc／未簽署包完成安裝驗收（[專案驗證設定](project-validation.md#打包與簽章)）。ad-hoc 的 Mac 包不能做 App 內更新，Mac 的更新在第 7 步以前一版的 Developer ID 包驗證。驗收中需要修改程式時回到第 1 步，以新的 commit 重來。
3. **各平台打包並上傳**：兩位建置者各自 checkout 這個 commit，打包正式版並執行 `npm run release:upload -- v<版本>`。先上傳的人會在 `derektu/xr-collector-releases` 以預設分支建立 draft Release 並寫入來源 commit 標記，後上傳的人驗證標記與本機 HEAD 相符後加入同一個 draft。Mac 正式版以 Developer ID 簽章與公證。
4. **確認 draft**：`gh release view v<版本> --repo derektu/xr-collector-releases --json isDraft,assets` 列出兩份更新 feed（`latest-mac.yml`、`latest.yml`）、兩個平台的安裝檔、Mac 的更新檔 ZIP，以及各自的 blockmap。
5. **公開**：寫好版本說明，以 `gh release edit v<版本> --repo derektu/xr-collector-releases --draft=false --latest --notes-file <版本說明.md>` 公開。GitHub 公開時會於 `derektu/xr-collector-releases` 的預設分支自動建立 `v<版本>` tag。
6. **標記原始碼版本**：在私有程式碼 repository 為同一個發布 commit 建立並推送版本 tag：`git tag v<版本> <commit> && git push origin v<版本>`。
7. **公開後檢查**：在沒有登入 GitHub 的瀏覽器下載兩個平台的安裝檔並安裝；以前一版的 App 檢查更新，確認看到這一版、下載並完成安裝，重開後設定頁的版本是這一版、安裝結果是「已安裝」。公開後一分鐘內的檢查可能還是舊結果（GitHub 的快取），稍後再檢查。

draft 只對有 repository 寫入權限的人可見，App 與一般使用者看不到；公開之前，draft 裡的檔案可以補傳或移除。

## 出錯時

| 狀況 | 處理 |
| --- | --- |
| `release:upload` 說 checkout 有未 commit 的修改，或 HEAD 不是建置的 commit | checkout 發布的 commit，清掉修改與未追蹤的檔案，重新打包再上傳。 |
| 目標 Release repository 尚無預設分支或 commit（空倉） | 在該公開 Release repository 建立至少一個初始 commit（例如公開 `README.md`）並推送至預設分支，再重新上傳。 |
| 目標 Release repository 已有同名遠端 tag 但沒有對應的 Release（殘留 tag） | 確認該 tag 是否為先前未完成或誤刪 draft 留下的殘留；確認無誤後以 `gh api --method DELETE repos/<repository>/git/refs/tags/v<版本>` 刪除殘留 tag，再重新上傳。 |
| draft 缺少來源 commit 標記、含有多個衝突標記，或記錄的 commit 與本機 HEAD 不符 | 確認兩個平台建置的是同一個發布 commit。若是本機建錯 commit，切回正確 commit 重新打包；若是 draft 本身建錯或 body 標記遭破壞，在 GitHub 刪除該 draft（`gh release delete v<版本> --repo <repository>`）後重新上傳。 |
| 檔案與 artifact manifest 不符 | `release/` 裡的檔案在打包後被改過或混入其他建置；重新打包。 |
| draft 已有同名但內容不同的檔案 | 另一次建置先上傳了。確認要保留哪一份；要換成這次的建置時，執行訊息中的 `gh release delete-asset`，再重跑上傳。每個平台的檔案都來自同一個 commit，換檔時也要用這個 commit 的建置。 |
| 同一個 tag 有兩個 draft | 兩台機器同時建立了 draft。在 GitHub 刪掉沒有檔案或較少檔案的那個，再重跑上傳。 |
| 上傳後下載核對不符 | 傳輸出錯。以 `gh release delete-asset` 移除那個檔案後重跑。 |
| Release 已公開才發現問題 | 已公開的 Release 不改檔案。修正後發布下一個版本；必要時以 `gh release edit --prerelease` 先讓 App 不再把這一版當成最新的穩定版。 |

## 預演

本機更新與安裝流程預演以 `XR_COLLECTOR_UPDATE_BASE_URL` 搭配本機 HTTP 伺服器進行。需要走一次完整的 GitHub Releases 公開上傳與免認證下載預演時，另建一個僅含初始 commit 的臨時公開 repository，以 `--validation-update-repository <owner>/<repo>` 與隔離的驗收身分打包（見 [更新來源的驗收身分](update-source.md#驗收身分)），再以 `release:upload` 上傳至該臨時 repository，不將私有原始碼推送至公開 repository。預演完成後刪除該臨時 repository。
