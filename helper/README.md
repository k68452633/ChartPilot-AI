# ChartPilot Helper（本機輔助程式）

讓 ChartPilot Chrome 擴充功能直接使用你已登入的 **Claude Code**、**Codex** 或 **Google Antigravity**（`agy`，Gemini 訂閱）CLI（走你自己的訂閱，不需 API Key）。
本程式是 Chrome Native Messaging host，同時也是 CLI 用來呼叫圖表工具的 MCP server。

- 僅支援 Windows + Chrome。需要 Node.js 20 以上、已安裝並登入的 `claude`、`codex` 和／或 `agy`。
- 不開任何網路埠（stdio + 隨機命名的 named pipe）；不使用 `shell: true`；不需要系統管理員權限。
- 供應商代號為 `claude`、`codex`、`agy`。Gemini CLI 不支援（其 CLI 不接受個人帳號）；要用 Gemini 訂閱請改用 Antigravity（`agy`），否則仍使用 API Key。

### Antigravity（`agy`，Gemini 訂閱）

1. 安裝 Antigravity CLI 後，在終端機執行一次 `agy` 並登入 Google 帳號。
2. `agy.exe` 通常不在 `PATH`（預設在 `%LOCALAPPDATA%\agy\bin\agy.exe`），helper 會自動找這個位置；也可設定環境變數 `CHARTPILOT_AGY_CLI` 指向完整路徑。
3. 預設模型 `gemini-4-hydrogen`（亦可填 `-low`／`-medium`／`-high`／`-xhigh` 變體）；推理強度與 ChartPilot 設定 1:1 對應。
4. 運作細節（agy 1.5.27 實測）：每一輪在暫存資料夾寫入 `GEMINI.md`（系統提示）與 `.agents\mcp_config.json`（只登記 `chartpilot` MCP 伺服器），不使用 `agy mcp add`、不改全域 `~\.gemini` 設定，也不使用 `--dangerously-skip-permissions`；
   透過 `--settings` 只允許 `mcp(chartpilot/*)` 並拒絕 `run_command` 等內建工具（拒絕規則未實測，真正的防線是 helper 對事件串流的檢查）。
   模型只能用內建 `read_file` 讀 `~\.gemini\antigravity-cli\mcp\chartpilot\` 下的工具說明、再用 `call_mcp_tool`（ServerName = `chartpilot`）呼叫工具，其他任何內建工具一律 `BUILTIN_TOOL_BLOCKED`。
5. 提示超過 24000 字元時改走 stdin（`--input-format stream-json`）；實測一次耗時約 125 秒（原因不明），因此請盡量避免超長提示。
6. 限制：agy 不支援圖片（會丟棄並回報 `imageDropped`；claude／codex 支援圖片）、沒有思考過程文字；額度用完與未登入的錯誤訊息尚未實測，是以關鍵字推測分類（`quota`、`limit reached`、`exhausted`、`sign in`、`login`、`unauthenticated`），分類不到會顯示 `CLI_ERROR` 與原始訊息。
7. 每次執行 agy 都會在 `~\.gemini\antigravity-cli` 留下一筆對話紀錄（無法關閉，請自行清理）。

## 安裝

1. 在 `chrome://extensions` 找到 ChartPilot 的擴充功能 ID（32 個 a–p 字母；設定頁的「CLI 訂閱」也會顯示）。
2. 在本資料夾開 PowerShell：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ExtensionId <你的擴充功能ID>
   ```

   先預覽、不寫入任何東西：加上 `-DryRun`。
3. 重新載入擴充功能，到「設定 → CLI 訂閱 → 測試連線」確認。

安裝會建立：`com.chartpilot.helper.json`、`chartpilot-helper.cmd`（本資料夾內）與登錄檔
`HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chartpilot.helper`（僅目前使用者）。
**不要移動本資料夾**；移動後請重新執行 `install.ps1`。

## 解除安裝

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1      # 加 -DryRun 可預覽
```

只會移除上述登錄檔機碼與兩個產生的檔案。

## 運作方式

```
擴充功能 --connectNative--> helper.mjs --spawn--> claude / codex / agy (無頭模式)
                                ^                       |
                                |  named pipe           | MCP stdio
                                +---- helper.mjs --mcp <-+
```

每一輪對話（或測試）一個 helper 行程、一個暫存資料夾 `%TEMP%\chartpilot\<turnId>`（結束後刪除，啟動時清掉超過 48 小時的殘留）。
CLI 只能使用 `chartpilot` 這個 MCP 伺服器提供的工具；它嘗試使用內建工具（Bash、檔案、網頁搜尋）時，
整輪會被中止（`BUILTIN_TOOL_BLOCKED`）。傳給 CLI 的環境變數會移除
`ANTHROPIC_*`／`OPENAI_*`／`CODEX_*` 的 `API_KEY`、`AUTH_TOKEN`、`BASE_URL`，確保使用訂閱登入。

圖片：每輪最多 20 張（總計 base64 不超過 48 MiB）。claude 以 `--input-format stream-json` 從 stdin 傳入（一行 user 訊息：文字區塊加每張圖一個 image 區塊）；codex 每張圖一個 `-i`；agy 不支援，會丟棄並回報 `imageDropped`。

執行中補充指令（僅 claude、且該輪有工具）：stdin 保持開啟，`ready` 帶 `inject:true`。擴充功能送 `{type:'inject',turnId,id,text,images?}`，helper 把它寫成一行 user 訊息；CLI 在目前步驟完成後讀取並回放（`--replay-user-messages`），helper 回 `{type:'injected',turnId,id}`。若回答已在串流中，CLI 會接著回第二段答案。最多等回放 60 秒。codex、agy 不支援，訊息在本輪結束後送出。

限制：每輪最多 3000 次工具呼叫、24 小時、單次工具 5 分鐘；按停止或關閉面板會終止整個 CLI 行程樹。

### 自我學習資料夾

擴充功能的「自我學習」會把預測與教訓備份到 `%LOCALAPPDATA%\ChartPilot\learning`（`forecasts.jsonl`、`outcomes.jsonl`、`lessons.json`）。
helper 只接受固定的三個檔名與 `status`／`append`／`read`／`write`／`open` 五種操作，路徑完全由 helper 決定（訊息中不能帶路徑），
拒絕符號連結，單次寫入有大小上限，且不使用 shell 或網路。沒有 helper 時資料仍存在瀏覽器內，可用設定中的「匯出 JSON」備份。

### 模型清單

擴充功能會請 helper 詢問已登入的 CLI 有哪些模型（Claude 的初始化訊息、`codex app-server` 的 `model/list`、`agy models`）。只讀取清單，不會呼叫模型；最久等 30 秒。

### Pine 腳本索引（CodeGraph）

Pine 工作室修改長腳本時，helper 會用 [CodeGraph](https://github.com/colbymchenry/codegraph) 建立索引並查詢函式與呼叫關係。
CodeGraph 不支援 Pine，所以 helper 先把腳本轉成行號相同的對照檔再執行 `codegraph init`；腳本改過後用 `codegraph sync` 更新。
索引放在 `%LOCALAPPDATA%\ChartPilot\pine-graph`，每個腳本一個資料夾，可以整個刪除，下次會重建。不使用網路。
找不到 `codegraph` 時此功能停用，AI 會照舊讀取整份腳本；也可用環境變數 `CHARTPILOT_CODEGRAPH` 指定位置。

## 出現「CLI 版本太舊」（CLI_OUTDATED）

例：`Claude Code 2.1.201 does not support this model; version 2.1.280 or newer is required`。代表本機 CLI 太舊，不支援你選的模型。三種解法：

1. 側欄 ⚙ 設定 →「訂閱登入」→ 按「一鍵更新」，確認後 helper 會執行固定的更新指令並顯示進度（Claude：npm 全域安裝的用 `npm install -g @anthropic-ai/claude-code@latest`，原生安裝的用 `claude update`；Codex：`npm install -g @openai/codex@latest`；Antigravity：`agy update`）。需要已安裝 Node.js／npm。
2. 或自己在終端機執行上面那行指令（設定畫面也有「複製」按鈕）。
3. 更新後按「檢查版本」或「測試連線」確認；仍過舊時請改選較舊的模型。

「一鍵更新」只會執行上述固定指令，不接受任何使用者輸入的字串。

**本機代理**：若環境變數或 `~/.claude/settings.json` 把 `ANTHROPIC_BASE_URL` 指向本機（`127.0.0.1`／`localhost`），Claude CLI 會連到那個代理而不是 Anthropic。設定中「略過本機代理，直連 Anthropic」（預設開）會讓 helper 在啟動 Claude 時改用 `https://api.anthropic.com`；非本機的公司閘道不受影響。想沿用代理就取消勾選。

## 找不到 CLI？

依序尋找：環境變數 `CHARTPILOT_CLAUDE_CLI`／`CHARTPILOT_CODEX_CLI`／`CHARTPILOT_AGY_CLI`（完整路徑）→ `PATH`、`~\.local\bin`、
`%APPDATA%\npm`、`%LOCALAPPDATA%\Microsoft\WinGet\Links` 中的 `<名稱>.exe` → npm 的 `<名稱>.cmd`（解析到 node_modules 內的進入點）。
`agy` 另外最後會找 `%LOCALAPPDATA%\agy\bin\agy.exe`。

## 進階（選用、未經實機驗證）

| 環境變數 | 作用 |
|---|---|
| `CHARTPILOT_CODEX_EXTRAS=1` | Codex 額外加上 `-s read-only`、`web_search="disabled"`、`model_reasoning_effort` |
| `CHARTPILOT_CLAUDE_ISOLATE=1` | Claude 加上 `--setting-sources project`（略過使用者層級 hooks／設定） |

## 測試

```powershell
node --test "test/*.test.mjs"
```

使用 `mock-cli\` 內的假 `claude`／`codex`／`agy`，不會呼叫真的 CLI，也不會寫入登錄檔。

## 疑難排解

| 錯誤代碼 | 意義與處理 |
|---|---|
| `HELPER_MISSING` | 尚未安裝，或擴充功能 ID 與安裝時不同（需重新 `install.ps1`） |
| `CLI_MISSING` | 找不到 claude／codex／agy，請安裝後登入 |
| `NOT_SIGNED_IN` | 在終端機執行 `claude`（再 `/login`）、`codex login`，或單獨執行一次 `agy` 登入 |
| `QUOTA` | 訂閱額度用完，稍後再試（每次工具往返都會消耗額度） |
| `MODEL_UNAVAILABLE` | 此帳號不能用該模型；Codex 請改選 `gpt-5.6-luna` 或留空；Antigravity 請留空或用 `gemini-4-hydrogen` 系列 |
