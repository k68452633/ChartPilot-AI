/**
 * 本機設定與狀態儲存管理 (chrome.storage.local)
 * 完全保存在使用者瀏覽器本地，不經過任何第三方伺服器。
 */

import { PINE_VERSIONS_KEY, PINE_VERSIONS_CAP, addVersion, finalizeVersions } from './pine-loop.js';

export const STORAGE_KEYS = {
  API_CONFIG: 'cp_api_config',
  THEME: 'cp_theme',
  PREFS: 'cp_preferences',
  SESSIONS: 'cp_chat_sessions',
  ACTIVE_SESSION: 'cp_active_session',
  TEMPLATES_COPILOT: 'cp_templates_copilot',
  TEMPLATES_COPILOT_VER: 'cp_templates_copilot_ver',
  TEMPLATES_PINE: 'cp_templates_pine',
  TEMPLATES_PINE_VER: 'cp_templates_pine_ver',
  LOCAL_DRAWINGS: 'cp_local_drawings',
  PINE_VERSIONS: PINE_VERSIONS_KEY,
};

/**
 * 內建 API 供應商預設集（使用者可隨時自訂 API 地址、API Key 與模型名稱）
 */
export const PROVIDER_PRESETS = {
  custom: {
    id: 'custom',
    name: '自訂 API 端點 (OpenAI 相容)',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.3-astra',
    suggestedModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'claude-opus-5-6', 'gemini-4-carbon', 'deepseek-v4-pro'],
    placeholderUrl: 'https://your-api-endpoint.com/v1',
    placeholderKey: 'sk-...',
    keyOptional: true,
    hint: '支援任何相容 OpenAI /v1/chat/completions 格式的中轉站、企業閘道、OneAPI、NewAPI、DeepSeek、xAI 或本地 Ollama (http://localhost:11434/v1)。',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI 官方',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.3-astra',
    suggestedModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    placeholderUrl: 'https://api.openai.com/v1',
    placeholderKey: 'sk-proj-...',
    keyOptional: false,
    hint: '直連 OpenAI 官方 API，完整支援串流輸出、圖片視覺分析與多輪工具呼叫。',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-opus-5-6',
    suggestedModels: [
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
    ],
    placeholderUrl: 'https://api.anthropic.com/v1',
    placeholderKey: 'sk-ant-...',
    keyOptional: false,
    hint: '採用 Anthropic 原生 /v1/messages 協議（亦支援相容 Claude 原生格式的反向代理端點），撰寫 Pine Script v6 能力極強。',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-4-carbon',
    suggestedModels: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta',
    placeholderKey: 'AIzaSy...',
    keyOptional: false,
    hint: '採用 Google Gemini 原生 v1beta 協議，支援長上下文、圖表視覺辨識與 Function Calling。',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-opus-5.6',
    suggestedModels: [
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'openai/gpt-6.3-astra',
      'google/gemini-4-carbon',
      'deepseek/deepseek-v4.1-flash',
    ],
    placeholderUrl: 'https://openrouter.ai/api/v1',
    placeholderKey: 'sk-or-v1-...',
    keyOptional: false,
    hint: '透過單一 OpenRouter 金鑰即可自由切換 Claude、GPT、Gemini、DeepSeek 等數百種模型。',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    suggestedModels: [
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-chat',
      'deepseek-reasoner',
    ],
    placeholderUrl: 'https://api.deepseek.com/v1',
    placeholderKey: 'sk-...',
    keyOptional: false,
    hint: '直連 DeepSeek 官方 API（OpenAI 相容格式），deepseek-flash 支援圖表視覺辨識與工具呼叫，deepseek-v4-pro 擅長深度推理與 Pine 腳本開發。',
  },
  orcarouter: {
    id: 'orcarouter',
    name: 'OrcaRouter',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.orcarouter.ai/v1',
    defaultModel: 'orcarouter/auto',
    suggestedModels: [
      'orcarouter/auto',
      'openai/gpt-6.3-astra',
      'openai/gpt-6.2-sol',
      'anthropic/claude-opus-5.6',
      'google/gemini-4-carbon',
      'deepseek/deepseek-v4.1-flash',
    ],
    placeholderUrl: 'https://api.orcarouter.ai/v1',
    placeholderKey: 'sk-orca-...',
    keyOptional: false,
    hint: '透過單一 OrcaRouter 金鑰存取 200+ 模型（零加價、隱私不記錄），支援 orcarouter/auto 智慧路由與自動故障切換。',
  },
  cli: {
    id: 'cli',
    name: '訂閱制（本機 CLI）',
    protocol: 'cli',
    defaultBaseUrl: '',
    defaultModel: '',
    suggestedModels: [],
    placeholderUrl: '',
    placeholderKey: '',
    keyOptional: true,
    hint: '用已登入的官方 CLI，免 API Key；工具呼叫耗訂閱額度。',
  },
};

/**
 * 訂閱制（本機 CLI）可選的廠商。defaultModel 空字串＝使用 CLI 自己的預設模型。
 * 之後要加廠商只需在此新增一筆並讓 helper 支援。
 */
export const CLI_VENDORS = {
  claude: {
    label: 'Claude',
    cliBin: 'claude',
    models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'],
    defaultModel: 'claude-opus-5-6',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    tos: '用自己的 Claude 訂閱，工具呼叫會耗用訂閱額度。',
    tosWarn: false,
    loginCmd: 'claude',
    loginSteps: '在終端機執行 claude 一次，再輸入 /login 完成登入。',
  },
  codex: {
    label: 'ChatGPT',
    cliBin: 'codex',
    models: ['gpt-6-luna', 'gpt-5.6-luna'],
    defaultModel: 'gpt-6-luna',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    tos: '廠商對自動化使用訂閱的規定不明，請自行評估帳號風險。',
    tosWarn: true,
    loginCmd: 'codex login',
    loginSteps: '在終端機執行 codex login，以 ChatGPT 帳號登入。',
  },
  agy: {
    label: 'Gemini（Antigravity）',
    cliBin: 'agy',
    models: ['gemini-4-hydrogen', 'gemini-helium'],
    defaultModel: 'gemini-4-hydrogen',
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    tos: '廠商對自動化使用訂閱的規定不明，請自行評估帳號風險。',
    tosWarn: true,
    loginCmd: '%LOCALAPPDATA%\\agy\\bin\\agy.exe',
    loginSteps: '執行一次 %LOCALAPPDATA%\\agy\\bin\\agy.exe，並以 Google 帳號登入。',
  },
};

/** 舊版曾存過的廠商代號 → 現行代號（gemini 現在對應 Antigravity CLI） */
const CLI_VENDOR_ALIASES = { gemini: 'agy' };

/** 任何輸入 → 有效的 CLI 廠商代號；無法辨識回傳 'claude' */
export function resolveCliVendorId(v) {
  const id = CLI_VENDOR_ALIASES[v] || v;
  return Object.prototype.hasOwnProperty.call(CLI_VENDORS, id) ? id : 'claude';
}

/** 舊版存過的 Claude 別名 / 被拒的模型 → 現行可用模型（只在載入設定時遷移） */
const CLI_LEGACY_MODELS = {
  claude: { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5' },
};

/** 該廠商的有效強度；無效或不在該廠商清單內的值一律回到 high（或該廠商預設） */
export function clampCliEffort(vendorId, value) {
  const v = CLI_VENDORS[resolveCliVendorId(vendorId)];
  return v.efforts.includes(value) ? value : v.defaultEffort;
}

/**
 * 某廠商目前要用的模型：profile.models[vendor] → （舊格式）profile.model 僅限該 profile 的 cliVendor → 廠商預設。
 * 自訂模型（任意字串）原樣保留。
 */
export function cliModelOf(profile, vendorId) {
  const id = resolveCliVendorId(vendorId);
  const models = profile?.models;
  if (models && typeof models === 'object') {
    const m = typeof models[id] === 'string' ? models[id].trim() : '';
    return m || CLI_VENDORS[id].defaultModel;
  }
  if (resolveCliVendorId(profile?.cliVendor) === id) {
    const legacy = typeof profile?.model === 'string' ? profile.model.trim() : '';
    if (legacy) return legacy;
  }
  return CLI_VENDORS[id].defaultModel;
}

/** 某廠商目前的強度：profile.efforts[vendor] → 全域 reasoningEffort（舊格式沿用，會被夾到該廠商清單）→ 預設 */
export function cliEffortOf(profile, vendorId, globalEffort) {
  const id = resolveCliVendorId(vendorId);
  const efforts = profile?.efforts;
  const raw = efforts && typeof efforts === 'object' && efforts[id] !== undefined ? efforts[id] : globalEffort;
  return clampCliEffort(id, raw);
}

/** 補齊 / 遷移 cli profile：cliVendor、models{}、efforts{}；model 永遠鏡射目前廠商的模型 */
function normalizeCliProfile(prof, globalEffort) {
  const out = { ...prof };
  const vendor = resolveCliVendorId(prof?.cliVendor);
  const hadModels = prof?.models && typeof prof.models === 'object';
  const models = {};
  const efforts = {};
  for (const id of Object.keys(CLI_VENDORS)) {
    let m = '';
    if (hadModels && typeof prof.models[id] === 'string') m = prof.models[id].trim();
    else if (!hadModels && id === vendor && typeof prof?.model === 'string') m = prof.model.trim();
    m = CLI_LEGACY_MODELS[id]?.[m] || m;
    models[id] = m || CLI_VENDORS[id].defaultModel;
    const e = prof?.efforts && typeof prof.efforts === 'object' ? prof.efforts[id] : undefined;
    efforts[id] = clampCliEffort(id, e === undefined ? globalEffort : e);
  }
  out.cliVendor = vendor;
  out.models = models;
  out.efforts = efforts;
  out.model = models[vendor];
  // 直連 Anthropic（略過本機代理）：預設開；只有明確 false 才關
  out.bypassLocalProxy = prof?.bypassLocalProxy !== false;
  return out;
}

export const TEMPLATE_CATEGORIES = {
  read: '讀圖',
  draw: '畫圖',
  combo: '組合',
  custom: '自訂',
};

export const PINE_TEMPLATE_CATEGORIES = {
  strategy: '策略',
  indicator: '指標',
  debug: '除錯',
  custom: '自訂',
};

const CURRENT_COPILOT_TEMPLATES_VER = 2;
const CURRENT_PINE_TEMPLATES_VER = 2;
const LEGACY_COPILOT_TEMPLATE_IDS = new Set([
  'tpl-full-plan',
  'tpl-sr-zones',
  'tpl-smc',
  'tpl-mtf',
  'tpl-clear',
]);

export const DEFAULT_TEMPLATES = {
  copilot: [
    // ── A. 讀圖類（只分析，不畫圖）────────────────────────────
    {
      id: 'tpl-r1-quick-scan',
      name: '30 秒盤面快篩',
      category: 'read',
      pinned: true,
      body: '請先讀取當前圖表 K 線與技術數據（get_ohlcv_bars、compute_levels），做 30 秒盤面快篩：用精簡條列總結目前趨勢方向、現價相對關鍵支撐／壓力的位置、動能強弱與主要風險，最後直接給出明確結論（「偏多觀察／偏空觀察／觀望等待」）與關鍵觸發價位。只分析，不要在圖表上畫圖。',
    },
    {
      id: 'tpl-r2-trend',
      name: '趨勢判斷',
      category: 'read',
      pinned: false,
      body: '請讀取當前圖表 K 線與均線數據（compute_levels，含 EMA 20/50/200），判斷目前處於上升趨勢、下降趨勢還是盤整區間：說明均線排列、高低點結構（HH/HL 或 LH/LL）與趨勢轉折的關鍵防守價位。只分析，不要畫圖。',
    },
    {
      id: 'tpl-r9-location',
      name: '目前位置評估',
      category: 'read',
      pinned: false,
      body: '請讀取當前圖表 K 線並計算支撐壓力與 ATR（compute_levels），評估「現在這個價位進場划不划算」：列出目前現價距離最近支撐與最近壓力的百分比與 ATR 倍數、估算此時做多與做空的潛在盈虧比，明確說明目前屬於好位置還是追高／殺低的半山腰。只分析，不要畫圖。',
    },
    {
      id: 'tpl-r11-screenshot',
      name: '圖表截圖解讀',
      category: 'read',
      pinned: false,
      autoCapture: true,
      body: '請結合我附上的這張 TradingView 圖表截圖與目前 K 線數據，解讀畫面中的價格結構、既有指標或繪圖的視覺狀態、關鍵多空分界與潛在風險，並給我具體的觀察重點。只分析，不要畫圖。',
    },
    {
      id: 'tpl-r14-position-check',
      name: '現有持倉診斷',
      category: 'read',
      pinned: false,
      body: '請先讀取當前圖表 K 線與支撐壓力／ATR（compute_levels），協助診斷我目前的持倉（若我未補充方向與成本價，請先以目前結構分別列出「持有多單」與「持有空單」的處理建議）：給出關鍵結構保護位、移動停損參考價位、分批停利區間，以及何時應果斷離場的失效條件。只分析，不要畫圖。',
    },

    // ── B. 畫圖類（讀圖後直接畫在圖表上）──────────────────────
    {
      id: 'tpl-d1-sr-zones',
      name: '支撐壓力區間',
      category: 'draw',
      pinned: true,
      body: '請讀取當前圖表 K 線並計算關鍵支撐與壓力（compute_levels），使用 draw_batch 在圖表上畫出最重要的支撐區間與壓力區間（矩形 zone 附繁體中文標籤，搭配最關鍵水平線 hline），並簡要說明每個區間的依據與操作意義。',
    },
    {
      id: 'tpl-d3-smc',
      name: 'SMC 結構標記',
      category: 'draw',
      pinned: false,
      body: '請對當前圖表執行 SMC 聰明錢結構分析（compute_smc），使用 draw_batch 在圖表上標出關鍵 BOS / CHoCH 結構點、未回補的 FVG 公允價值缺口與有效訂單塊（OB），加上精簡繁中標籤，並解讀目前機構訂單流方向。',
    },
    {
      id: 'tpl-d4-fib-retrace',
      name: '斐波那契回撤',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線找出近期最明確的主波段高低點，計算關鍵支撐壓力（compute_levels），使用 draw_fib 畫出斐波那契回撤，並指出 0.382 / 0.5 / 0.618 是否與關鍵支撐壓力重合、適合觀察回踩的價位帶。',
    },
    {
      id: 'tpl-d6-long-pos',
      name: '多單盈虧比倉位框',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線與支撐壓力／ATR（compute_levels），規劃一筆符合結構的做多計畫（盈虧比至少 1:2）：使用 draw_position 在圖表上畫出多單倉位框（標明進場價、結構停損與目標停利），並說明進場條件與失效價位；若目前結構明顯不適合做多，請先提醒風險再提供關鍵反轉參考位。',
    },
    {
      id: 'tpl-d7-short-pos',
      name: '空單盈虧比倉位框',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線與支撐壓力／ATR（compute_levels），規劃一筆符合結構的做空計畫（盈虧比至少 1:2）：使用 draw_position 在圖表上畫出空單倉位框（標明進場價、結構停損與目標停利），並說明進場條件與失效價位；若目前結構明顯不適合做空，請先提醒風險再提供關鍵轉弱參考位。',
    },
    {
      id: 'tpl-d8-trend-channel',
      name: '趨勢線／平行通道',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線辨識近期主要波段高低點，使用 create_multipoint_shape（trend_line 或 parallel_channel）在圖表上畫出當前最具參考價值的上升／下降趨勢線或平行通道，標記軌道支撐、壓力與跌破／突破的轉折位置，並提醒此連線僅供結構參考。',
    },
    {
      id: 'tpl-d9-range-box',
      name: '盤整箱型',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線判斷近期的盤整箱體區間，使用 draw_batch 在圖表上畫出盤整矩形箱體（zone）並標示箱體上緣突破參考線、下緣跌破參考線與箱體中軸（hline），最後說明高拋低吸與真突破確認的觀察重點。',
    },
    {
      id: 'tpl-d10-liquidity',
      name: '前高前低／流動性池',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線（若目前為短時框，可視需要切一次日線讀取前日高低點後切回原時框），找出前日／前週高低點與等高點（EQH）／等低點（EQL）等流動性集中區，使用 draw_batch 以水平線（hline）與標籤標在圖表上，並說明哪些位置容易發生掃停損插針。',
    },
    {
      id: 'tpl-d12-atr-levels',
      name: 'ATR 停損停利參考線',
      category: 'draw',
      pinned: false,
      body: '請讀取當前圖表 K 線並計算 ATR(14)（compute_levels），以目前現價為基準，使用 draw_batch 畫出上下 1x ATR、1.5x ATR 與 2x ATR 的水平參考線（附繁中價位標籤），並說明不同風控風格（短線／波段）建議採用的停損與停利距離。',
    },

    // ── C. 常用組合類（多步驟工作流）──────────────────────────
    {
      id: 'tpl-c1-full-plan',
      name: '完整盤面分析一鍵版',
      category: 'combo',
      pinned: true,
      clearAiBefore: true,
      body: '請執行完整盤面分析一條龍：1) 先呼叫 clear_ai_drawings 清除舊的 AI 繪圖（不動我原本的繪圖）；2) 讀取 K 線並計算支撐壓力與動能（compute_levels）；3) 使用 draw_batch 畫出最重要的支撐壓力區間與符合結構的多／空盈虧比倉位框；4) 條列給出趨勢方向、進場／停損／停利計畫，以及哪個價位跌破或突破會讓觀點失效。',
    },
    {
      id: 'tpl-c2-premarket-sop',
      name: '開盤前檢查 SOP',
      category: 'combo',
      pinned: false,
      clearAiBefore: true,
      body: '請執行開盤前檢查 SOP：1) 先呼叫 clear_ai_drawings 清除舊 AI 繪圖；2) 讀取目前 K 線與支撐壓力（compute_levels），標出前日／近期高低點與主要支撐壓力區；3) 用 draw_batch 畫出今日最關鍵的 3 個觀察價位與區間；4) 用條列整理今日開盤作戰地圖（偏多劇本、偏空劇本與觀望條件）。',
    },
    {
      id: 'tpl-c3-mtf-scan',
      name: '多時框共振掃描',
      category: 'combo',
      pinned: false,
      body: '請執行多時框共振掃描（注意切換限流）：1) 記住當前時框；2) 切換至大時框（例如日線 D）讀取主趨勢與關鍵結構位；3) 視需要切至中時框（如 1 小時 60）確認回踩區；4) 切回原本時框，用 draw_batch 畫出大小時框共振的關鍵支撐壓力位，並總結多時框是否共振與操作建議。',
    },
    {
      id: 'tpl-c4-fakeout',
      name: '假突破／破底翻捕捉',
      category: 'combo',
      pinned: false,
      body: '請檢查當前圖表近期是否出現假突破（上影線掃過前高後收回）或破底翻（下影線跌破前低後迅速收回）：讀取 K 線與關鍵結構（compute_levels、compute_smc），若有明確掃蕩反轉結構，用 draw_batch 標出被掃蕩的流動性區間並畫出反轉倉位框；若尚未出現明確訊號，則標出最可能發生假突破的上下關鍵價位與確認條件。',
    },
    {
      id: 'tpl-c5-pullback-plan',
      name: '順勢回踩掛單規劃',
      category: 'combo',
      pinned: false,
      body: '請幫我做順勢回踩掛單規劃：1) 讀取 K 線與均線／支撐壓力（compute_levels）確認主趨勢方向；2) 抓近期主波段拉出斐波那契回撤（draw_fib）；3) 找出與 EMA 或支撐壓力重合的高勝率回踩接單區，用 draw_batch 標出掛單區間與順勢盈虧比倉位框（≥ 1:2）；4) 列出分批掛單價位、停損與失效條件。',
    },
    {
      id: 'tpl-c6-pretrade-checklist',
      name: '進場前檢查表',
      category: 'combo',
      pinned: false,
      body: '請幫我執行下單前最後防線「進場前四關檢查表」：讀取當前圖表 K 線與技術數據（compute_levels、compute_smc），依序嚴格檢核 (1) 趨勢方向是否順勢、(2) 目前位置是否靠近支撐／壓力而非半山腰、(3) 潛在盈虧比是否達 1:2 以上、(4) 潛在風險與反向不利因素。每關標記「✅ 通過／⚠️ 留意／❌ 未過」，最後給出明確結論（「可規劃進場」或「建議觀望」）。只分析，不要畫圖。',
    },
  ],
  pine: [
    // ── 策略類（strategy）─────────────────────────────────────
    {
      id: 'tpl-pine-ema',
      name: '雙均線趨勢策略 (含 ATR 停損)',
      category: 'strategy',
      pinned: true,
      body: '請幫我用 Pine Script v6 寫一個雙 EMA（預設 9 與 21）交叉策略（strategy）：包含趨勢過濾（200 EMA）、基於 ATR 的動態停損與停利倍數輸入參數、只用已收盤 K 棒確認訊號不重繪，並在圖表上畫出進出場標記與均線，附帶 alertcondition 快訊。',
    },
    {
      id: 'tpl-pine-p1-supertrend',
      name: '超級趨勢＋EMA 趨勢過濾策略',
      category: 'strategy',
      pinned: true,
      body: '請用 Pine Script v6 撰寫「超級趨勢＋EMA 200 趨勢過濾」策略（strategy）：價格站上 EMA 200 且 SuperTrend 翻多時做多、跌破 EMA 200 且 SuperTrend 翻空時做空；支援自訂 ATR 週期／乘數、EMA 長度與 ATR 移動停損開關，只以收盤 K 棒確認訊號不重繪，在圖表繪製 SuperTrend 趨勢線、EMA 200 與進出場標記，並附 alertcondition。',
    },
    {
      id: 'tpl-pine-p2-donchian',
      name: '唐奇安海龜突破策略',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫經典「唐奇安通道海龜突破策略」（strategy）：突破過去 N 根（預設 20）最高價做多、跌破過去 M 根（預設 10）最低價平多（空方對稱），加入 ATR(14) 追蹤停損與單筆風險百分比倉位設定，嚴格收盤確認不重繪，在圖表畫出上下軌通道與進出場標記，並附 alertcondition。',
    },
    {
      id: 'tpl-pine-p3-squeeze',
      name: '布林擠壓動能突破策略 (TTM Squeeze)',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「布林擠壓動能突破（TTM Squeeze）」策略（strategy）：偵測布林通道（20, 2.0）縮進肯特納通道（20, 1.5）形成擠壓蓄能，待擠壓釋放（Squeeze Off）且線性回歸動能柱轉正做多、轉負做空；含 ATR 停損／固定盈虧比停利參數，收盤確認不重繪，並繪製擠壓狀態標記與進出場線。',
    },
    {
      id: 'tpl-pine-p4-smc-fvg',
      name: 'SMC 結構突破＋FVG 回踩策略',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「SMC BOS 結構突破＋未回補 FVG 回踩」策略（strategy）：先以 Swing 高低點確認多頭／空頭結構突破（BOS），自動以 box 標記有效三根 K 棒形成的公允價值缺口（FVG）；當價格回踩 FVG 區間並收盤確認時順勢進場，停損置於結構前低／前高、停利依自訂盈虧比（預設 1:2），嚴格不重繪並附 alertcondition。',
    },
    {
      id: 'tpl-pine-p6-vwap',
      name: 'VWAP 機構回踩策略 (含成交量過濾)',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「VWAP 機構回踩＋量能過濾」日內策略（strategy）：以當日 VWAP 區分多空，價格位於 VWAP 上方回踩觸及 VWAP 附近且收出反轉陽線、同時成交量大於均量（預設 1.2 倍）時做多（空方對稱）；含 ATR 停損、盈虧比停利與可選收盤前平倉時段，收盤確認不重繪並畫出 VWAP 與訊號標記。',
    },
    {
      id: 'tpl-pine-p7-macd',
      name: 'MACD 零軸上金叉＋量能確認策略',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「MACD 零軸上金叉＋量能確認」波段策略（strategy）：僅在 MACD 快慢線位於零軸上方發生金叉、且當根成交量高於 N 日均量時進場做多（零軸下死叉做空可開關）；支援兩段分批停利（先平一半、剩餘改移動停損）與 ATR 保護停損，收盤確認不重繪並附 alertcondition。',
    },
    {
      id: 'tpl-pine-p8-rsi-div',
      name: 'RSI 頂底背離反轉策略',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「RSI 頂底背離反轉」策略（strategy）：使用 ta.pivotlow / ta.pivothigh 自動偵測價格創新低但 RSI(14) 未創新低（底背離）做多、價格創新高但 RSI 未創新高（頂背離）做空；加入背離確認延遲避免重繪、前低／前高結構停損與固定盈虧比停利，並在圖表畫出背離標記與進出點。',
    },
    {
      id: 'tpl-pine-p10-mtf',
      name: '多時框趨勢共振策略 (MTF EMA + RSI)',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「多時框趨勢共振」策略（strategy）：使用無重繪寫法 request.security(..., [1], lookahead=barmerge.lookahead_off) 讀取自訂大時框（預設 4H 或 D）EMA 50/200 決定大方向，僅在順大勢時於當前時框 RSI 回檔超賣轉強（多方）或超買轉弱（空方）進場；含 ATR 停損停利參數、狀態資訊表格與 alertcondition。',
    },
    {
      id: 'tpl-pine-p12-grid-dca',
      name: 'ATR 分批金字塔加碼策略 (DCA Grid)',
      category: 'strategy',
      pinned: false,
      body: '請用 Pine Script v6 撰寫「順勢 ATR 分批加碼（Pyramiding / DCA）」策略（strategy，pyramiding=3）：在價格站上 EMA 200 的多頭格局下首次進場，若逆向回檔每達 1x ATR 自動加碼一次（最多 3 層，可自訂層數與間距），統一以持倉平均成本價計算整體停損與目標止盈（或追蹤止損），不重繪並在圖表繪製均價線與止盈止損線。',
    },

    // ── 指標類（indicator）────────────────────────────────────
    {
      id: 'tpl-pine-bb-rsi',
      name: '布林通道 + RSI 均值回歸指標',
      category: 'indicator',
      pinned: false,
      body: '請用 Pine Script v6 撰寫一個結合布林通道與 RSI 超買超賣的均值回歸指標（indicator），當價格觸及下軌且 RSI < 30 標示做多訊號、觸及上軌且 RSI > 70 標示做空訊號，並附帶 alertcondition 快訊條件。',
    },

    // ── 除錯類（debug）────────────────────────────────────────
    {
      id: 'tpl-pine-audit',
      name: '檢查目前腳本是否重繪 (Repaint)',
      category: 'debug',
      pinned: false,
      body: '請讀取我目前在 Pine 編輯器打開的腳本，幫我做完整程式碼健檢：檢查是否有未來函數、request.security 重繪風險或邏輯漏洞，指出具體行號與改進建議（先不要直接覆寫）。',
    },
    {
      id: 'tpl-pine-fix',
      name: '修復編輯器內的編譯錯誤',
      category: 'debug',
      pinned: true,
      body: '請讀取我目前 Pine 編輯器裡的腳本與所有編譯錯誤標記，幫我修復所有紅字錯誤，保持原本的交易邏輯不變，並確認通過編譯檢查。',
    },
  ],
};

export const REASONING_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function normalizeEffort(v) {
  return REASONING_EFFORT_LEVELS.includes(v) ? v : 'high';
}

function createDefaultApiConfig() {
  const profiles = {};
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    profiles[id] = {
      protocol: preset.protocol,
      baseUrl: preset.defaultBaseUrl,
      apiKey: '',
      model: preset.defaultModel,
    };
    if (id === 'cli') profiles[id] = normalizeCliProfile({ ...profiles[id], cliVendor: 'claude' }, 'high');
  }
  return {
    activeProvider: 'custom',
    temperature: 0.2,
    reasoningEffort: 'high',
    profiles,
  };
}

export async function getApiConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.API_CONFIG);
  const def = createDefaultApiConfig();
  const saved = data?.[STORAGE_KEYS.API_CONFIG];
  if (!saved || typeof saved !== 'object') return def;

  const mergedProfiles = { ...def.profiles };
  if (saved.profiles && typeof saved.profiles === 'object') {
    for (const [id, prof] of Object.entries(saved.profiles)) {
      if (id === 'cli' && mergedProfiles.cli) {
        // 不繼承預設的 models/efforts/model，才能把舊格式（單一 model、全域強度）正確遷移
        const { models: _m, efforts: _e, model: _d, ...base } = mergedProfiles.cli;
        mergedProfiles.cli = { ...base, ...prof };
      } else if (mergedProfiles[id]) {
        mergedProfiles[id] = { ...mergedProfiles[id], ...prof };
      } else {
        mergedProfiles[id] = prof;
      }
    }
  }

  const activeProvider = PROVIDER_PRESETS[saved.activeProvider] ? saved.activeProvider : 'custom';
  const reasoningEffort = normalizeEffort(saved.reasoningEffort);
  // 訂閱制 profile：補齊 models{} / efforts{}（舊格式的單一 model / 全域強度在此遷移）
  mergedProfiles.cli = normalizeCliProfile(mergedProfiles.cli, reasoningEffort);
  return {
    activeProvider,
    temperature: typeof saved.temperature === 'number' ? saved.temperature : 0.2,
    reasoningEffort,
    profiles: mergedProfiles,
  };
}

export async function saveApiConfig(config) {
  await chrome.storage.local.set({ [STORAGE_KEYS.API_CONFIG]: config });
}

export function getActiveEndpoint(apiConfig) {
  const providerId = apiConfig?.activeProvider || 'custom';
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.custom;
  const profile = apiConfig?.profiles?.[providerId] || {
    protocol: preset.protocol,
    baseUrl: preset.defaultBaseUrl,
    apiKey: '',
    model: preset.defaultModel,
  };
  const endpoint = {
    providerId,
    providerName: preset.name,
    protocol: profile.protocol || preset.protocol,
    baseUrl: (profile.baseUrl || preset.defaultBaseUrl || '').trim(),
    apiKey: (profile.apiKey || '').trim(),
    model: (profile.model || preset.defaultModel || '').trim(),
    temperature: typeof apiConfig?.temperature === 'number' ? apiConfig.temperature : 0.2,
    reasoningEffort: normalizeEffort(apiConfig?.reasoningEffort),
    keyOptional: !!preset.keyOptional,
  };
  if (providerId === 'cli') {
    endpoint.protocol = 'cli';
    endpoint.cliVendor = resolveCliVendorId(profile.cliVendor);
    endpoint.model = cliModelOf(profile, endpoint.cliVendor);
    endpoint.reasoningEffort = cliEffortOf(profile, endpoint.cliVendor, apiConfig?.reasoningEffort);
    endpoint.bypassLocalProxy = profile.bypassLocalProxy !== false;
  }
  return endpoint;
}

export function isEndpointConfigured(endpoint) {
  if (endpoint.protocol === 'cli') return !!CLI_VENDORS[endpoint.cliVendor];
  if (!endpoint.baseUrl || !endpoint.model) return false;
  if (!endpoint.apiKey) {
    // 本地端點（如 Ollama / LM Studio）允許免填 API Key
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(endpoint.baseUrl);
    return isLocal;
  }
  return true;
}

export async function getTheme() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.THEME);
  return data?.[STORAGE_KEYS.THEME] === 'dark' ? 'dark' : 'light';
}

export async function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  await chrome.storage.local.set({ [STORAGE_KEYS.THEME]: next });
  return next;
}

const DEFAULT_AVATAR_COLOR = '#2962ff';

function sanitizeAvatar(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const color = /^#[0-9a-f]{6}$/i.test(String(obj.color || '')) ? obj.color : DEFAULT_AVATAR_COLOR;
  if (obj.type === 'image' && typeof obj.value === 'string' && (obj.value.startsWith('data:image/') || obj.value.startsWith('icons/'))) {
    return { type: 'image', value: obj.value, color };
  }
  if (obj.type === 'emoji' && typeof obj.value === 'string' && obj.value.trim()) {
    return { type: 'emoji', value: obj.value.trim().slice(0, 8), color };
  }
  return { type: 'initial', value: '', color };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function sanitizeHexColor(raw, fallback = DEFAULT_AVATAR_COLOR) {
  return /^#[0-9a-f]{6}$/i.test(String(raw || '').trim()) ? String(raw).trim().toLowerCase() : fallback;
}

export async function getPreferences() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.PREFS);
  const saved = data?.[STORAGE_KEYS.PREFS] || {};
  const chatFontSize = clampInt(saved.chatFontSize ?? saved.fontSize, 11, 22, 13);
  const uiFontSize = clampInt(saved.uiFontSize, 10, 18, 12);
  const userName = typeof saved.userName === 'string' ? saved.userName.trim().slice(0, 30) : '';
  return {
    confirmDestructive: saved.confirmDestructive !== false,
    autoVerifyPine: saved.autoVerifyPine !== false,
    pineLoopBack: saved.pineLoopBack !== false,
    pineAutoSave: saved.pineAutoSave === true, // 預設關閉：頁面上無法可靠分辨編輯器裡是哪支腳本，可能蓋掉別支
    defaultMode: saved.defaultMode === 'pine' ? 'pine' : 'copilot',
    chatFontSize,
    uiFontSize,
    accentColor: sanitizeHexColor(saved.accentColor, DEFAULT_AVATAR_COLOR),
    onboardingDone: saved.onboardingDone === true,
    minimalMode: saved.minimalMode === true,
    userName,
    userAvatar: sanitizeAvatar(saved.userAvatar),
  };
}

export async function savePreferences(patch) {
  const cur = await getPreferences();
  const merged = { ...cur, ...patch };
  const next = {
    confirmDestructive: merged.confirmDestructive !== false,
    autoVerifyPine: merged.autoVerifyPine !== false,
    pineLoopBack: merged.pineLoopBack !== false,
    pineAutoSave: merged.pineAutoSave === true,
    defaultMode: merged.defaultMode === 'pine' ? 'pine' : 'copilot',
    chatFontSize: clampInt(merged.chatFontSize, 11, 22, 13),
    uiFontSize: clampInt(merged.uiFontSize, 10, 18, 12),
    accentColor: sanitizeHexColor(merged.accentColor, DEFAULT_AVATAR_COLOR),
    onboardingDone: merged.onboardingDone === true,
    minimalMode: merged.minimalMode === true,
    userName: typeof merged.userName === 'string' ? merged.userName.trim().slice(0, 30) : '',
    userAvatar: sanitizeAvatar(merged.userAvatar),
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.PREFS]: next });
  return next;
}

function normalizeTemplate(tpl, mode) {
  const catMap = mode === 'pine' ? PINE_TEMPLATE_CATEGORIES : TEMPLATE_CATEGORIES;
  const validCat = catMap[tpl?.category] ? tpl.category : 'custom';
  return {
    id: String(tpl?.id || ''),
    name: String(tpl?.name || '未命名範本'),
    body: String(tpl?.body || ''),
    category: validCat,
    pinned: Boolean(tpl?.pinned),
    ...(tpl?.autoCapture ? { autoCapture: true } : {}),
    ...(tpl?.clearAiBefore ? { clearAiBefore: true } : {}),
    ...(tpl?.autoSaveLocal ? { autoSaveLocal: true } : {}),
  };
}

export async function getTemplates(mode) {
  const isPine = mode === 'pine';
  const targetMode = isPine ? 'pine' : 'copilot';
  const key = isPine ? STORAGE_KEYS.TEMPLATES_PINE : STORAGE_KEYS.TEMPLATES_COPILOT;
  const verKey = isPine ? STORAGE_KEYS.TEMPLATES_PINE_VER : STORAGE_KEYS.TEMPLATES_COPILOT_VER;
  const targetVer = isPine ? CURRENT_PINE_TEMPLATES_VER : CURRENT_COPILOT_TEMPLATES_VER;
  const data = await chrome.storage.local.get([key, verKey]);
  const rawList = data?.[key];
  const savedVer = Number(data?.[verKey] || 0);
  const defaults = DEFAULT_TEMPLATES[targetMode].map((t) => normalizeTemplate(t, targetMode));

  if (!Array.isArray(rawList) || rawList.length === 0) {
    if (savedVer < targetVer) {
      await chrome.storage.local.set({ [verKey]: targetVer });
    }
    return defaults;
  }

  // 舊版升級一次性遷移：保留使用者自訂範本並補齊新版內建範本與分類
  if (savedVer < targetVer) {
    if (isPine) {
      const defaultById = new Map(defaults.map((t) => [t.id, t]));
      const upgradedExisting = rawList
        .filter((t) => t)
        .map((t) => {
          const def = defaultById.get(t.id);
          return normalizeTemplate(def ? { ...t, category: t.category || def.category } : t, 'pine');
        });
      const existingIds = new Set(upgradedExisting.map((t) => t.id));
      const merged = [
        ...upgradedExisting,
        ...defaults.filter((t) => !existingIds.has(t.id)),
      ].slice(0, 60);
      await chrome.storage.local.set({ [key]: merged, [verKey]: targetVer });
      return merged;
    }

    const customExisting = rawList
      .filter((t) => t && !LEGACY_COPILOT_TEMPLATE_IDS.has(t.id))
      .map((t) => normalizeTemplate(t, 'copilot'));
    const existingIds = new Set(customExisting.map((t) => t.id));
    const merged = [
      ...customExisting,
      ...defaults.filter((t) => !existingIds.has(t.id)),
    ].slice(0, 60);
    await chrome.storage.local.set({ [key]: merged, [verKey]: targetVer });
    return merged;
  }

  return rawList.map((t) => normalizeTemplate(t, targetMode));
}

export async function saveTemplates(mode, list) {
  const isPine = mode === 'pine';
  const targetMode = isPine ? 'pine' : 'copilot';
  const key = isPine ? STORAGE_KEYS.TEMPLATES_PINE : STORAGE_KEYS.TEMPLATES_COPILOT;
  const verKey = isPine ? STORAGE_KEYS.TEMPLATES_PINE_VER : STORAGE_KEYS.TEMPLATES_COPILOT_VER;
  const targetVer = isPine ? CURRENT_PINE_TEMPLATES_VER : CURRENT_COPILOT_TEMPLATES_VER;
  const normalized = list.slice(0, 60).map((t) => normalizeTemplate(t, targetMode));
  await chrome.storage.local.set({
    [key]: normalized,
    [verKey]: targetVer,
  });
}

export async function restoreDefaultTemplates(mode) {
  const isPine = mode === 'pine';
  const targetMode = isPine ? 'pine' : 'copilot';
  const current = await getTemplates(targetMode);
  const defaults = DEFAULT_TEMPLATES[targetMode].map((t) => normalizeTemplate(t, targetMode));
  const defaultIds = new Set(defaults.map((t) => t.id));
  const customOnly = current.filter((t) => !defaultIds.has(t.id));
  const restored = [...customOnly, ...defaults].slice(0, 60);
  await saveTemplates(targetMode, restored);
  return restored;
}

export async function getSessions() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.SESSIONS);
  return Array.isArray(data?.[STORAGE_KEYS.SESSIONS]) ? data[STORAGE_KEYS.SESSIONS] : [];
}

export async function upsertSession(session) {
  const list = await getSessions();
  const idx = list.findIndex((s) => s.id === session.id);
  if (idx >= 0) {
    list[idx] = session;
  } else {
    list.unshift(session);
  }
  // 最多保留最近 40 筆對話紀錄，避免撐爆 storage
  const trimmed = list
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 40);
  await chrome.storage.local.set({ [STORAGE_KEYS.SESSIONS]: trimmed });
}

export async function deleteSession(sessionId) {
  const list = await getSessions();
  const next = list.filter((s) => s.id !== sessionId);
  await chrome.storage.local.set({ [STORAGE_KEYS.SESSIONS]: next });
}

export async function clearAllSessions() {
  await chrome.storage.local.remove([STORAGE_KEYS.SESSIONS, STORAGE_KEYS.ACTIVE_SESSION]);
}

function normalizeSymbolKey(symbol) {
  return String(symbol || '').trim().toUpperCase();
}

export async function getLocalDrawingsMap() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.LOCAL_DRAWINGS);
  const map = data?.[STORAGE_KEYS.LOCAL_DRAWINGS];
  return map && typeof map === 'object' ? map : {};
}

export async function getLocalDrawingsForSymbol(symbol) {
  const key = normalizeSymbolKey(symbol);
  if (!key) return null;
  const map = await getLocalDrawingsMap();
  if (map[key]) return map[key];
  // 容錯：若交易所前綴略有不同（如延遲報價前綴），嘗試比對 Ticker
  const ticker = key.includes(':') ? key.split(':').pop() : key;
  for (const [k, v] of Object.entries(map)) {
    const kt = k.includes(':') ? k.split(':').pop() : k;
    if (kt === ticker && Array.isArray(v?.specs) && v.specs.length > 0) {
      return v;
    }
  }
  return null;
}

export async function saveLocalDrawingsForSymbol(symbol, specs) {
  const key = normalizeSymbolKey(symbol);
  if (!key) throw new Error('無法取得當前商品代號。');
  const map = await getLocalDrawingsMap();
  map[key] = {
    symbol: key,
    updatedAt: Date.now(),
    specs: Array.isArray(specs) ? specs : [],
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.LOCAL_DRAWINGS]: map });
  return map[key];
}

export async function deleteLocalDrawingsForSymbol(symbol) {
  const key = normalizeSymbolKey(symbol);
  if (!key) return;
  const map = await getLocalDrawingsMap();
  delete map[key];
  await chrome.storage.local.set({ [STORAGE_KEYS.LOCAL_DRAWINGS]: map });
}

// ── Pine loop back：本機版本紀錄（cp_pine_versions，最多 50 筆，最舊的先丟；版本紀錄只存在本機）──

export async function getPineVersions() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.PINE_VERSIONS);
  const list = data?.[STORAGE_KEYS.PINE_VERSIONS];
  return Array.isArray(list) ? list.filter((v) => v && typeof v === 'object') : [];
}

export async function addPineVersion(entry) {
  const next = addVersion(await getPineVersions(), entry, PINE_VERSIONS_CAP);
  await chrome.storage.local.set({ [STORAGE_KEYS.PINE_VERSIONS]: next });
  return next;
}

/** 迴圈結束時的最終版本（見 pine-loop.js finalizeVersions） */
export async function finalizePineLoopVersions(opts) {
  const next = finalizeVersions(await getPineVersions(), { ...opts, cap: PINE_VERSIONS_CAP });
  await chrome.storage.local.set({ [STORAGE_KEYS.PINE_VERSIONS]: next });
  return next;
}
