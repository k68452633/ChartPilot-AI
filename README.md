<div align="center">

<img src="icons/logo.png" width="96" alt="ChartPilot AI logo" />

# ChartPilot AI

**TradingView 智慧看盤與 Pine Script v6 助手 — 自備 API Key 或使用既有訂閱、資料留在本機、繁體中文**

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](#安裝)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![No backend](https://img.shields.io/badge/後端伺服器-不需要-success)](#隱私與安全)
[![BYOK](https://img.shields.io/badge/連線-API%20Key%20或訂閱登入-blue)](#設定-api-或訂閱登入)
[![Language](https://img.shields.io/badge/介面-繁體中文-red)](#)

</div>

> 本專案 fork 自 [k68452633/ChartPilot-AI](https://github.com/k68452633/ChartPilot-AI)（MIT），目前由 [WilliamFangCA](https://github.com/WilliamFangCA/ChartPilot-AI) 獨立維護；Issue、Release 與後續更新皆以本倉庫為準。

## 簡介

ChartPilot AI 是一個 Chromium 瀏覽器擴充功能（Manifest V3），在 TradingView 圖表旁開啟側邊欄，讓 AI 直接讀取圖表上的 K 線與指標數值、在本機計算支撐壓力與市場結構，並用「時間＋價格」座標把線畫回圖上；也能撰寫、編譯驗證並修復 Pine Script v6。

- **不使用截圖辨識**：數值直接取自 TradingView 頁面內的圖表物件，AI 不必「看圖再點滑鼠」，因此讀取與繪圖都很快。
- **連線方式二選一**：自備 API Key（OpenAI 相容端點、OpenAI、Claude、Gemini、DeepSeek、OpenRouter、OrcaRouter），或透過本機 helper 使用你已登入的 Claude Code／Codex／Antigravity CLI 訂閱。
- **本專案不提供 AI 算力**：安裝後請自行準備 API Key 或訂閱；不知道什麼是 API，請先查詢相關說明。

> 以下功能依賴 TradingView 網頁內部（非公開）介面，TradingView 改版時可能暫時失效，詳見[隱私與安全](#隱私與安全)。

## 介面預覽

速度比較影片（與一般以圖像辨識操作的 AI 瀏覽器外掛對比）：

https://github.com/user-attachments/assets/7af86394-3a25-4dbe-b414-cf9cb414608d

<img width="2745" height="1469" alt="ChartPilot AI 預覽 1" src="https://github.com/user-attachments/assets/0a9c3391-b990-4b0c-9156-da45ceeaa789" />
<img width="2738" height="1469" alt="ChartPilot AI 預覽 2" src="https://github.com/user-attachments/assets/b572a195-7e95-4f11-ae01-81d69ece89c0" />

<img width="1845" height="912" alt="ChartPilot AI 預覽 3" src="https://github.com/user-attachments/assets/6c83513c-2336-408b-ba3a-55c8938f303b" />

> 預覽圖來自早期版本，實際介面以目前版本為準。

## 目錄

- [主要功能](#主要功能)
- [安裝](#安裝)
- [設定 API 或訂閱登入](#設定-api-或訂閱登入)
- [使用教學](#使用教學)
- [AI 可用工具清單](#ai-可用工具清單)
- [檢查更新與升級](#檢查更新與升級)
- [隱私與安全](#隱私與安全)
- [專案結構](#專案結構)
- [開發與測試](#開發與測試)
- [常見問題](#常見問題)
- [授權與致謝](#授權與致謝) ・ [免責聲明](#免責聲明)

---

## 主要功能

### 圖表 Copilot 與繪圖

- **讀圖**：讀取 K 線（單次最多 500 根）、可視範圍、圖上所有指標的數值與繪圖清單。
- **本機計算**：ATR／EMA／RSI、支撐壓力區間聚類、SMC 結構（BOS／CHoCH／未回補 FVG／訂單塊），全部在你的電腦上以 JavaScript 運算。
- **批次繪圖**：一次畫出水平線、區間矩形、趨勢線、標記、斐波那契回撤與多空盈虧比倉位框；也可新增／移除指標、切換商品與時框（有頻率限流）。
- **AI 繪圖管理**：存到 TradingView 雲端、存到本機、依商品自動載入本機存檔、只清除 AI 畫的圖（不動你自己的繪圖）。
- **指令範本**：新對話首頁內建 20 組圖表範本（讀圖／畫圖／組合）與 13 組 Pine v6 範本；支援分類與關鍵字搜尋、星號釘選、對話中釘選快捷列、填入微調、原地編輯／複製／刪除、拖曳排序、還原內建範本，以及每個範本的前置／後置開關（執行前清舊圖／自動截圖、執行後自動存本機）。
- **多模態輸入**：圖表截圖分析、貼上圖片、附加文字檔、繁體中文語音輸入（瀏覽器語音辨識，需允許麥克風）。

### Pine Script 工作室

- 內建 10 組策略範本（雙均線＋ATR 停損、SuperTrend＋EMA 過濾、唐奇安海龜突破、TTM Squeeze、SMC BOS＋FVG 回踩、VWAP 回踩、MACD 零軸金叉、RSI 背離、MTF 共振、ATR 分批加碼）、1 組指標範本（布林通道＋RSI 均值回歸）與 2 組除錯範本（重繪檢查、修復編譯錯誤）。
- 產生腳本後自動呼叫 TradingView 編譯檢查，有錯誤就回傳給模型修正（單輪最多檢查 3 次，可在設定關閉）。
- **寫入前預檢**：在本機估算編譯後 token 數（TradingView 上限 100,256）、plot、`request.*`、變數數量與迴圈負載，超過上限時先精簡再寫入。數字是估算，不會實際執行腳本。
- **長腳本索引**：安裝 helper 與 [CodeGraph](https://github.com/colbymchenry/codegraph) 後，AI 修改約 300 行以上的腳本時可直接查函式與呼叫關係。
- 寫入前先開啟全新空白腳本，避免覆蓋你原本開著的腳本。
- **自動調參**：在目前圖表上逐一試指標或策略的參數（最多 4 個），以前 70% 資料挑選、後 30% 驗證，並標示過度擬合警訊；結束後還原原始設定，由你決定是否套用。
- Pine 編輯器內的「AI 修改」浮動對話窗（含差異預覽），以及編譯錯誤彈窗內的「AI 修復全部錯誤／僅修復此錯誤」按鈕。
- 讀取策略回測報告與輸入參數；「逐字稿轉腳本」可把交易教學逐字稿轉為 Pine 腳本。

### 分析工具包與指標

AI 在需要時會呼叫這些以程式碼計算的工具（而不是憑印象回答），每一步都會顯示在側邊欄「執行細節」：

| 範疇 | 內容 |
|---|---|
| **技術指標庫** | `compute_indicators`：LSS 狙擊手（George Angell 系統）、RSI、MACD、布林通道、SMA／EMA 組、Supertrend、Stochastic、ATR、Ichimoku、VWAP、Pivot Points、TTM Squeeze、ADX／DMI |
| **熱門社群指標** | `compute_popular_indicators`：UT Bot、WaveTrend、Chandelier Exit、Hull MA、Squeeze Momentum、Nadaraya-Watson 包絡線、支撐壓力通道、自動趨勢線、ICT 殺戮區（訊號附 K 線時間） |
| **型態與狀態** | K 線型態、圖表型態（雙頂底、頭肩、三角形、旗形、楔形、箱型）、RSI／MACD 背離、市場狀態（ADX／波動百分位判斷趨勢或盤整）、成交量分佈（POC／VAH／VAL） |
| **艾略特波浪** | 以 ATR 過濾的 ZigZag 找波段轉折、驗證波浪計數是否合規、推算下一浪的斐波那契價格與時間目標 |
| **回測與歷史統計** | `quick_backtest`：在目前圖表歷史 K 線上逐根模擬一條進出場規則（勝率、平均 R、期望值、獲利因子、最大回撤）；`historical_analogs`：找出歷史上相似的走勢並統計其後報酬分布。結果僅供參考，不代表未來表現 |
| **風險與商品規格** | `position_size`（依停損與風險比例計算口數／數量）、`symbol_info`（商品規格、交易時段、結算日；含台指期／微台／小台等台灣期貨） |
| **台灣期貨籌碼** | 三大法人期貨與選擇權未平倉、Put/Call 比與各履約價最大未平倉、大額交易人部位（資料來源為期交所公開資料） |
| **財經日曆與休市日** | Forex Factory 週曆（轉換為台北時間，可依影響程度與國家篩選）、台灣證交所休市日與下一個交易日 |
| **加密貨幣** | 永續合約資金費率、未平倉量變化、多空帳戶比、主動買賣比（Binance／Bybit／OKX 公開端點），以及不必切換圖表週期的交易所 K 線 |
| **交易計畫** | `submit_trade_plan` 登記結構化計畫（劇本、機率、進場／停損／目標、時間窗）並檢查價位方向與機率總和；`check_plan_consistency` 檢查圖上繪圖與計畫價位是否一致 |

> 這些工具只在 AI 判斷需要時才會呼叫；其中財經日曆、台灣籌碼與加密貨幣類工具會向上述公開資料來源發出唯讀請求（見[隱私與安全](#隱私與安全)）。

### 監控與自我學習

- **市場監控**（預設關閉）：側邊欄頂部按鈕開啟後，會定時對目前圖表重新分析。間隔可設為秒／分／時／日（最短 1 秒），可選擇每次到時間都更新、只在出現新 K 線時更新，或只在價格變動達門檻時更新，並可設定每次更新前是否先清除舊 AI 繪圖。監控時 AI 只分析目前圖表，不會切換商品或時框，也不會執行清空類的破壞性操作；結果存於歷史對話的「市場監控紀錄」（最近 20 則）。若出現無法重試的錯誤（例如額度用完、未登入）或連續 3 次更新失敗，監控會自動關閉。
- **AI 模擬交易**（設定視窗的「模擬交易」分頁，預設關閉）：搭配市場監控，由 AI 在本機模擬帳戶下單、調整停損停利與平倉。只使用模擬資金，不會送出真實訂單。
- **自我學習**（設定視窗的「自我學習」分頁，預設啟用，可關閉）：AI 以 `record_forecast` 記錄預測（繪製倉位框時也會自動補記），之後對照真實 K 線評分（命中／未中／逾期／未成交等），把失誤整理成教訓，並在下次相關分析時放進提示中提醒 AI。預設以規則產生教訓；也可選擇讓目前模型撰寫教訓（會額外消耗 token）。這**不是模型微調**，只是「記錄 → 評分 → 教訓 → 檢索」。資料存在 `chrome.storage.local`，可匯出／匯入 JSON；若已安裝 helper，另會備份到 `%LOCALAPPDATA%\ChartPilot\learning`。

### 訂閱登入（本機 CLI）

不想申請 API Key 時，可經由本機 helper（Chrome Native Messaging）使用你已登入的訂閱：

| 廠商 | 使用的 CLI |
|---|---|
| Claude | Claude Code（`claude`） |
| ChatGPT | Codex（`codex`） |
| Gemini | Google Antigravity（`agy`） |

- 僅支援 **Windows + Chrome**，需要 Node.js 20 以上與已安裝並登入的 CLI。
- 執行中可補充指令：Claude 會在目前步驟結束後讀到；Codex 與 Gemini 則在該回合結束後送出。
- 可選擇模型與推理強度；CLI 只能使用 ChartPilot 提供的圖表工具，嘗試使用內建的 Bash／檔案等工具時整輪會被中止。
- 模型清單會自動更新，並在同系列有新版時自動改用（可在設定關閉）；API 金鑰模式也適用。
- CLI 版本過舊時，設定畫面可「檢查版本」，並以「一鍵更新」執行 helper 內固定的更新指令（不接受任意指令）。
- 使用訂閱可能受廠商服務條款約束；設定畫面會顯示各廠商的提醒，請自行評估帳號風險。

詳細安裝與疑難排解見 [helper/README.md](helper/README.md)。

### 介面與體驗

- 全繁體中文；亮色／暗色主題；對話與介面獨立字體大小；6 款精選主色與自訂調色盤；交易主題與圖片頭像。
- 2 步驟新手引導（稱呼／字體／主色／頭像 → 連線設定）。
- **極簡模式**：隱藏模式切換列、釘選膠囊列與免責文字，並壓縮輸入區，適合小螢幕閱讀。
- 歷史對話保存於本機，支援關鍵字搜尋、依商品篩選；開啟歷史對話時會自動把 TradingView 切回該對話最後使用的商品。
- 單則訊息操作：存成範本、複製、重新生成；對話過程可隨時按停止。
- 頂部圖表列顯示目前連線的商品與時框，有多個圖表版面時可切換作用中的圖表。

---

## 安裝

> 目前以「載入未封裝項目」方式安裝，擴充功能本體不需要 `npm install`，也沒有建置步驟。

1. 下載本專案：[`Code → Download ZIP`](https://github.com/WilliamFangCA/ChartPilot-AI/archive/refs/heads/main.zip)、至 [Releases](https://github.com/WilliamFangCA/ChartPilot-AI/releases) 下載最新版本並解壓縮，或使用 `git clone https://github.com/WilliamFangCA/ChartPilot-AI.git`。
2. 瀏覽器開啟 `chrome://extensions/`（Edge：`edge://extensions/`）。
3. 開啟右上角 **開發人員模式**。
4. 點 **載入未封裝項目**，選擇專案根目錄（含 `manifest.json` 的資料夾）。
5. 開啟 [TradingView 圖表](https://www.tradingview.com/chart/)（已開啟的分頁請按 `F5`）。
6. 點瀏覽器工具列的 ChartPilot 圖示，開啟側邊欄。

支援 Chrome、Edge、Brave、Arc 等 Chromium 瀏覽器（需支援 Side Panel API，Chrome 114 以上）。

### 若要使用「訂閱登入」：另外安裝 helper

1. 在 `chrome://extensions/` 找到 ChartPilot 的擴充功能 ID（32 個英文字母；設定頁的訂閱登入區也會顯示）。
2. 在專案的 `helper` 資料夾開啟 PowerShell，執行：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ExtensionId <你的擴充功能ID>
   ```

   加上 `-DryRun` 可先預覽、不寫入任何東西。
3. 重新載入擴充功能，到「設定 → 訂閱登入 → 測試連線」確認。

安裝會在 helper 資料夾內產生設定檔，並在目前使用者的 Chrome Native Messaging 登錄檔（`HKCU`）登記。**請勿移動 helper 資料夾**，移動後需重新執行 `install.ps1`；解除安裝請執行 `uninstall.ps1`。細節見 [helper/README.md](helper/README.md)。

---

## 設定 API 或訂閱登入

首次開啟會啟動 **2 步驟新手引導**（步驟 1：稱呼／字體／主色／頭像 → 步驟 2：連線設定）；平時可點側邊欄上方的 **模型狀態膠囊** 或 ⚙ 圖示進入設定。設定的「API 連線」分頁上方可切換 **API 金鑰** 與 **訂閱登入**。

### API 金鑰

| 供應商 | 通訊協定 | 預設地址 | 備註 |
|---|---|---|---|
| 自訂 API 端點 | OpenAI 相容 | 自行填寫 | OneAPI、NewAPI、xAI、企業閘道、本機 Ollama（`http://localhost:11434/v1`）等皆可，Key 可留空 |
| OpenAI | OpenAI | `https://api.openai.com/v1` | 自動適配新一代推理模型參數 |
| Claude | Anthropic 原生 `/v1/messages` | `https://api.anthropic.com/v1` | 也支援相容的反向代理 |
| Gemini | Gemini 原生 | 見設定畫面 | |
| DeepSeek | OpenAI 相容 | `https://api.deepseek.com/v1` | |
| OpenRouter | OpenAI 相容 | `https://openrouter.ai/api/v1` | 單一金鑰即可切換多家廠商的模型 |
| OrcaRouter | OpenAI 相容 | `https://api.orcarouter.ai/v1` | |

1. 選供應商分頁，填入 **API 地址**、**API Key**、**模型 ID**（也可點建議模型）。
2. 按 **⚡ 測試連線**，確認通過。
3. 按 **儲存並套用**。

其他設定：溫度滑桿、「破壞性操作前先確認」、「Pine 產出後自動編譯驗證」，以及「外觀與個人設定」分頁。

> **模型建議**：圖表 Copilot 需要支援工具呼叫（function calling）的模型；截圖分析需要支援視覺的模型。

### 訂閱登入

1. 先依[安裝](#若要使用訂閱登入另外安裝-helper)完成 helper 安裝。
2. 在設定切到 **訂閱登入**，選擇廠商（Claude／ChatGPT／Gemini（Antigravity）），畫面會顯示該廠商的登入步驟（例如 Claude：在終端機執行 `claude` 後輸入 `/login`；Codex：`codex login`；Antigravity：執行一次 `agy` 並登入 Google 帳號）。
3. 選擇模型與推理強度，按「測試連線」。

---

## 使用教學

### 圖表 Copilot 模式

在 TradingView 開著圖表的狀態下，切到 **圖表 Copilot** 分頁。新對話首頁會顯示常用指令範本（預設顯示 `★ 已釘選`，可切換 `讀圖`／`畫圖`／`組合`／`全部` 或關鍵字搜尋），點範本標題即可執行；也可直接在底部輸入自然語言需求，例如：

- 「讀取當前 K 線，標出最重要的支撐與壓力區間並說明原因」
- 「做 SMC 分析，標出 BOS / CHoCH 與未回補的 FVG」
- 「畫出最近一個波段的斐波那契回撤」
- 「幫我加上 EMA 20、EMA 50 與 RSI，並解讀目前數值」
- 「依照目前結構給我進場、停損、停利，並畫出盈虧比倉位框」

AI 會依序呼叫工具（讀 K 線 → 本機計算 → 批次繪圖），側邊欄可展開「執行細節」查看每一步是否成功。

### AI 繪圖工具列（儲存／載入／清除）

| 按鈕 | 說明 |
|---|---|
| **存到 TV 雲端** | 把 AI 畫的暫存圖轉成一般 TradingView 繪圖（可拖曳編輯），並呼叫 TradingView 存檔寫入你的雲端版面。若自動存檔未成功，請手動 `Ctrl+S`。 |
| **存到本機** | 將目前商品的 AI 繪圖存進瀏覽器擴充功能（`chrome.storage.local`），依商品分開保存。 |
| **載入本機 (N)** | 本機有該商品存檔時才顯示，手動重新畫回圖表。 |
| **清除 AI 繪圖** | **只**刪除本擴充功能畫的圖，不會動到你自己畫的、存在 TradingView 雲端的圖。 |

**自動載入**：切換商品或重新整理 TradingView 後，若本機有該商品的存檔，會自動畫回圖表（每次頁面載入每個商品僅一次；你清除後不會又被畫回來；圖上已有 AI 繪圖時不覆蓋）。

> ⚠️ **請勿頻繁按「存到 TV 雲端」**：頻繁存檔可能被 TradingView 視為異常行為而導致帳號受限，風險由使用者自行承擔。
>
> 同一組線如果同時「存到本機」又「存到 TV 雲端」，重新整理後可能出現兩組重疊的線，建議一組線只存一處。已「存到 TV 雲端」的圖屬於你自己的繪圖，「清除 AI 繪圖」不會再刪除它。

### Pine Script 工作室

切到 **Pine 工作室 (v6)** 分頁（分類：`★ 已釘選`／`策略`／`指標`／`除錯`／`全部`）：

- **產生腳本**：遵循 Pine Script v6 規範；產出後自動編譯檢查，有錯誤會回傳給模型修正（可在設定關閉）。
- **安全載入編輯器**：自動開啟對應類型的全新空白腳本再寫入程式碼，並有未存檔偵測，避免覆蓋原本開著的腳本。
- **頁內「AI 修改」**：在 Pine 編輯器內針對現有腳本下指令，附差異預覽。
- **紅字錯誤修復**：編譯錯誤彈窗內提供「AI 修復全部錯誤／僅修復此錯誤」。
- **讀取回測報告與輸入參數**：讓 AI 根據策略績效提出優化方向。

---

## 為什麼讀圖與畫線很快

1. **資料本機算**：直接讀取 TradingView 網頁記憶體中的 K 線，用內建程式在你的電腦上計算指標、支撐壓力與市場結構。
2. **座標直接下指令**：用 TradingView 圖表 API 的 `createShape()` / `createMultipointShape()` 直接給「時間＋價格」畫圖，不模擬滑鼠，也不靠截圖。
3. **批次一次畫完**：`draw_batch` 一次畫出多個圖形，不必每畫一筆就等一次模型回應。
4. **暫存模式**：AI 繪圖預設鎖定且不存檔（`disableSave: true`、`lock: true`），不會污染你的雲端版面。
5. **存到雲端**：按下按鈕才把暫存圖用同樣座標重畫成可存檔物件，並呼叫 `saveChartToServer()`，與手動 `Ctrl+S` 相同。

---

## AI 可用工具清單

AI 透過 function calling 使用下列工具。

| 類別 | 工具 | 說明 |
|---|---|---|
| 讀取 | `get_ohlcv_bars` | 讀取 K 線 |
| | `get_visible_range` | 畫面可視範圍 |
| | `get_all_study_values` | 圖上所有指標的數值 |
| | `list_drawings` | 目前圖上繪圖清單 |
| 本機計算 | `compute_levels` | ATR / EMA / RSI / 支撐壓力區間 |
| | `compute_smc` | BOS / CHoCH / 未回補 FVG / 訂單塊 |
| | `compute_indicators` | LSS 狙擊手與常用技術指標 |
| 繪圖 | `draw_batch` | 批次畫水平線、區間矩形（含標籤）、趨勢線、標記等 |
| | `draw_hline` | 水平支撐／壓力線 |
| | `create_multipoint_shape` | 區間、趨勢線等多點圖形 |
| | `draw_fib` | 斐波那契回撤 |
| | `draw_position` | 多空盈虧比倉位框 |
| 清除 | `clear_ai_drawings` | 只清除 AI 畫的圖（優先使用） |
| | `remove_drawing` | 移除指定繪圖 |
| | `remove_all_drawings` ⚠ | 清除圖上所有繪圖（需確認） |
| | `remove_all_studies` ⚠ / `clear_chart` ⚠ | 清除全部指標／整張圖（需確認） |
| 指標 | `add_study` / `remove_study` | 新增／移除指標 |
| 圖表控制 | `change_symbol` / `set_resolution` | 切換商品／時框（有限流保護） |
| Pine | `pine_read_script` / `pine_set_script` / `pine_edit_script` | 讀取、寫入、局部修改 |
| | `pine_check` / `pine_get_errors` | 編譯檢查與讀取錯誤 |
| | `pine_preflight` | 在本機估算 token、各項上限與迴圈負載 |
| | `pine_graph` | 查詢長腳本的函式與呼叫關係（需 helper 與 CodeGraph） |
| | `pine_restore_backup` | 還原上一版 |
| 策略 | `get_strategy_report` / `get_strategy_inputs` | 回測績效與輸入參數 |
| | `tune_inputs` | 自動調參：試參數組合、樣本外驗證並還原 |
| 進階分析 | `quick_backtest` / `historical_analogs` | 快速回測／歷史相似走勢 |
| | `detect_candle_patterns` / `detect_chart_patterns` / `detect_divergence` | K 線型態／圖表型態／指標背離 |
| | `market_regime` / `volume_profile` | 市場狀態／量價分佈 |
| | `compute_popular_indicators` | 熱門社群指標 |
| | `find_swings` / `validate_wave_count` / `project_wave_targets` | 波段轉折／波浪驗證／目標推算 |
| | `position_size` / `symbol_info` | 部位大小／商品規格與時段 |
| | `taifex_institutional` / `taifex_options_oi` / `taifex_large_traders` | 三大法人／選擇權未平倉／大額交易人 |
| | `economic_calendar` / `tw_market_holidays` | 財經日曆／台股休市日 |
| | `crypto_derivatives` / `crypto_klines` | 加密貨幣衍生品數據／交易所 K 線 |
| 計畫與學習 | `submit_trade_plan` / `check_plan_consistency` | 登記交易計畫／檢查計畫與繪圖一致性 |
| | `record_forecast` | 記錄預測，供日後自動評分 |
| 模擬交易 | `paper_get_account` / `paper_history` | 模擬帳戶狀態／已平倉交易與績效 |
| | `paper_place_order` / `paper_modify` | 下模擬單／修改掛單或停損停利 |
| | `paper_cancel_order` / `paper_close_position` | 取消掛單／平倉 |

⚠ 標記的破壞性工具由用戶端強制攔截，須先經你確認（可在設定中調整）。切換商品單輪最多 3 次、切換時框單輪最多 9 次，且每次切換間隔至少 1.5 秒。

---

## 檢查更新與升級

- **手動檢查**：開啟設定視窗，在版本號旁按 **檢查更新**。
- **自動檢查**：側邊欄最多每 24 小時自動檢查一次。檢查只會向 GitHub 發出兩種唯讀 GET 請求（不帶 token、不含任何使用者資料）：首選本倉庫最新 Release；若尚無 Release，改讀 `main` 分支的 `manifest.json` 版本號。
- **有新版本時**：畫面會顯示「有新版本 vX.Y.Z」與「前往下載」連結；已是最新版時手動檢查會顯示回饋。
- **升級方式**（未封裝擴充功能不會自動更新）：
  1. 下載新版 ZIP 並解壓縮，**覆蓋原本載入的資料夾**（或在該資料夾執行 `git pull`）。
  2. 到 `chrome://extensions/` 按擴充功能的 ⟳ 重新載入。
  3. TradingView 分頁按 `F5`。

  請勿先移除再重裝，否則 API 設定與本機繪圖可能消失。
- **使用 helper 的使用者**：若新版的 [helper/README.md](helper/README.md) 或版本紀錄指出 helper 有變更，請在 `helper` 資料夾重新執行 `install.ps1`；擴充功能 ID 沒變且資料夾位置不變時通常不需要。
- 版本變更內容見 [CHANGELOG.md](CHANGELOG.md)。

---

## 隱私與安全

```mermaid
flowchart LR
    subgraph Browser["你的瀏覽器"]
        SP["側邊欄 (sidepanel)<br/>UI・對話・工具迴圈"]
        BG["背景 Service Worker<br/>訊息轉送"]
        CS["Content Script<br/>頁內 Pine 對話框"]
        PB["Page Bridge<br/>(注入 TradingView 頁面)"]
        TV["window.TradingViewApi"]
        ST[("chrome.storage.local<br/>設定・對話・本機繪圖・學習資料")]
    end
    LLM["你自己的 LLM API<br/>(OpenAI / Claude / Gemini / 自訂)"]
    HP["本機 helper (選用)<br/>Native Messaging"]
    CLI["claude / codex / agy<br/>(你已登入的 CLI)"]

    SP <--> BG <--> CS <--> PB <--> TV
    SP <--> ST
    SP -- "HTTPS 直連" --> LLM
    SP -. "訂閱登入" .-> HP -.-> CLI
```

- **無後端**：側邊欄直接以 `fetch` 連到你設定的 API 地址，沒有任何中介伺服器；使用訂閱登入時，則由本機 helper 啟動你自己的 CLI。
- **本機保存**：API Key、對話紀錄、範本、本機繪圖、模擬交易帳戶與自我學習資料皆在 `chrome.storage.local`。
- **會送到你的 LLM（或 CLI 的廠商）的內容**：你的提問、AI 為了回答而讀取的 K 線／指標／Pine 程式碼，以及你主動附加的截圖或檔案。
- **會對外發出的其他請求**：
  - 更新檢查：GitHub（見[檢查更新與升級](#檢查更新與升級)）。
  - 進階分析工具僅在 AI 呼叫時，才向公開資料來源發出唯讀請求，且不帶你的帳號資料：財經日曆（Forex Factory 週曆）、台灣證交所休市日與期交所籌碼資料、加密貨幣交易所公開端點（Binance／Bybit／OKX）。
- **不會有的行為**：沒有遙測、分析、廣告、登入或授權檢查。
- **helper 的安全設計**（若有安裝）：不開任何網路埠（stdio 加隨機命名的 named pipe）、不使用 `shell: true`、不需要系統管理員權限；CLI 只能使用 `chartpilot` 工具；傳給 CLI 的環境變數會移除 API Key 類設定以確保使用訂閱登入。
- **權限說明**：
  - `host_permissions: https://*/*, http://*/*`：因為 API 地址由你自訂（含本機 Ollama），且分析工具需連線公開資料來源。如只使用固定供應商，可自行縮小此範圍。
  - `storage`：保存設定與資料。`sidePanel`：顯示側邊欄。`activeTab`、`clipboardWrite`：截圖與複製程式碼。`nativeMessaging`：與選用的本機 helper 通訊。
  - Content Script 僅注入 `*.tradingview.com`。
- **API Key 安全**：Key 只存在你瀏覽器的 `chrome.storage.local`，僅用於向你設定的 API 地址發送請求；任何人取得你的瀏覽器設定檔即可讀取，請勿在公用電腦使用，並建議為此用途建立有額度上限的 Key。

### 帳號安全與使用須知

- 本工具透過 TradingView 網頁內部（非公開、未正式承諾穩定）的物件操作圖表，**不是官方 API**，TradingView 改版可能導致部分功能失效。
- 為降低風險：AI 繪圖預設不存檔、切換商品／時框有頻率限流、不做大量自動化請求。
- 是否違反 TradingView 使用條款、是否導致帳號受限，**由使用者自行判斷並承擔風險**；建議不要用於自動大量操作。
- 使用第三方 API 會產生費用，請留意你的用量；使用訂閱登入則會消耗訂閱額度。

---

## 專案結構

```
.
├── manifest.json              # MV3 設定
├── sidepanel.html             # 側邊欄頁面
├── mic-permission.html/.js    # 麥克風授權頁
├── icons/                     # 圖示
├── helper/                    # 選用：本機 helper（Native Messaging + MCP，訂閱登入用）
├── tests/ext/                 # 擴充功能單元測試
└── src/
    ├── background/background.js   # Service Worker：側邊欄開關、訊息轉送、截圖
    ├── content/
    │   ├── content.js             # 內容腳本：頁內 Pine「AI 修改」與錯誤修復 UI
    │   └── page-bridge.js         # 注入頁面：操作 TradingViewApi（讀取／繪圖／Pine 編輯器）
    ├── lib/
    │   ├── agent.js               # 多輪工具呼叫的 Agent 迴圈
    │   ├── llm.js                 # OpenAI / Anthropic / Gemini 串流與工具呼叫
    │   ├── cli-bridge.js          # 訂閱登入：經 helper 驅動本機 CLI
    │   ├── tools.js               # 工具 JSON Schema、中文名稱、確認與限流
    │   ├── quant.js               # 本機量化：ATR/EMA/RSI/支撐壓力/SMC
    │   ├── indicators.js          # 指標庫（含 LSS 狙擊手）
    │   ├── analysis/              # 進階分析工具：波浪、回測、風險、型態、計畫、日曆、加密貨幣、台灣期貨…
    │   ├── monitor.js             # 市場監控
    │   ├── paper/                 # 模擬交易：撮合引擎、帳戶保存、AI 工具、匯入匯出
    │   ├── tune/                  # 自動調參：搜尋、評分、執行與還原
    │   ├── learning.js            # 自我學習
    │   ├── update-check.js        # 更新檢查
    │   ├── prompts.js             # 系統提示詞
    │   ├── storage.js             # 設定、對話、範本、本機繪圖
    │   └── markdown.js            # 安全的 Markdown 渲染
    └── sidepanel/
        ├── sidepanel.js           # UI 控制器
        ├── learning-panel.js      # 「自我學習」設定分頁
        ├── paper-panel.js         # 「模擬交易」設定分頁
        ├── tune-panel.js          # 「自動調參」面板
        └── sidepanel.css          # 樣式與亮／暗主題
```

---

## 開發與測試

純 ES Modules，無建置流程。修改後在 `chrome://extensions/` 按 ⟳ 即可。

- 側邊欄除錯：在側邊欄按右鍵 → 檢查。
- Service Worker：`chrome://extensions/` → ChartPilot → 「Service Worker」。
- 頁面橋接：TradingView 分頁的 DevTools Console。
- 擴充功能測試（Node.js 內建測試執行器）：

  ```bash
  node --test "tests/ext/*.test.mjs"
  ```

- helper 測試（使用假 CLI，不會呼叫真的 CLI、也不會寫入登錄檔）：

  ```bash
  cd helper
  npm test
  ```

歡迎提交 [Issue](https://github.com/WilliamFangCA/ChartPilot-AI/issues) 與 Pull Request，詳見 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 常見問題

<details><summary>側邊欄顯示「未偵測到圖表」</summary>

請確認有開著 TradingView 圖表分頁（網址含 `/chart/`），按 `F5` 重新整理後，在側邊欄按重新連線。
</details>

<details><summary>工具呼叫全部失敗</summary>

確認模型支援 function calling；使用代理端點時，先用「測試連線」檢查，並展開執行細節查看錯誤訊息。
</details>

<details><summary>畫圖成功但沒看到線</summary>

檢查圖表是否被其他版面遮住、商品是否切換過；也可按「載入本機」重新畫回。
</details>

<details><summary>訂閱登入顯示 HELPER_MISSING／CLI_MISSING／NOT_SIGNED_IN 等錯誤</summary>

分別代表尚未安裝 helper（或擴充功能 ID 與安裝時不同，需重新執行 `install.ps1`）、找不到 CLI、尚未登入 CLI。完整對照表見 [helper/README.md](helper/README.md)。
</details>

<details><summary>可以上架 Chrome 線上應用程式商店嗎？</summary>

技術上可以，但需改用較精簡的 `host_permissions` 並提供隱私權政策；目前僅提供「載入未封裝項目」安裝。
</details>

### 疑難排解：對話紀錄 log

使用「訂閱登入」（本機 CLI）時，helper 會把**每一回合**實際送給 CLI 的內容存成紀錄，方便查出「這則訊息為什麼被擋（例如 `SAFEGUARD_FLAGGED`）」「到底送了什麼」「這回合用的是哪一個 Claude 帳號」。出錯時，側邊欄的錯誤訊息最後一行會寫出該回合的資料夾：`紀錄：<路徑>`。

- **位置**：`%LOCALAPPDATA%\ChartPilot\logs\<YYYY-MM-DD>\<HHmmss>-<turnId>\`（一回合一個資料夾）。
- **檔案**：
  - `request.json`：時間、供應商、模型、推理強度、CLI 版本與路徑、**使用的帳號**（Claude：email、組織名稱、方案類型，每回合重新讀取，切換帳號後下一回合就會變）、CLI 指令列參數（不含環境變數）、提示詞與系統提示的字數、附圖的格式與大小。
  - `system.md`、`prompt.md`：實際送給 CLI 的系統提示與提示詞原文。
  - `events.jsonl`：CLI 輸出的事件逐行原文（上限 12 MB，超過會以一行 `truncated` 標記）。
  - `stderr.txt`：CLI 的完整錯誤輸出（上限 256 KB）。
  - `result.json`：最後回給擴充功能的結果（完成，或錯誤碼與詳情）、耗時與 CLI 結束代碼。
- **保留期限**：每次開始新回合時，自動刪除超過 14 天的日期資料夾（只刪 `logs` 底下名稱為 `YYYY-MM-DD` 的資料夾，其他檔案不動）。
- **帳號資訊**：只讀 `~\.claude.json`（設了 `CLAUDE_CONFIG_DIR` 則讀該資料夾內的 `.claude.json`）中的 email、組織名稱與方案類型；不會開啟 `.credentials.json`，也不會記錄任何 token。
- **隱私**：紀錄包含**完整的提示詞與回覆內容**，只存在你的這台電腦，不會上傳到任何地方；分享紀錄給別人之前請先檢查內容。想清除時直接刪除該資料夾即可。
- 紀錄寫入失敗（例如資料夾無法建立）不會影響分析，只是該回合沒有紀錄。

---

## 授權與致謝

- 授權：[MIT License](LICENSE)。
- 本專案 fork 自 [k68452633/ChartPilot-AI](https://github.com/k68452633/ChartPilot-AI)（MIT），感謝原作者與所有貢獻者奠定基礎；目前由 [WilliamFangCA](https://github.com/WilliamFangCA/ChartPilot-AI) 獨立維護，兩個專案的後續發展互不隸屬。
- 版本紀錄見 [CHANGELOG.md](CHANGELOG.md)。

## 免責聲明

- 本專案與 TradingView、OpenAI、Anthropic、Google 等公司無任何隸屬或背書關係，相關名稱為各自所有者的商標。
- **AI 輸出與工具計算結果不構成投資建議。** 支撐壓力、進出場價位、回測與歷史統計皆為模型與演算法推論，不保證任何結果，請自行判斷並控管風險。
- 使用本專案所產生的任何交易損益、帳號限制或費用，由使用者自行承擔。
