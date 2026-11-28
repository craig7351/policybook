# 家保簿 PolicyBook · Tauri 2 桌面版

介紹網頁：<https://craig7351.github.io/policybook/>

本機的家庭保單管理工具。保單、理賠、筆記與 AI 對話都以 Markdown 檔存在你選的資料夾，可以直接備份或用任何文字編輯器開啟；本軟體沒有伺服器。

以 Tauri 2／Rust 開發，提供 Windows、macOS、Linux 版本。

## 功能

- **保單與理賠**：主約／附約、繳費與到期提醒、資料完整度、保險公司與業務員顏色標籤、卡片／清單／表格檢視。
- **附件與文字版**：保單 PDF 與照片放在保單資料夾；PDF 可用 AI 轉成 Markdown 文字版，或上傳自己轉好的 `.md`。
- **保單價值曲線**：從文字版的價值表（解約金／解約退還金）畫出每年身故保額、解約金與已繳保費，滑鼠移上去或用方向鍵看各年度數字。
- **補齊欄位**：讓 AI 從文字版帶入保單號碼、生效日、保費等欄位，逐項勾選後才套用。
- **問 AI**：問全部保單，或只針對一張保單；也能從保單照片建立新保單草稿。
- **多位使用者**：每人一個資料夾，資料不會混在一起；可在左上角切換，或設定成啟動時先選人。
- **最近刪除**：刪掉的保單（連同附件）、理賠、筆記、AI 對話與附件保留 30 天，可在「設定 → 最近刪除」還原。
- **使用說明**：設定 →「使用說明」（或按 F1），附截圖。

## AI 引擎

AI 功能透過電腦上已安裝並登入的命令列工具執行，三者都可用於 PDF 轉文字、補齊欄位與問答，並可選模型：

| 引擎 | PDF 轉文字 |
|---|---|
| Claude Code | 直接讀 PDF，最多 20 MB |
| Codex | 逐頁轉成圖片後送出（最多 40 頁），最多 200 MB；僅 Windows |
| Antigravity | 直接讀 PDF，最多 200 MB |

- 執行檔可自動尋找（PATH／常見安裝位置），也可在「設定 → AI」用系統視窗指定；選過的路徑記在資料夾的設定檔。為避免透過指令殼層執行，不直接啟動 `.cmd` 或 `.ps1`。
- 每次送出前都會列出要分享的內容，確認後才送出。預設遮蔽身分證字號、手機、個人電話與地址；保險公司客服電話保留。「PDF 轉文字」會送出整份 PDF，這一步無法遮蔽。
- 匯入或補齊的結果只是草稿，必須核對後才會存檔。首次測試建議用假資料。
- 不使用 AI 時，保單、理賠及總覽都不需要網路（只有每天一次的檢查更新，可在「設定 → 關於」關閉）。

## 安裝

到 GitHub 的 Releases 頁下載對應的檔案，可用 `SHA256SUMS.txt` 核對：

| 系統 | 檔案 |
|---|---|
| Windows 10/11 x64 | `-win-x64-setup.exe`（安裝版）或 `-win-x64-portable.exe`（免安裝，需要 Microsoft Edge WebView2 Runtime） |
| macOS 11 以上（Apple 晶片與 Intel） | `-macos-universal.dmg` |
| Linux x64 | `-linux-x64.AppImage` 或 `-linux-x64.deb` |

所有檔案都未經程式碼簽章：Windows 會出現 SmartScreen 警告（「其他資訊」→「仍要執行」）；macOS 第一次開啟若顯示「已損毀」，請執行 `xattr -cr "/Applications/家保簿 PolicyBook.app"`。

## 更新

v1.1.0 起，App 每天最多檢查一次 GitHub 上的 `latest.json`；有新版本時右上角會出現提示，到「設定 → 關於」可下載並更新。下載的檔案都會用 `tauri.conf.json` 裡的公鑰驗證簽章後才安裝：

- Windows 安裝版、macOS、Linux AppImage：由 Tauri updater 安裝後重新啟動。
- Windows 免安裝版：下載新版免安裝執行檔並原地替換（舊檔暫存為 `.old`，下次啟動時刪除）。
- Linux `.deb`：只提示有新版本，需自行下載安裝。

Debug 記錄只有事件類別，不含保單內容、檔案路徑或憑證，可在「設定 → 診斷」複製。

## 開發驗證

先安裝 Node.js、Rust stable（1.90 以上）、Visual Studio C++ Build Tools 和 Microsoft Edge WebView2 Runtime。在儲存庫根目錄執行：

```powershell
node --test tests/bridge.test.cjs
node tests/smoke.mjs   # 用 Edge/Chrome 無頭模式走過所有頁面（假資料），有任何 JS 錯誤就失敗
cargo fmt --all --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc --all-targets
cargo test --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
npm exec --yes --package=@tauri-apps/cli@2.12.6 -- tauri build --ci --no-sign --no-binary-patching --target x86_64-pc-windows-msvc --bundles nsis -- --locked
```

產物在 `src-tauri/target/x86_64-pc-windows-msvc/release/`（`policybook.exe` 為免安裝版，`bundle/nsis/` 下為安裝版）。

需要真的呼叫 AI 的測試預設略過（`#[ignore]`），只用合成資料，例如：

```powershell
$env:LIVE_FILL_ENGINES = "claude,codex,agy"   # 預設三者都跑
cargo test --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc live_fill -- --ignored --nocapture
```

前端結構：`frontend/` 是純 HTML／JS（無打包工具），`bridge.js` 是唯一的 IPC 入口；畫面程式在 `frontend/app/`，依功能分檔（`core.js` 共用工具與狀態、`policies.js`、`notes.js`、`ai.js`、`settings.js`、`photos.js` 等），以一般 `<script>` 依 `index.html` 的順序載入、共用全域範圍，`main.js` 最後載入並啟動；使用說明內容在 `help.js`，截圖在 `frontend/help/`（只能使用虛構資料）。

## 發佈

GitHub Actions（`.github/workflows/build.yml`）：

- 每次 push／pull request：在 Windows 跑前端測試、格式檢查、clippy 與 Rust 測試。
- 推送 `v*.*.*` 標籤：測試通過後在 Windows、macOS、Linux 打包，並建立 GitHub Release（附 `SHA256SUMS.txt`）。標籤必須和 `tauri.conf.json` 的版本一致。
- 手動執行（Run workflow）：只打包，產物放在 workflow 的 Artifacts，不建立 Release。
- 介紹網頁在 `site/`（純 HTML，截圖只能用虛構資料）；改動推上 main 後由 `.github/workflows/pages.yml` 部署到 GitHub Pages。只改 `site/` 不會觸發測試與打包。

更新簽章：CI 用 repo secret `TAURI_SIGNING_PRIVATE_KEY`（無密碼）簽 Windows 安裝檔與免安裝檔、macOS `.app.tar.gz`、Linux AppImage，再由 `.github/scripts/updater-manifest.mjs` 產生 `latest.json`。私鑰遺失就無法再發佈能讓舊版自動更新的版本，請另外備份。可選的 `release-notes/vX.Y.Z.md` 會同時放進 Release 說明與 App 的更新提示。

發新版：同步修改 `src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`（及 `Cargo.lock`）的版本，commit 後：

```sh
git tag v1.0.0
git push origin main v1.0.0
```

## 授權

[MIT](LICENSE)
