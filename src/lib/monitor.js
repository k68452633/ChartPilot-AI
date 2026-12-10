/**
 * 市場監控（Market monitor）：定時對目前 TradingView 圖表重新分析。
 *
 * - 純邏輯模組：時鐘、計時器、儲存、LLM 代理人迴圈、圖表指令全部由 createMonitor(deps) 注入，
 *   方便用假時鐘測試；不 import 任何 chrome API，也不 import storage.js。
 * - 預設關閉（cp_monitor.enabled = false）。關閉時沒有任何計時器、也不會發任何請求。
 * - 計時器：側邊欄頁面內 1 秒心跳，Date.now() >= nextRunAt 才觸發；不用長 setTimeout（沒有間隔上限）。
 * - 固定延遲：nextRunAt = 本次結束時間 + 間隔，因此永不重疊、也不會補跑。
 */

export const MONITOR_CONFIG_KEY = 'cp_monitor';
export const MONITOR_STATE_KEY = 'cp_monitor_state';
export const MONITOR_SESSION_ID = 'cp_monitor';

export const HEARTBEAT_MS = 1000;
export const RETRY_MS = 5000; // 忙碌／未連線時的重試間隔
export const SYNC_MS = 5000; // 租約續約與跨視窗設定同步
export const LEASE_MS = 15000; // 外來租約心跳在此毫秒內視為仍有效
export const MIN_INTERVAL_MS = 1000;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const MAX_SESSION_MSGS = 20;
export const MAX_CONCLUSION_CHARS = 800;

export const UNIT_MS = { sec: 1000, min: 60 * 1000, hr: 3600 * 1000, day: 86400 * 1000 };
export const UNIT_LABEL_ZH = { sec: '秒', min: '分', hr: '時', day: '日' };
export const GATES = ['always', 'newBar', 'move'];

/** 這些錯誤碼代表重試也沒用：自動關閉監控 */
const FATAL_CODES = new Set([
  'QUOTA',
  'NOT_SIGNED_IN',
  'MODEL_UNAVAILABLE',
  'CLI_MISSING',
  'EXT_RELOAD_NEEDED',
]);

/** 自動監控期間禁止 AI 切換商品／時框（避免使用者眼前的圖表一直跳） */
const BLOCKED_TOOLS = new Set(['change_symbol', 'set_resolution']);

export const DEFAULT_PROMPT =
  '請對目前圖表做一次精簡的盤面更新：先用本地工具讀取最新 K 線與關鍵支撐壓力，說明目前趨勢、關鍵價位與主要風險，並在圖上畫出最重要的支撐／壓力區間。';

// ── 純函式 ───────────────────────────────────────────────────

/** 數字 + 單位 → 毫秒。必須是有限數字、> 0，且至少 1 秒；沒有上限。 */
export function parseInterval(value, unit) {
  const mult = UNIT_MS[unit];
  if (!mult) return { ok: false, error: '請選擇單位（秒／分／時／日）。' };
  if (typeof value === 'string' && value.trim() === '') {
    return { ok: false, error: '請輸入間隔數字。' };
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    return { ok: false, error: '請輸入間隔數字。' };
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, error: '間隔必須是大於 0 的數字。' };
  const ms = n * mult;
  if (!Number.isFinite(ms)) return { ok: false, error: '間隔數字過大。' };
  if (ms < MIN_INTERVAL_MS) return { ok: false, error: '間隔至少 1 秒。' };
  return { ok: true, ms };
}

/** 成本提醒：< 60 秒每次都是一次 LLM 呼叫；< 30 秒一次分析通常跑數十秒，實際週期會被拉長。 */
export function intervalWarnings(ms) {
  const out = [];
  if (!(ms >= 60 * 1000)) {
    out.push('間隔低於 60 秒：每次更新都會呼叫一次 AI 模型，請留意 API 費用或訂閱額度。');
  }
  if (!(ms >= 30 * 1000)) {
    out.push('一次分析通常要數十秒；更新不會重疊，實際週期 = 分析時間 + 間隔。');
  }
  return out;
}

export function defaultConfig() {
  return {
    enabled: false,
    value: 15,
    unit: 'min',
    source: 'template',
    templateId: '',
    text: '',
    gate: 'always',
    movePct: 0.5,
    mode: 'replace',
  };
}

/** 任何來源（storage、補丁）→ 完整且合法的設定。無效欄位退回預設。 */
export function normalizeConfig(raw) {
  const d = defaultConfig();
  const r = raw && typeof raw === 'object' ? raw : {};
  const unit = UNIT_MS[r.unit] ? r.unit : d.unit;
  const iv = parseInterval(r.value, unit);
  const movePct = Number(r.movePct);
  return {
    enabled: r.enabled === true,
    value: iv.ok ? Number(r.value) : d.value,
    unit: iv.ok ? unit : d.unit,
    source: r.source === 'custom' ? 'custom' : 'template',
    templateId: typeof r.templateId === 'string' ? r.templateId : '',
    text: typeof r.text === 'string' ? r.text.slice(0, 4000) : '',
    gate: GATES.includes(r.gate) ? r.gate : d.gate,
    movePct: Number.isFinite(movePct) && movePct > 0 ? movePct : d.movePct,
    mode: r.mode === 'add' ? 'add' : 'replace',
  };
}

export function freshState() {
  return {
    nextRunAt: null,
    lastRunAt: null,
    runCount: 0,
    lastError: null,
    lastBarTime: null,
    lastClose: null,
    lastConclusion: '',
    lease: null,
  };
}

function normalizeState(raw) {
  const d = freshState();
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  return {
    nextRunAt: null,
    lastRunAt: num(r.lastRunAt),
    runCount: Math.max(0, Math.floor(Number(r.runCount) || 0)),
    lastError: r.lastError && typeof r.lastError === 'object' ? r.lastError : d.lastError,
    lastBarTime: num(r.lastBarTime),
    lastClose: num(r.lastClose),
    lastConclusion: typeof r.lastConclusion === 'string' ? r.lastConclusion.slice(0, MAX_CONCLUSION_CHARS) : '',
    lease:
      r.lease && typeof r.lease === 'object' && typeof r.lease.owner === 'string'
        ? { owner: r.lease.owner, beat: Number(r.lease.beat) || 0 }
        : null,
  };
}

/** 'abort'（主動中止，不算錯誤）| 'fatal'（自動關閉）| 'transient'（連續 3 次才關閉） */
export function classifyError(err) {
  if (err?.name === 'AbortError') return 'abort';
  const code = String(err?.code || '');
  if (FATAL_CODES.has(code) || code.startsWith('HELPER_')) return 'fatal';
  if (/HTTP (401|402|403|429)\b/.test(String(err?.message || ''))) return 'fatal';
  return 'transient';
}

/**
 * 觸發條件（gate）。bar = {time, close}（最新一根 K 線）。
 * always：永遠執行；newBar：K 線時間與上次執行時不同；move：收盤價相對上次執行時變動 >= movePct %。
 */
export function evaluateGate(cfg, bar, state) {
  if (cfg.gate === 'newBar') {
    if (state.lastBarTime == null || bar.time !== state.lastBarTime) return { run: true };
    return { run: false, reason: '尚無新 K 線' };
  }
  if (cfg.gate === 'move') {
    if (state.lastClose == null || !(Math.abs(state.lastClose) > 0)) return { run: true };
    const pct = (Math.abs(bar.close - state.lastClose) / Math.abs(state.lastClose)) * 100;
    if (pct >= cfg.movePct) return { run: true };
    return { run: false, reason: `價格變動 ${pct.toFixed(2)}% < ${cfg.movePct}%` };
  }
  return { run: true };
}

/** 組出一次監控更新要送給模型的單一 user 訊息 */
export function buildTickPrompt({ basePrompt, mode, symbol, interval, n, lastConclusion }) {
  const rules = [
    `這是排程自動更新（第 ${n} 次），沒有人在即時對話。只分析目前圖表${symbol ? `（${symbol}${interval ? ` ${interval}` : ''}）` : ''}，` +
      '絕對不要呼叫 change_symbol 或 set_resolution 切換商品或時框。',
    mode === 'add'
      ? '保留圖上既有的 AI 繪圖，只補畫新的內容，不要呼叫任何清除工具。'
      : '先呼叫 clear_ai_drawings 清除舊的 AI 繪圖，再依最新資料重新繪製。不要呼叫 remove_all_drawings、remove_all_studies、clear_chart。',
    '回覆請精簡（300 字內），先講與上一次相比的變化。',
  ];
  let text = `${String(basePrompt || '').trim() || DEFAULT_PROMPT}\n\n【自動監控規則】\n${rules.map((r) => `- ${r}`).join('\n')}`;
  const last = String(lastConclusion || '').trim();
  if (last) text += `\n\n【上一次的結論（供比較，不必重複）】\n${last.slice(0, MAX_CONCLUSION_CHARS)}`;
  return text;
}

/** 倒數顯示：mm:ss、hh:mm:ss，或 N天 hh:mm:ss */
export function formatCountdown(ms) {
  if (!Number.isFinite(ms)) return '--:--';
  const total = Math.max(0, Math.ceil(ms / 1000));
  const pad = (x) => String(x).padStart(2, '0');
  const days = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (days > 0) return `${days.toLocaleString('en-US')}天 ${pad(h)}:${pad(m)}:${pad(s)}`;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

// ── 每次監控更新完成後的掛鉤（學習模組等用）────────────────────────
const tickListeners = new Set();

/**
 * 註冊「一次監控更新成功完成後」的回呼：fn({ symbol, resolution, signal })。
 * 回傳取消註冊函式。回呼丟出的錯誤會被吞掉，不影響監控；回呼被等待完才排下一次（避免重疊）。
 * 略過（忙碌／未連線／無新 K 線）與失敗的更新不會觸發。
 */
export function onMonitorTick(fn) {
  if (typeof fn !== 'function') return () => {};
  tickListeners.add(fn);
  return () => tickListeners.delete(fn);
}

async function emitMonitorTick(info) {
  for (const fn of [...tickListeners]) {
    try {
      await fn(info);
    } catch (_) {
      /* 回呼的錯誤不影響監控 */
    }
  }
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

// ── 監控器 ───────────────────────────────────────────────────

/**
 * deps（全部可注入，預設值僅供非測試使用）：
 *  now, setInterval, clearInterval, storage{get,set}, owner,
 *  getEndpoint(), isEndpointConfigured(ep), isUserBusy(), getChart() → {connected,symbol,interval},
 *  execOnChart(tool,params), runAgentTurn(opts), getSessions(), upsertSession(s),
 *  resolvePrompt(config) → string, errorText(err, endpoint) → string, createId()
 */
export function createMonitor(deps = {}) {
  const now = deps.now || (() => Date.now());
  const setIv = deps.setInterval || ((f, ms) => globalThis.setInterval(f, ms));
  const clearIv = deps.clearInterval || ((h) => globalThis.clearInterval(h));
  const owner = deps.owner || `m${Math.random().toString(36).slice(2, 10)}`;
  const storage = deps.storage;
  const makeId = deps.createId || (() => Date.now().toString(36) + Math.random().toString(36).slice(2, 8));

  let config = defaultConfig();
  let state = freshState();
  let active = false; // 本頁心跳是否在跑
  let timer = null;
  let inFlight = false;
  let flightPromise = null;
  let abortCtl = null;
  let blocked = false; // 另一個視窗持有有效租約
  let resumed = false;
  let lastSync = -Infinity;
  let hbBusy = false;
  let consecutiveErrors = 0;
  let skipReason = '';
  let phase = '';
  let disposed = false;
  const listeners = new Set();

  const intervalMs = () => {
    const p = parseInterval(config.value, config.unit);
    return p.ok ? p.ms : 15 * 60 * 1000;
  };

  function snapshot() {
    return {
      enabled: config.enabled,
      active,
      blocked,
      resumed,
      inFlight,
      phase,
      skipReason,
      nextRunAt: state.nextRunAt,
      lastRunAt: state.lastRunAt,
      runCount: state.runCount,
      lastError: state.lastError,
      intervalMs: intervalMs(),
      config: { ...config },
    };
  }

  function emit() {
    const s = snapshot();
    for (const fn of [...listeners]) {
      try {
        fn(s);
      } catch (_) {
        /* UI 錯誤不影響監控 */
      }
    }
  }

  async function saveConfig() {
    try {
      await storage?.set({ [MONITOR_CONFIG_KEY]: config });
    } catch (_) {}
  }

  async function saveState() {
    try {
      await storage?.set({ [MONITOR_STATE_KEY]: state });
    } catch (_) {}
  }

  function stopTimer() {
    if (timer !== null) {
      clearIv(timer);
      timer = null;
    }
  }

  /** 停止本頁心跳並中止進行中的更新；不改 config.enabled */
  function stopLocal() {
    active = false;
    stopTimer();
    if (abortCtl) abortCtl.abort();
    skipReason = '';
    phase = '';
    blocked = false;
    state.nextRunAt = null;
    emit();
  }

  async function startLocal(isResume) {
    const p = parseInterval(config.value, config.unit);
    if (!p.ok) {
      config.enabled = false;
      await saveConfig();
      emit();
      return;
    }
    stopTimer();
    active = true;
    blocked = false;
    resumed = !!isResume;
    consecutiveErrors = 0;
    skipReason = '';
    state.nextRunAt = now() + p.ms;
    lastSync = -Infinity;
    timer = setIv(() => {
      void heartbeat();
    }, HEARTBEAT_MS);
    await saveState();
    emit();
  }

  function adoptStored(st) {
    if (!st) return;
    const s = normalizeState(st);
    state.runCount = Math.max(state.runCount, s.runCount);
    if (s.lastRunAt != null) state.lastRunAt = Math.max(state.lastRunAt ?? 0, s.lastRunAt);
    state.lastBarTime = s.lastBarTime ?? state.lastBarTime;
    state.lastClose = s.lastClose ?? state.lastClose;
    if (s.lastConclusion) state.lastConclusion = s.lastConclusion;
  }

  /** 讀 storage：他處關閉就跟著停、採用他處改的設定、檢查／續約租約 */
  async function sync() {
    lastSync = now();
    let data;
    try {
      data = await storage.get([MONITOR_CONFIG_KEY, MONITOR_STATE_KEY]);
    } catch (_) {
      return;
    }
    if (!active) return;
    const rawCfg = data?.[MONITOR_CONFIG_KEY];
    if (rawCfg && typeof rawCfg === 'object') {
      const stored = normalizeConfig(rawCfg);
      if (!stored.enabled) {
        config = stored;
        stopLocal();
        return;
      }
      const changed = stored.value !== config.value || stored.unit !== config.unit;
      config = stored;
      if (changed && !inFlight) state.nextRunAt = now() + intervalMs();
    }
    const st = data?.[MONITOR_STATE_KEY];
    const lease = st && typeof st === 'object' ? st.lease : null;
    const t = now();
    if (lease && lease.owner !== owner && t - (Number(lease.beat) || 0) < LEASE_MS) {
      blocked = true;
      return;
    }
    const acquiring = !lease || lease.owner !== owner;
    if (blocked || (lease && lease.owner !== owner)) adoptStored(st);
    blocked = false;
    state.lease = { owner, beat: t };
    await saveState();
    if (acquiring) {
      // 兩個面板同一瞬間搶租約：寫入後再讀一次，最後寫入者勝出，另一個退讓
      try {
        const again = await storage.get([MONITOR_STATE_KEY]);
        const l2 = again?.[MONITOR_STATE_KEY]?.lease;
        if (l2 && l2.owner !== owner) blocked = true;
      } catch (_) {}
    }
  }

  async function heartbeat() {
    if (!active || hbBusy || disposed) return;
    hbBusy = true;
    try {
      const t = now();
      const due = !inFlight && state.nextRunAt != null && t >= state.nextRunAt;
      if (t - lastSync >= SYNC_MS || due) await sync();
      if (!active) return;
      if (!blocked && !inFlight && state.nextRunAt != null && now() >= state.nextRunAt) {
        flightPromise = runTick().finally(() => {
          flightPromise = null;
        });
      }
      emit();
    } finally {
      hbBusy = false;
    }
  }

  function skip(reason, delayMs) {
    skipReason = reason;
    if (active) state.nextRunAt = now() + delayMs;
  }

  async function saveTickSession({ n, text, symbol, resolution, elapsedMs, endAt }) {
    if (!deps.upsertSession) return;
    let prev = null;
    try {
      const list = (await deps.getSessions?.()) || [];
      prev = list.find((s) => s && s.id === MONITOR_SESSION_ID) || null;
    } catch (_) {}
    const stamp = new Date(endAt);
    const hhmm = `${String(stamp.getHours()).padStart(2, '0')}:${String(stamp.getMinutes()).padStart(2, '0')}`;
    const msg = {
      id: makeId(),
      role: 'ai',
      text: `**監控更新 #${n} · ${hhmm}**（${symbol || '—'}${resolution ? ` ${resolution}` : ''}）\n\n${text}`,
      streaming: false,
      tools: [],
      showDetails: false,
      elapsedMs,
    };
    const prevMsgs = Array.isArray(prev?.uiMessages) ? prev.uiMessages : [];
    const uiMessages = [...prevMsgs, msg].slice(-MAX_SESSION_MSGS);
    try {
      await deps.upsertSession({
        id: MONITOR_SESSION_ID,
        title: '市場監控紀錄',
        mode: 'copilot',
        lastSymbol: symbol || '',
        updatedAt: endAt,
        uiMessages,
        llmHistory: [],
      });
    } catch (_) {}
  }

  async function autoOff(text) {
    config.enabled = false;
    stopLocal();
    if (state.lease?.owner === owner) state.lease = null;
    await saveConfig();
    await saveState();
    emit();
  }

  async function handleError(err, endpoint) {
    const kind = classifyError(err);
    if (kind === 'abort') {
      if (active) state.nextRunAt = now() + intervalMs();
      return;
    }
    let text;
    try {
      text = deps.errorText ? deps.errorText(err, endpoint) : err?.message || String(err);
    } catch (_) {
      text = err?.message || String(err);
    }
    state.lastError = { text: String(text || '未知錯誤'), at: now(), code: String(err?.code || '') };
    if (kind === 'fatal') {
      await autoOff(text);
      return;
    }
    consecutiveErrors += 1;
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      state.lastError = { ...state.lastError, text: `連續 ${MAX_CONSECUTIVE_ERRORS} 次更新失敗，已自動關閉監控：${state.lastError.text}` };
      await autoOff(text);
      return;
    }
    if (active) state.nextRunAt = now() + intervalMs();
    await saveState();
  }

  async function tickBody(ctl) {
    const ivMs = intervalMs();
    const retry = Math.min(RETRY_MS, ivMs);
    skipReason = '';
    const endpoint = deps.getEndpoint?.();

    if (deps.isUserBusy?.()) return skip('你正在對話中', retry);
    if (!endpoint || (deps.isEndpointConfigured && !deps.isEndpointConfigured(endpoint))) {
      return skip('未設定 API', retry);
    }
    const chart = deps.getChart?.() || {};
    if (!chart.connected) return skip('未連線', retry);

    let probe = null;
    if (config.gate !== 'always') {
      const r = await deps.execOnChart('get_ohlcv_bars', { count: 1 });
      const bars = r?.result?.bars;
      const last = Array.isArray(bars) ? bars[bars.length - 1] : null;
      if (ctl.signal.aborted) throw abortError();
      if (!r || r.status === 'error' || !last || !Number.isFinite(Number(last.time)) || !Number.isFinite(Number(last.close))) {
        return skip('無法讀取 K 線', retry);
      }
      probe = { time: Number(last.time), close: Number(last.close) };
      const g = evaluateGate(config, probe, state);
      if (!g.run) return skip(g.reason, ivMs);
    }

    // ── 真正執行一次分析 ──
    const symbol = chart.symbol || '';
    const resolution = chart.interval || '';
    const n = state.runCount + 1;
    const startedAt = now();
    state.nextRunAt = null;
    let basePrompt = '';
    try {
      basePrompt = String((await deps.resolvePrompt?.(config)) || '');
    } catch (_) {}
    if (ctl.signal.aborted) throw abortError();
    const prompt = buildTickPrompt({
      basePrompt,
      mode: config.mode,
      symbol,
      interval: resolution,
      n,
      lastConclusion: state.lastConclusion,
    });
    phase = '思考規劃中';
    emit();

    const guardedExec = (tool, params) =>
      BLOCKED_TOOLS.has(tool)
        ? Promise.resolve({ status: 'error', result: { error: '自動監控期間不可切換商品或時框，請只分析目前圖表。' } })
        : deps.execOnChart(tool, params);

    // 私有歷史：只有這一則 prompt，不含使用者的對話；不傳 onRequestConfirm → 破壞性工具一律被拒
    const out = await deps.runAgentTurn({
      endpoint,
      mode: 'copilot',
      chartContext: { symbol, interval: resolution },
      conversationHistory: [{ role: 'user', text: prompt }],
      confirmDestructive: true,
      autoVerifyPine: false,
      signal: ctl.signal,
      execOnChart: guardedExec,
      onPhase: (ph) => {
        phase = String(ph || '');
        emit();
      },
    });
    if (ctl.signal.aborted) throw abortError();

    const conclusion = String(out?.text || '').trim();
    if (!conclusion) {
      const e = new Error('模型沒有回傳內容');
      e.code = 'EMPTY_REPLY';
      throw e;
    }

    const endAt = now();
    consecutiveErrors = 0;
    state.runCount = n;
    state.lastRunAt = endAt;
    state.lastError = null;
    state.lastConclusion = conclusion.slice(0, MAX_CONCLUSION_CHARS);
    if (probe) {
      state.lastBarTime = probe.time;
      state.lastClose = probe.close;
    }
    skipReason = '';
    resumed = false;
    await saveTickSession({ n, text: conclusion, symbol, resolution, elapsedMs: endAt - startedAt, endAt });
    await emitMonitorTick({ symbol, resolution, signal: ctl.signal });
    if (active) state.nextRunAt = now() + intervalMs();
    await saveState();
  }

  async function runTick() {
    if (inFlight) return;
    inFlight = true;
    const ctl = new AbortController();
    abortCtl = ctl;
    const endpoint = deps.getEndpoint?.();
    try {
      await tickBody(ctl);
    } catch (err) {
      try {
        await handleError(err, endpoint);
      } catch (_) {}
    } finally {
      if (active && state.nextRunAt == null) state.nextRunAt = now() + intervalMs();
      inFlight = false;
      abortCtl = null;
      phase = '';
      emit();
    }
  }

  // ── 對外 API ──
  return {
    /** 載入設定；若上次是開啟狀態則恢復（不會立刻跑，nextRunAt = 現在 + 間隔） */
    async init() {
      let data = {};
      try {
        data = (await storage?.get([MONITOR_CONFIG_KEY, MONITOR_STATE_KEY])) || {};
      } catch (_) {}
      config = normalizeConfig(data[MONITOR_CONFIG_KEY]);
      state = normalizeState(data[MONITOR_STATE_KEY]);
      if (config.enabled) await startLocal(true);
      else emit();
      return snapshot();
    },

    /** 變更設定。value/unit 或啟用時會先驗證間隔。回傳 {ok, error?} */
    async setConfig(patch = {}) {
      const touchesInterval = 'value' in patch || 'unit' in patch;
      const merged = { ...config, ...patch };
      const p = parseInterval(merged.value, merged.unit);
      if ((touchesInterval || patch.enabled === true) && !p.ok) return { ok: false, error: p.error };
      const next = normalizeConfig(merged);
      const wasEnabled = config.enabled;
      const ivChanged = next.value !== config.value || next.unit !== config.unit;
      config = next;
      await saveConfig();
      if (!wasEnabled && config.enabled) {
        state.lastError = null;
        await startLocal(false);
      } else if (wasEnabled && !config.enabled) {
        stopLocal();
        if (state.lease?.owner === owner) state.lease = null;
        await saveState();
      } else if (config.enabled && active && ivChanged && !inFlight) {
        state.nextRunAt = now() + intervalMs();
        emit();
      } else {
        emit();
      }
      return { ok: true };
    },

    /** 面板關閉：停止心跳並中止進行中的更新；config.enabled 保持不變（下次開啟會恢復） */
    async dispose() {
      disposed = true;
      stopLocal();
      if (state.lease?.owner === owner) {
        state.lease = null;
        await saveState();
      }
    },

    isBusy: () => inFlight,
    isActive: () => active,
    getStatus: snapshot,
    getConfig: () => ({ ...config }),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** 等目前進行中的更新結束（測試與關閉流程用） */
    async whenIdle() {
      while (flightPromise) await flightPromise;
    },
    /** 測試用：無視到期時間直接跑一次 */
    runTickNow: runTick,
  };
}
