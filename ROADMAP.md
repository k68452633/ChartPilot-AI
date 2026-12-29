# ChartPilot AI 開發路線圖（Roadmap）

> **更新日期**：2026-12-29  
> **目前基準版本**：`v1.5.2`  
> **專案定位**：純瀏覽器零安裝、自備 API Key、繁體中文（台灣交易習慣用語）的 TradingView AI Copilot 與 Pine Script v6 工作室。

---

## 核心架構與設計原則

1. **純瀏覽器、跨平台、零安裝**：純原生 ES Modules（無建置步驟、不依賴外部本機程式、無遙測、無登入、無訂閱）。
2. **低 Token 負擔與模組化開關**：保留核心 21 支看盤與繪圖工具常駐（約 3,050 tokens／輪）；進階工具一律採設定頁勾選開關，**未勾選時完全不送出 Schema（0 額外 Token 開銷）**，並依 `copilot`／`pine` 模式自動過濾。
3. **TradingView 帳號安全與防覆蓋鐵則**：
   - AI 繪圖預設鎖定暫存（`disableSave: true`），僅在使用者主動點擊「存到 TV 雲端」時才轉正存檔；「清除 AI 繪圖」絕不影響使用者原有繪圖。
   - 任何會寫入 TradingView 雲端的工具（如建立／停用／重啟／刪除快訊），一律強制加入 `DESTRUCTIVE_TOOLS`，經使用者點擊確認卡片後才執行。
   - Pine 編輯器寫入前優先確保不覆蓋使用者現有未存檔腳本。

---

## P0｜核心穩定性與工程基礎建設（最優先）

| 項目 | 目標與具體內容 | 涉及檔案／模組 | 狀態 |
|---|---|---|---|
| **繪圖錨點精度修正** | 修正大時框繪製線條切至小時框（15m／30m／45m）偏移問題：自動以更細時框 K 棒細化錨點時間，並設定圖形僅在合適精度時框顯示（支援 `refine_anchors: false` 關閉）。 | `src/content/page-bridge.js`, `src/lib/tools.js` | 規劃中 |
| **TV 雲端存檔保護與本機繪圖保留** | 「存到 TV 雲端」時若 TradingView 拒收部分圖形，保留為暫存並明確提示不遺失；補上幽靈繪圖清理、本機自動保留與切回商品自動還原（不影響原圖）。 | `src/content/page-bridge.js`, `src/lib/storage.js`, `src/sidepanel/sidepanel.js` | 規劃中 |
| **內建更新檢查** | 設定頁版本號旁加入「檢查更新」按鈕與 24 小時靜默檢查，純 GET 查詢 `k68452633/ChartPilot-AI` Releases（無 Release 時回退讀取 `main` 分支 `manifest.json`），零使用者資料上傳。 | `src/lib/update-check.js`（新增）, `sidepanel.html`, `src/sidepanel/sidepanel.js` | 規劃中 |
| **程式碼模組化與自動化測試** | 將 `src/sidepanel/sidepanel.js` 拆分為 `templates-ui.js`、`settings-ui.js`、`onboarding-ui.js` 等子模組；建立原生 `node --test` 自動化測試（`tests/`）涵蓋工具 Schema、Storage 預設與遷移、Prompt 組合、LLM 參數映射與繪圖邏輯。 | `src/sidepanel/`, `tests/`（新增） | 規劃中 |

---

## P1｜設定頁「勾選式工具模組開關」與工具擴充

### 1. 模組開關框架（底座）

| 項目 | 目標與具體內容 | 涉及檔案／模組 | 狀態 |
|---|---|---|---|
| **工具模組開關架構** | 於設定頁提供進階工具模組 Checkbox 勾選卡（預設關閉），即時顯示各模組預估 Token 成本、風險等級（唯讀／需確認雲端寫入）與當輪預估總 Token 數；於 `storage.js` 持久化偏好，並在 `tools.js`／`agent.js` 改以 `getToolsForTurn(mode, prefs)` 動態組裝工具清單。 | `src/lib/storage.js`, `src/lib/tools.js`, `src/lib/agent.js`, `sidepanel.html`, `src/sidepanel/sidepanel.js` | 規劃中 |

### 2. 可勾選進階模組（分批實作）

| 批次 | 模組名稱 | 包含工具 | 預估新增 Schema | 安全護欄與備註 | 狀態 |
|---|---|---|---:|---|---|
| **第 1 批** | **快訊管理（Alerts）** | `list_alerts`、`create_alert`、`stop_alerts`、`restart_alerts`、`delete_alert` | ~495 tokens | 透過 TradingView 快訊端點操作；所有建立／停用／重啟／刪除**強制加入 `DESTRUCTIVE_TOOLS` 走確認卡**。 | 規劃中 |
| **第 2 批** | **看盤掃描（自選＋選股＋總經）** | `get_active_watchlist`、`run_screener`、`get_economic_calendar`（可結合台股休市日查詢） | ~420 tokens | 全數唯讀、零雲端寫入風險。 | 規劃中 |
| **第 3 批** | **策略深化與讀圖強化** | `get_strategy_trades`、`get_strategy_equity`、`goto_trade`、`add_comparison`、`set_visible_range` | ~555 tokens | 零雲端寫入；強化策略逐筆回測診斷、跨商品疊加比較與區間導覽。 | 規劃中 |
| **第 4 批（拆分為獨立子模組）** | **本地進階分析工具組** | ① **進階技術指標與型態**：LSS、Supertrend、一目均衡、VWAP、量價分佈、K 線／圖表型態、背離、艾略特波浪<br>② **台指期籌碼（TAIFEX）**：三大法人、選擇權 OI、大額交易人<br>③ **加密衍生品**：Binance／Bybit／OKX 資金費率、OI、多空比<br>④ **策略回測與風控**：快速回測、部位大小計算、交易計畫一致性檢查 | 依子模組獨立計算（未勾選 0 token） | **拆分為獨立勾選子模組**，避免一次灌入 20+ 工具拉高每輪費用；全數本地運算或公開唯讀資料。 | 規劃中 |

---

## P2｜AI 對話體驗、Pine 工作室與範本強化

| 項目 | 目標與具體內容 | 涉及檔案／模組 | 狀態 |
|---|---|---|---|
| **AI 思考／推理檔位選擇** | 提供 5 檔（`預設不送`／`關閉`／`低`／`中`／`高`，預設不送維持最高跨端點相容性），精簡切換控制（兼容極簡模式）；依供應商協議自動映射 OpenAI `reasoning_effort`、OpenRouter／OrcaRouter `reasoning.effort`、DeepSeek `thinking.type`、Anthropic `thinking`／`output_config.effort`、Gemini `thinkingConfig`。 | `src/lib/llm.js`, `src/lib/storage.js`, `sidepanel.html`, `src/sidepanel/sidepanel.js` | 規劃中 |
| **多圖上傳與文字／JSON 檔案附件** | 單則訊息支援多張截圖／貼上／拖放與逐張移除，內建圖片張數與容量預算控制；支援附加文字／JSON 檔並隨對話紀錄保存與重試重送。 | `src/lib/llm.js`, `src/sidepanel/sidepanel.js`, `sidepanel.html` | 規劃中 |
| **AI 執行中插入新指令（Mid-run Inject）** | AI 思考或執行工具期間輸入的訊息可排入佇列，於下一次工具呼叫後自動送入對話；點擊「停止」時將未送出內容退回輸入框不遺失。 | `src/lib/agent.js`, `src/sidepanel/sidepanel.js` | 規劃中 |
| **Pine 工作室強化** | `pine_read_script` 預設一次讀取整份腳本，超長時自動支援 `start_line`／`end_line` 分頁讀取；提供自動編譯錯誤修復 loop back（附開關與本機歷史版本紀錄）；強化 TradingView 頁內浮動按鈕快速修復／修改腳本。 | `src/content/page-bridge.js`, `src/content/content.js`, `src/lib/agent.js`, `src/lib/tools.js` | 規劃中 |
| **範本強化與分析匯出** | 刪除範本防誤觸（確認提示或 3 秒 Undo）、`/` 斜線快捷選單、`{{商品}}`／`{{時框}}` 動態變數自動替換、範本 JSON 匯入／匯出；支援將 AI 分析報告、Pine 程式碼、繪圖規格與截圖匯出為本機檔案。 | `src/lib/storage.js`, `src/sidepanel/sidepanel.js`, `sidepanel.html` | 規劃中 |

---

## P3｜長期探索與邊界取捨

| 類別 | 項目 | 規劃說明 |
|---|---|---|
| **長期探索（純瀏覽器版）** | **輕量盯盤監控** | 純瀏覽器擴充內建、預設關閉、支援自訂檢查間隔與條件觸發。 |
| **長期探索（純瀏覽器版）** | **本機預測紀錄與覆盤學習** | 記錄 AI 關鍵預測與後續走勢結果，純存於瀏覽器本機並提供 JSON 匯出／匯入備份，不需外部程式。 |
| **目前不納入** | **本機 CLI 訂閱登入（`nativeMessaging` 輔助程式）** | 需安裝作業系統專屬腳本與本機 Node.js 常駐程式、新增 `nativeMessaging` 權限，與本專案「純瀏覽器、跨平台、零安裝即用」的核心定位衝突；未來若有高度需求再以獨立外掛另行評估。 |
