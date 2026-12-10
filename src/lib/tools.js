/**
 * AI 工具定義 (JSON Schema)、本地量化調度、破壞性操作確認與防封號限流器
 */

import { computeKeyLevels, computeSmcStructure } from './quant.js';
import { computeIndicators, INDICATOR_NAMES, INDICATORS, indicatorParamsSchema } from './indicators.js';
import * as backtestTools from './analysis/backtest.js';
import * as calendarTools from './analysis/calendar.js';
import * as cryptoTools from './analysis/crypto.js';
import * as patternsTools from './analysis/patterns.js';
import * as planTools from './analysis/plan.js';
import * as popularTools from './analysis/popular.js';
import * as riskTools from './analysis/risk.js';
import * as taifexTools from './analysis/taifex.js';
import * as wavesTools from './analysis/waves.js';

export const TOOL_LABELS_ZH = {
  get_symbol_interval: '讀取當前商品與時框',
  get_ohlcv_bars: '讀取圖表 K 線數據',
  compute_levels: '計算關鍵支撐壓力與技術指標',
  compute_smc: '分析 SMC 市場結構與 FVG 缺口',
  compute_indicators: '計算 LSS 狙擊手與常用技術指標',
  get_visible_range: '讀取畫面可視範圍',
  get_all_study_values: '讀取圖表指標數值',
  get_studies: '列出圖表技術指標',
  add_study: '新增技術指標至圖表',
  remove_study: '移除技術指標',
  remove_all_studies: '移除所有技術指標',
  draw_batch: '毫秒級批次繪製圖表標記',
  draw_hline: '繪製水平支撐／壓力線',
  create_shape: '繪製圖表標記',
  create_multipoint_shape: '繪製區間／趨勢線',
  draw_fib: '繪製斐波那契回撤',
  draw_position: '繪製多空盈虧比倉位框',
  record_forecast: '記錄預測（供日後自動評分）',
  list_drawings: '讀取圖表繪圖清單',
  clear_ai_drawings: '僅清除 AI 繪圖（保留原圖）',
  remove_drawing: '移除指定繪圖',
  remove_all_drawings: '清除圖表所有繪圖',
  clear_chart: '清空圖表所有指標與繪圖',
  change_symbol: '切換圖表商品',
  set_resolution: '切換圖表時間週期',
  get_strategy_report: '讀取策略回測績效報告',
  get_strategy_inputs: '讀取策略輸入參數',
  pine_read_script: '讀取 Pine 編輯器程式碼',
  pine_set_script: '寫入程式碼至 Pine 編輯器',
  pine_edit_script: '局部修改 Pine 編輯器程式碼',
  pine_get_errors: '讀取 Pine 編輯器編譯錯誤',
  pine_check: '執行 TradingView 編譯語法檢查',
  pine_restore_backup: '還原上一版 Pine 程式碼備份',
};

// 進階分析工具（src/lib/analysis/*）的中文標籤
Object.assign(TOOL_LABELS_ZH, {
  quick_backtest: '快速回測策略',
  historical_analogs: '搜尋歷史相似走勢',
  economic_calendar: '讀取財經日曆',
  tw_market_holidays: '查詢台股休市日',
  crypto_derivatives: '讀取加密貨幣衍生品數據',
  crypto_klines: '讀取加密貨幣交易所 K 線',
  detect_candle_patterns: '偵測 K 線型態',
  detect_chart_patterns: '偵測圖表型態',
  detect_divergence: '偵測指標背離',
  market_regime: '判斷市場狀態（趨勢／盤整）',
  volume_profile: '計算量價分佈',
  submit_trade_plan: '登記交易計畫',
  check_plan_consistency: '檢查交易計畫一致性',
  compute_popular_indicators: '計算常用技術指標',
  position_size: '計算部位大小',
  symbol_info: '查詢商品規格與交易時段',
  taifex_institutional: '讀取期交所三大法人',
  taifex_options_oi: '讀取選擇權未平倉',
  taifex_large_traders: '讀取大額交易人未沖銷部位',
  find_swings: '找出波段高低點',
  validate_wave_count: '驗證波浪計數',
  project_wave_targets: '推算波浪目標價',
});

/**
 * 客戶端強制攔截確認的破壞性操作清單（不依賴遠端標記，保障使用者圖表安全）
 */
export const DESTRUCTIVE_TOOLS = new Set([
  'clear_chart',
  'remove_all_studies',
  'remove_all_drawings',
]);

export function getToolLabel(name) {
  return TOOL_LABELS_ZH[name] || name;
}

export const COPILOT_TOOLS = [
  {
    name: 'compute_levels',
    description:
      '讀取當前圖表 K 線並在本地精確計算：ATR(14)、EMA(20/50/200)、RSI(14)、近期波段高低點（含 Unix 秒級時間戳）以及自動聚類排序的關鍵支撐區間與壓力區間。分析盤面或畫支撐壓力前請優先呼叫此工具！',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'integer',
          description: '要納入計算的近期 K 線數量（預設 200，範圍 50～500）。',
        },
      },
    },
  },
  {
    name: 'compute_smc',
    description:
      '讀取當前圖表 K 線並執行 SMC 聰明錢結構計算：判斷多空結構偏見、近期 BOS / CHoCH 結構突破點、尚未回補的 FVG 公允價值缺口（含上下緣價格與時間戳）以及有效訂單塊 Order Blocks。',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'integer',
          description: '要分析的近期 K 線數量（預設 200，範圍 50～500）。',
        },
      },
    },
  },
  {
    name: 'compute_indicators',
    description:
      '在本地以 JavaScript 對圖表 K 線精確計算常用技術指標（不會在 TradingView 上新增指標），只回傳最新值與訊號。' +
      '可用名稱：' +
      Object.entries(INDICATORS)
        .map(([k, v]) => `${k}＝${v.label}`)
        .join('；') +
      '。names 省略時回傳預設組（lss、rsi、macd、bollinger、ma、supertrend、adx）；傳 "all" 為全部（輸出過長時會自動截短並列出 omitted）。' +
      'LSS 與 pivots 以「日線／交易日」計算：日內時框會依 UTC 日期彙整並於 notes 註明。LSS 價位可直接交給 draw_hline／draw_batch 畫線。',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string', enum: [...INDICATOR_NAMES, 'all'] },
          description: '要計算的指標名稱清單。',
        },
        count: {
          type: 'integer',
          description: '納入計算的近期 K 線數量（預設 500，範圍 100～500；EMA200、一目均衡表需要較多根數）。',
        },
        params: {
          type: 'object',
          description: '選填：覆寫指標參數（例如 rsi_period、bb_period、ma_periods、session_offset_minutes），未填用預設值。',
          properties: indicatorParamsSchema(),
        },
      },
    },
  },
  {
    name: 'get_ohlcv_bars',
    description:
      '直接從當前圖表記憶體讀取最近 N 根 K 線的原始 OHLCV 數據（time 為 Unix 秒）。若只需統計摘要可傳 summary: true。',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'integer',
          description: '讀取根數（預設 60，最大 300）。',
        },
        summary: {
          type: 'boolean',
          description: '設為 true 時僅回傳區間開高低收與漲跌幅摘要。',
        },
      },
    },
  },
  {
    name: 'get_all_study_values',
    description: '讀取目前掛載在圖表上的所有技術指標名稱與最新一根 K 線的計算數值。',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_visible_range',
    description: '取得使用者目前螢幕可視的圖表時間範圍（from/to Unix 秒）與價格座標範圍。',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'draw_batch',
    description:
      '【推薦優先使用】毫秒級一次在圖表上批次畫出多個標記（水平支撐壓力線、帶中文標籤的支撐壓力矩形區間、趨勢線、斐波那契回撤、多空盈虧比倉位框）。所有物件皆鎖定不干擾雲端存檔，瞬間完成繪製。錨點時間會自動以更細時框（1D、60m、15m）的 K 棒細化為真實高低點時間並在細時框建立（切到 15m／30m／45m 也落在正確 K 棒），且圖形僅在不小於其精度的時框顯示；參數 refine_anchors:false 可停用。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '要批次繪製的圖形陣列。',
          items: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                enum: ['hline', 'zone', 'trend_line', 'fib', 'position', 'text'],
                description:
                  '圖形種類：hline=水平價位線, zone=支撐壓力矩形區間, trend_line=兩點趨勢線, fib=斐波那契回撤, position=多空進出場盈虧比倉位框, text=文字註解。',
              },
              price: {
                type: 'number',
                description: '用於 hline 或 text 的價格。',
              },
              time: {
                type: 'integer',
                description: '用於 text 或 position 的錨點 Unix 秒時間戳（可省略，自動對齊近期可視範圍）。',
              },
              startTime: {
                type: 'integer',
                description: '用於 zone / trend_line / fib 的起點 Unix 秒時間戳。',
              },
              endTime: {
                type: 'integer',
                description: '用於 zone / trend_line / fib 的終點 Unix 秒時間戳。',
              },
              startPrice: {
                type: 'number',
                description: '用於 zone（下緣價格）/ trend_line（起點價）/ fib（起點價）。',
              },
              endPrice: {
                type: 'number',
                description: '用於 zone（上緣價格）/ trend_line（終點價）/ fib（終點價）。',
              },
              color: {
                type: 'string',
                description: 'HEX 顏色碼，例如支撐 #089981、壓力 #F23645、關鍵線 #2962FF。',
              },
              width: {
                type: 'integer',
                description: '線條粗細 1～4（預設 2）。',
              },
              style: {
                type: 'integer',
                description: '線條樣式：0=實線, 1=點線, 2=虛線。',
              },
              label: {
                type: 'string',
                description: '用於 zone 區間中央或 text 的繁體中文標籤文字（如「日線支撐區」、「空頭 FVG」）。',
              },
              direction: {
                type: 'string',
                enum: ['long', 'short'],
                description: '用於 position：long=做多倉位框, short=做空倉位框。',
              },
              entry: {
                type: 'number',
                description: '用於 position：進場價格。',
              },
              stop: {
                type: 'number',
                description: '用於 position：停損價格。',
              },
              target: {
                type: 'number',
                description: '用於 position：停利目標價格。',
              },
            },
            required: ['kind'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'draw_hline',
    description: '在指定價格畫一條水平線（適合單獨標示支撐、壓力或觀點失效價位）。',
    parameters: {
      type: 'object',
      properties: {
        price: { type: 'number', description: '水平線價格。' },
        color: { type: 'string', description: 'HEX 顏色碼（如 #089981 或 #F23645）。' },
        width: { type: 'integer', description: '線寬 1～4（預設 2）。' },
        style: { type: 'integer', description: '0=實線, 1=點線, 2=虛線。' },
      },
      required: ['price'],
    },
  },
  {
    name: 'create_multipoint_shape',
    description: '繪製多錨點圖形，例如 rectangle（支撐壓力矩形區間）、trend_line（趨勢線）、ray（射線）或 parallel_channel（平行通道）。錨點時間會自動以更細時框（1D、60m、15m）的 K 棒細化為真實高低點時間並在細時框建立（切到 15m／30m／45m 也落在正確 K 棒），且圖形僅在不小於其精度的時框顯示；參數 refine_anchors:false 可停用。',
    parameters: {
      type: 'object',
      properties: {
        shape: {
          type: 'string',
          description: '圖形名稱：rectangle, trend_line, ray, parallel_channel, extended。',
        },
        points: {
          type: 'array',
          description: '至少兩個座標點 [{ time: Unix秒, price: 價格 }, ...]。',
          items: {
            type: 'object',
            properties: {
              time: { type: 'integer' },
              price: { type: 'number' },
            },
            required: ['time', 'price'],
          },
        },
        zoneLabel: {
          type: 'string',
          description: '當 shape 為 rectangle 時，自動標註在區間正中央的標籤文字。',
        },
        text: {
          type: 'string',
          description: '（選填）圖形上顯示的繁體中文標籤文字，例如「日線壓力帶」、「上升趨勢線」。',
        },
        overrides: {
          type: 'object',
          description: '樣式覆寫，如 { color: "#089981", linecolor: "#089981", linewidth: 2 }。',
        },
      },
      required: ['shape', 'points'],
    },
  },
  {
    name: 'draw_fib',
    description: '在兩個波段錨點之間繪製斐波那契回撤（fib_retracement）。錨點時間會自動以更細時框（1D、60m、15m）的 K 棒細化為真實高低點時間並在細時框建立（切到 15m／30m／45m 也落在正確 K 棒），且圖形僅在不小於其精度的時框顯示；參數 refine_anchors:false 可停用。',
    parameters: {
      type: 'object',
      properties: {
        start: {
          type: 'object',
          properties: { time: { type: 'integer' }, price: { type: 'number' } },
          required: ['time', 'price'],
        },
        end: {
          type: 'object',
          properties: { time: { type: 'integer' }, price: { type: 'number' } },
          required: ['time', 'price'],
        },
      },
      required: ['start', 'end'],
    },
  },
  {
    name: 'draw_position',
    description: '在圖表上繪製 TradingView 原生多頭（long）或空頭（short）進出場盈虧比倉位框。',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['long', 'short'], description: 'long 或 short。' },
        entry: { type: 'number', description: '進場價格。' },
        stop: { type: 'number', description: '停損價格（若省略會自動依 1.5x ATR 計算）。' },
        target: { type: 'number', description: '停利價格（若省略會自動依 3x ATR 計算）。' },
      },
      required: ['direction', 'entry'],
    },
  },
  {
    name: 'add_study',
    description: '新增 TradingView 內建技術指標至圖表（如 "Relative Strength Index", "Moving Average Exponential", "MACD", "Bollinger Bands", "Volume"）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'TradingView 內建指標英文名稱。' },
        force_overlay: { type: 'boolean', description: '是否強制疊加在主圖價格上。' },
        inputs: { type: 'object', description: '選填的指標參數物件（如 { length: 50 }）。' },
      },
      required: ['name'],
    },
  },
  {
    name: 'remove_study',
    description: '根據 study_id 移除圖表上的單一指標（可先由 get_studies 取得 id）。',
    parameters: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: '指標實體 ID。' },
      },
      required: ['study_id'],
    },
  },
  {
    name: 'list_drawings',
    description: '列出目前圖表上所有的繪圖物件與其 ID。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'remove_drawing',
    description: '根據繪圖 ID 移除單一繪圖物件。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '繪圖實體 ID。' },
      },
      required: ['id'],
    },
  },
  {
    name: 'clear_ai_drawings',
    description: '【安全推薦】僅清除由本擴充功能 AI 畫出的圖形，絕不會刪除使用者原本在 TradingView 雲端版面上自己畫的線。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'remove_all_drawings',
    description: '清除目前圖表上「所有」繪圖物件（包含使用者原本手動畫的線，保留技術指標）。若使用者只要求清除 AI 畫的圖，請改用 clear_ai_drawings。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'remove_all_studies',
    description: '移除目前圖表上所有的技術指標（保留繪圖物件）。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'clear_chart',
    description: '一次清空目前圖表上的所有技術指標與所有繪圖物件。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'change_symbol',
    description: '切換當前圖表的交易商品代號（例如 "NASDAQ:NVDA", "BINANCE:BTCUSDT", "TPE:2330"）。單輪對話限切換 3 次以保護帳號安全。',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: '商品代號。' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'set_resolution',
    description: '切換當前圖表的時間週期（例如 "1", "5", "15", "60", "240", "1D", "1W"）。單輪對話限切換 9 次（最多 9 個時框）。',
    parameters: {
      type: 'object',
      properties: {
        resolution: { type: 'string', description: '時框代碼（如 "15", "60", "240", "1D"）。' },
      },
      required: ['resolution'],
    },
  },
  {
    name: 'get_strategy_report',
    description: '若圖表上已掛載 Pine 策略，讀取 Strategy Tester 回測績效總覽（淨利、勝率、獲利因子、最大回撤、交易次數）。',
    parameters: { type: 'object', properties: {} },
  },
];

// ─────────────────────────────────────────────────────────────
// 進階分析工具（src/lib/analysis/*）：併入 Copilot 工具清單（Pine 模式不含）
// 與既有工具重名者略過，名稱須符合各家 API 限制。
// ─────────────────────────────────────────────────────────────
const ANALYSIS_MODULES = [
  backtestTools, calendarTools, cryptoTools, patternsTools, planTools,
  popularTools, riskTools, taifexTools, wavesTools,
];
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** name -> 模組（含 runTool） */
export const ANALYSIS_ROUTE = new Map();
export const ANALYSIS_TOOLS = [];
{
  const taken = new Set(COPILOT_TOOLS.map((t) => t.name));
  for (const mod of ANALYSIS_MODULES) {
    for (const def of mod.TOOL_DEFS || []) {
      if (!def || !TOOL_NAME_RE.test(def.name) || taken.has(def.name)) continue;
      taken.add(def.name);
      ANALYSIS_ROUTE.set(def.name, mod);
      ANALYSIS_TOOLS.push({ name: def.name, description: def.description, parameters: def.parameters });
    }
  }
  COPILOT_TOOLS.push(...ANALYSIS_TOOLS);
}

const ANALYSIS_MAX_RESULT_CHARS = 6000;

/**
 * 建立分析模組的 ctx 並執行；任何錯誤都轉成工具結果，不會丟出。
 * ctx = { getBars(count, resolution?), getSymbolInfo(), fetch, now }
 */
async function runAnalysisTool(name, args, execOnChart) {
  const mod = ANALYSIS_ROUTE.get(name);
  let infoPromise = null;
  const getSymbolInfo = () => {
    if (!infoPromise) {
      infoPromise = (async () => {
        const si = await execOnChart('get_symbol_interval', {});
        if (!si || si.status === 'error') return { symbol: '', resolution: '' };
        return { symbol: si.result?.symbol || '', resolution: si.result?.interval || '' };
      })();
    }
    return infoPromise;
  };
  const ctx = {
    getBars: async (count, resolution) => {
      if (resolution) {
        const info = await getSymbolInfo();
        if (info.resolution && String(resolution) !== String(info.resolution)) {
          throw new Error(`只能讀取目前圖表時框 ${info.resolution} 的 K 線（要求 ${resolution}）；請先用 set_resolution 切換。`);
        }
      }
      const n = Math.min(Math.max(Math.trunc(Number(count)) || 100, 1), 500);
      const r = await execOnChart('get_ohlcv_bars', { count: n });
      if (!r || r.status === 'error' || !Array.isArray(r.result?.bars)) {
        throw new Error(r?.result?.error || '無法讀取圖表 K 線');
      }
      return r.result.bars;
    },
    getSymbolInfo,
    fetch: (...a) => globalThis.fetch(...a),
    now: () => Date.now(),
  };
  try {
    const result = await mod.runTool(name, args, ctx);
    if (result === undefined || result === null || typeof result !== 'object') {
      return { status: 'ok', result: { value: result ?? null } };
    }
    const bad = Boolean(result.error) || result.ok === false;
    let out = result;
    try {
      if (JSON.stringify(result).length > ANALYSIS_MAX_RESULT_CHARS) {
        out = {
          truncated: true,
          summary: result.summary || '結果過長，已截斷。',
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          ...(result.error ? { error: result.error } : {}),
        };
      }
    } catch (_) { /* 無法序列化時原樣回傳 */ }
    return { status: bad ? 'error' : 'ok', result: out };
  } catch (err) {
    return { status: 'error', result: { error: `${name} 執行失敗：${err?.message || err}` } };
  }
}

export const PINE_TOOLS = [
  {
    name: 'pine_read_script',
    description: '讀取使用者目前在 TradingView Pine 編輯器中打開的完整程式碼與行數。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'pine_get_errors',
    description: '讀取目前 Pine 編輯器內的即時編譯錯誤（errors）與警告（warnings）標記及行號。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'pine_set_script',
    description: '將完整的 Pine Script 程式碼寫入 Pine 編輯器（寫入前會自動建立備份，若編輯器為唯讀會回報提示）。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '完整的 Pine Script 程式碼。' },
      },
      required: ['code'],
    },
  },
  {
    name: 'pine_edit_script',
    description: '以搜尋替換方式局部修改 Pine 編輯器中的程式碼（自動備份原稿，old_text 必須唯一匹配）。',
    parameters: {
      type: 'object',
      properties: {
        old_text: { type: 'string', description: '原本要被替換的程式碼片段。' },
        new_text: { type: 'string', description: '替換後的新程式碼片段。' },
      },
      required: ['old_text', 'new_text'],
    },
  },
  {
    name: 'pine_check',
    description: '將 Pine Script 原始碼送交 TradingView 內建編譯檢查器測試是否能無錯編譯（不會儲存雲端檔案）。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '要檢查語法的完整 Pine Script 程式碼。' },
      },
      required: ['source'],
    },
  },
  {
    name: 'pine_restore_backup',
    description: '復原上一次 AI 對 Pine 編輯器所做的修改，還原使用者原本的程式碼。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_strategy_report',
    description: '讀取當前圖表上策略回測報告的績效數據（總損益、勝率、Sharpe、Profit Factor、最大回撤）。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_strategy_inputs',
    description: '讀取當前圖表策略的所有可調輸入參數與目前設定值。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_all_study_values',
    description: '讀取當前圖表上掛載的指標清單與最新數值。',
    parameters: { type: 'object', properties: {} },
  },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 建立單次對話回合的工具執行調度器（內建防封號頻率保護與客戶端破壞性確認）
 */
export function createTurnToolExecutor({ execOnChart, confirmDestructive, onRequestConfirm, learning }) {
  // 商品與時框分開計數：商品最多 3 次；時框最多 9 次（支援一次分析 9 個時框）
  const MAX_SYMBOL_SWITCHES = 3;
  const MAX_RESOLUTION_SWITCHES = 9;
  let symbolSwitchCount = 0;
  let resolutionSwitchCount = 0;
  let lastSwitchAt = 0;
  let pineCheckCount = 0;

  return async function executeTool(name, args = {}) {
    // args 可能是 null／非物件（模型送出壞 JSON 時），一律當成空物件
    if (args === null || typeof args !== 'object' || Array.isArray(args)) args = {};

    // 1. 客戶端強制確認破壞性操作
    if (confirmDestructive && DESTRUCTIVE_TOOLS.has(name)) {
      const approved = await onRequestConfirm?.(getToolLabel(name), args);
      if (!approved) {
        return {
          status: 'error',
          result: { error: '使用者取消了此項清除操作，請勿重試。' },
        };
      }
    }

    // 2. 防封號安全限流閥：限制單輪對話切換商品／時框次數與最小間隔
    if (name === 'change_symbol' || name === 'set_resolution') {
      const isSymbol = name === 'change_symbol';
      const used = isSymbol ? symbolSwitchCount : resolutionSwitchCount;
      const limit = isSymbol ? MAX_SYMBOL_SWITCHES : MAX_RESOLUTION_SWITCHES;
      if (used >= limit) {
        return {
          status: 'error',
          result: {
            error: `已達單輪對話安全限流上限（最多切換 ${limit} 次${isSymbol ? '商品' : '時框'}，以保護使用者的 TradingView 帳號不觸發反爬蟲風控）。請根據目前已取得的數據完成分析。`,
          },
        };
      }
      const elapsed = Date.now() - lastSwitchAt;
      if (lastSwitchAt > 0 && elapsed < 1500) {
        await sleep(1500 - elapsed);
      }
      if (isSymbol) symbolSwitchCount++;
      else resolutionSwitchCount++;
      lastSwitchAt = Date.now();
    }

    if (name === 'pine_check') {
      if (pineCheckCount >= 3) {
        return {
          status: 'error',
          result: { error: '單輪編譯檢查已達 3 次上限，請直接檢查語法並輸出最終程式碼。' },
        };
      }
      pineCheckCount++;
    }

    // 3. 本地量化工具（直接從圖表記憶體抓 K 線並在本地 JS 運算，零雲端黑盒）
    if (name === 'compute_levels') {
      const count = Math.min(Math.max(Number(args.count) || 200, 50), 500);
      const barRes = await execOnChart('get_ohlcv_bars', { count });
      if (barRes.status === 'error' || !Array.isArray(barRes.result?.bars)) {
        return barRes;
      }
      const computed = computeKeyLevels(barRes.result.bars);
      return { status: computed.error ? 'error' : 'ok', result: computed };
    }

    if (name === 'compute_smc') {
      const count = Math.min(Math.max(Number(args.count) || 200, 50), 500);
      const barRes = await execOnChart('get_ohlcv_bars', { count });
      if (barRes.status === 'error' || !Array.isArray(barRes.result?.bars)) {
        return barRes;
      }
      const computed = computeSmcStructure(barRes.result.bars);
      return { status: computed.error ? 'error' : 'ok', result: computed };
    }

    if (name === 'compute_indicators') {
      const count = Math.min(Math.max(Number(args.count) || 500, 100), 500);
      const barRes = await execOnChart('get_ohlcv_bars', { count });
      if (barRes.status === 'error' || !Array.isArray(barRes.result?.bars)) {
        return barRes;
      }
      let interval = '';
      try {
        const si = await execOnChart('get_symbol_interval', {});
        if (si?.status !== 'error') interval = si?.result?.interval || '';
      } catch (_) {}
      const computed = computeIndicators(barRes.result.bars, { names: args.names, params: args.params, interval });
      return { status: computed.error ? 'error' : 'ok', result: computed };
    }

    // 3a. 進階分析模組（src/lib/analysis/*）：依名稱路由到模組 runTool，錯誤轉成工具結果
    if (ANALYSIS_ROUTE.has(name)) {
      return runAnalysisTool(name, args, execOnChart);
    }

    // 3b. 自我學習：record_forecast 由本地記錄（不送到頁面）；繪製倉位框時旁觀以便自動補記
    if (learning && name === 'record_forecast') {
      try {
        return await learning.recordForecast(args);
      } catch (err) {
        return { status: 'error', result: { error: `預測記錄失敗：${err?.message || err}` } };
      }
    }

    // 4. 其餘工具交由 TradingView 頁面內的 page-bridge 毫秒級執行
    const chartOut = await execOnChart(name, args);
    if (learning && (name === 'draw_position' || name === 'draw_batch')) {
      try {
        await learning.observeTool(name, args, chartOut);
      } catch (_) {
        /* 學習功能失敗不影響繪圖結果 */
      }
    }
    return chartOut;
  };
}
