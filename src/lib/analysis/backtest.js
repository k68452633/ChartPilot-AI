/**
 * 快速規則回測 + 歷史相似走勢統計（純函式模組，無依賴、無 DOM / chrome API）。
 *
 * 讓 AI 的交易想法有「實測勝率 / 期望值 / 歷史上漲機率」可以背書，而不是憑感覺。
 *
 * K 線格式（與 page-bridge.js readOhlcvBars 一致，已確認）：
 *   [{ time(unix 秒), open, high, low, close, volume }]，最舊在前、最新在後。
 *   注意：page-bridge 目前單次最多回傳 500 根（count 上限 500）。
 *
 * 回測規則（無前視偏差）：
 *   - 訊號只用「已收盤」的 K 線（第 i 根收盤判定）；成交在第 i+1 根的開盤價。
 *   - 一次只持有一個部位；出場後，同一根收盤的新訊號可在下一根開盤進場。
 *   - 停損 / 停利距離以進場「前一根（訊號 K）」的 ATR 或進場價計算，進場後固定。
 *   - 同一根 K 線同時觸及停損與停利 → 保守判定為停損先成交。
 *   - 跳空：後續 K 線開盤價已越過停損 / 停利，以開盤價成交（停損可能虧超過 1R）。
 *   - 持有達 maxBars 根仍未出場 → 以該根收盤價出場（reason 'time'）；
 *     資料用完仍未出場 → 以最後一根收盤價結算（reason 'end'）。
 *   - 未計手續費 / 滑點 / 資金費率。
 *   - 水平型條件（rsi_*、close_*）採「穿越」觸發：條件由假轉真的那一根才算訊號。
 */

// （不 import 任何模組；ATR / EMA / RSI 定義與 ../quant.js 的 calcAtr / calcEma / calcRsi 一致。）

// ───────────────────────── 小工具 ─────────────────────────

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function rnd(v, d = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** d;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function rndPx(v) {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  return rnd(v, a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 6);
}

function toInt(v, def, lo, hi) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? clamp(n, lo, hi) : def;
}

function cleanBars(bars) {
  if (!Array.isArray(bars)) return [];
  return bars.filter(
    (b) =>
      b &&
      Number.isFinite(b.open) &&
      Number.isFinite(b.high) &&
      Number.isFinite(b.low) &&
      Number.isFinite(b.close)
  );
}

function fmtTime(t) {
  if (!Number.isFinite(t)) return null;
  const iso = new Date(t * 1000).toISOString();
  return t % 86400 === 0 ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
}

/** 線性內插百分位；sorted 必須由小到大。p 介於 0..1。 */
export function percentile(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const idx = clamp(p, 0, 1) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

const sortedCopy = (arr) => arr.slice().sort((a, b) => a - b);

// ───────────────────────── 指標序列（皆為因果：第 i 筆只用 ≤ i 的資料） ─────────────────────────

/**
 * ATR 序列（近 period 根 TR 的簡單平均，與 quant.calcAtr 相同定義）。
 * partial=false：i < period 為 null；partial=true：i>=1 時用可得的 TR 根數平均。
 */
export function atrSeries(bars, period = 14, partial = false) {
  const n = bars.length;
  const out = new Array(n).fill(null);
  const tr = new Array(n).fill(0);
  let sum = 0;
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    sum += tr[i];
    if (i > period) sum -= tr[i - period];
    if (i >= period) out[i] = sum / period;
    else if (partial) out[i] = sum / i;
  }
  return out;
}

/** EMA 序列（以第一個值為種子，與 quant.calcEma 相同）。 */
export function emaSeries(values, period) {
  const n = values.length;
  const out = new Array(n).fill(null);
  if (n === 0) return out;
  const k = 2 / (period + 1);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < n; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

/** Wilder RSI 序列；i < period 為 null。 */
export function rsiSeries(closes, period = 14) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d;
    else losses -= d;
  }
  let ag = gains / period;
  let al = losses / period;
  const toRsi = () => (al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al));
  out[period] = toRsi();
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
    al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = toRsi();
  }
  return out;
}

// ───────────────────────── 回測 ─────────────────────────

export const ENTRY_TYPES = [
  'breakout_above',
  'breakout_below',
  'cross_above_ema',
  'cross_below_ema',
  'rsi_below',
  'rsi_above',
  'close_above',
  'close_below',
];
const STOP_TYPES = ['atr', 'pct', 'points'];
const TARGET_TYPES = ['rr', 'atr', 'pct', 'points'];

const ENTRY_LABEL = {
  breakout_above: '向上突破前高',
  breakout_below: '向下跌破前低',
  cross_above_ema: '收盤上穿 EMA',
  cross_below_ema: '收盤下穿 EMA',
  rsi_below: 'RSI 跌破門檻',
  rsi_above: 'RSI 突破門檻',
  close_above: '收盤站上價位',
  close_below: '收盤跌破價位',
};

/** 驗證並補預設值；失敗回傳 { error }。 */
export function normalizeSpec(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const e = a.entry && typeof a.entry === 'object' ? a.entry : null;
  if (!e || !ENTRY_TYPES.includes(e.type)) {
    return { error: `entry.type 必須是 ${ENTRY_TYPES.join(' / ')}` };
  }
  const side = a.side;
  if (side !== 'long' && side !== 'short') return { error: "side 必須是 'long' 或 'short'" };

  const entry = { type: e.type };
  if (e.type === 'breakout_above' || e.type === 'breakout_below' || e.type.endsWith('_ema')) {
    // value 只當作 period 的備援（LLM 常把週期填在 value）
    const p = e.period ?? e.value;
    entry.period = toInt(p, 20, 2, 500);
  } else if (e.type === 'rsi_below' || e.type === 'rsi_above') {
    entry.period = toInt(e.period, 14, 2, 100);
    const v = e.value === undefined || e.value === null ? (e.type === 'rsi_below' ? 30 : 70) : Number(e.value);
    if (!Number.isFinite(v) || v <= 0 || v >= 100) return { error: 'RSI 門檻 entry.value 需介於 0~100' };
    entry.value = v;
  } else {
    const v = Number(e.value);
    if (e.value === undefined || e.value === null || !Number.isFinite(v)) {
      return { error: `${e.type} 需要 entry.value（價位）` };
    }
    entry.value = v;
  }

  const s = a.stop;
  if (!s || !STOP_TYPES.includes(s.type) || !(Number(s.value) > 0)) {
    return { error: `stop 必須是 {type: ${STOP_TYPES.join('|')}, value > 0}` };
  }
  const t = a.target;
  if (!t || !TARGET_TYPES.includes(t.type) || !(Number(t.value) > 0)) {
    return { error: `target 必須是 {type: ${TARGET_TYPES.join('|')}, value > 0}` };
  }
  return {
    spec: {
      entry,
      side,
      stop: { type: s.type, value: Number(s.value) },
      target: { type: t.type, value: Number(t.value) },
      maxBars: toInt(a.maxBars, 50, 1, 1000),
    },
  };
}

/**
 * 逐根計算訊號：sig[i]=1 代表「第 i 根收盤時」條件成立（只用 ≤ i 的資料）。
 */
export function buildSignals(bars, entry) {
  const n = bars.length;
  const sig = new Uint8Array(n);
  const closes = bars.map((b) => b.close);
  const t = entry.type;

  if (t === 'breakout_above' || t === 'breakout_below') {
    const P = entry.period;
    for (let i = P; i < n; i++) {
      if (t === 'breakout_above') {
        let hi = -Infinity;
        for (let k = i - P; k < i; k++) if (bars[k].high > hi) hi = bars[k].high;
        if (closes[i] > hi) sig[i] = 1;
      } else {
        let lo = Infinity;
        for (let k = i - P; k < i; k++) if (bars[k].low < lo) lo = bars[k].low;
        if (closes[i] < lo) sig[i] = 1;
      }
    }
  } else if (t === 'cross_above_ema' || t === 'cross_below_ema') {
    const ema = emaSeries(closes, entry.period);
    for (let i = Math.max(entry.period, 1); i < n; i++) {
      if (t === 'cross_above_ema') {
        if (closes[i - 1] <= ema[i - 1] && closes[i] > ema[i]) sig[i] = 1;
      } else if (closes[i - 1] >= ema[i - 1] && closes[i] < ema[i]) sig[i] = 1;
    }
  } else if (t === 'rsi_below' || t === 'rsi_above') {
    const rsi = rsiSeries(closes, entry.period);
    const cond = (i) => rsi[i] !== null && (t === 'rsi_below' ? rsi[i] < entry.value : rsi[i] > entry.value);
    for (let i = 1; i < n; i++) if (cond(i) && !cond(i - 1)) sig[i] = 1;
  } else {
    const cond = (i) => (t === 'close_above' ? closes[i] > entry.value : closes[i] < entry.value);
    for (let i = 1; i < n; i++) if (cond(i) && !cond(i - 1)) sig[i] = 1;
  }
  return sig;
}

function distance(def, entryPx, atr, stopDist) {
  switch (def.type) {
    case 'atr':
      return atr === null ? NaN : def.value * atr;
    case 'pct':
      return (entryPx * def.value) / 100;
    case 'points':
      return def.value;
    case 'rr':
      return def.value * stopDist;
    default:
      return NaN;
  }
}

/**
 * 回測主體。spec 可為原始參數或已 normalizeSpec 的結果。
 * 回傳 { trades, spec } 或 { error }。
 */
export function runBacktest(rawBars, rawSpec) {
  const norm = rawSpec && rawSpec.spec ? rawSpec : normalizeSpec(rawSpec);
  if (norm.error) return { error: norm.error };
  const spec = norm.spec;
  const bars = cleanBars(rawBars);
  if (bars.length < 3) return { trades: [], spec, bars: bars.length };
  return runBacktestOnSignals(bars, buildSignals(bars, spec.entry), spec);
}

/**
 * 以「已算好的訊號」執行回測主體（供調參模組用外部指標訊號重用）。
 * bars 需為已清理的 K 線；sig[i] 真值＝第 i 根收盤時訊號成立；spec 為已 normalizeSpec 的 spec（取 .stop/.target/.side/.maxBars）。
 * 回傳 { trades, spec, bars }。
 */
export function runBacktestOnSignals(bars, sig, spec) {
  const n = bars.length;
  const trades = [];
  if (n < 3) return { trades, spec, bars: n };
  const needAtr = spec.stop.type === 'atr' || spec.target.type === 'atr';
  const atr = needAtr ? atrSeries(bars, 14, false) : null;
  const long = spec.side === 'long';

  let i = 0;
  while (i < n - 1) {
    if (!sig[i]) {
      i++;
      continue;
    }
    const fi = i + 1;
    const entryPx = bars[fi].open;
    const atrv = atr ? atr[i] : null;
    const stopDist = distance(spec.stop, entryPx, atrv, 0);
    const tgtDist = distance(spec.target, entryPx, atrv, stopDist);
    if (!(stopDist > 0) || !(tgtDist > 0) || !Number.isFinite(entryPx)) {
      i++;
      continue;
    }
    const stopPx = long ? entryPx - stopDist : entryPx + stopDist;
    const tgtPx = long ? entryPx + tgtDist : entryPx - tgtDist;

    let exitPx = NaN;
    let reason = '';
    let j = fi;
    for (; j < n; j++) {
      const b = bars[j];
      if (j > fi) {
        // 跳空：開盤已越過停損 / 停利
        if (long ? b.open <= stopPx : b.open >= stopPx) {
          exitPx = b.open;
          reason = 'stop';
        } else if (long ? b.open >= tgtPx : b.open <= tgtPx) {
          exitPx = b.open;
          reason = 'target';
        }
      }
      if (!reason) {
        const stopHit = long ? b.low <= stopPx : b.high >= stopPx;
        const tgtHit = long ? b.high >= tgtPx : b.low <= tgtPx;
        if (stopHit) {
          exitPx = stopPx; // 同根雙觸及 → 停損優先
          reason = 'stop';
        } else if (tgtHit) {
          exitPx = tgtPx;
          reason = 'target';
        }
      }
      if (!reason && j - fi + 1 >= spec.maxBars) {
        exitPx = b.close;
        reason = 'time';
      }
      if (!reason && j === n - 1) {
        exitPx = b.close;
        reason = 'end';
      }
      if (reason) break;
    }

    const r = (long ? exitPx - entryPx : entryPx - exitPx) / stopDist;
    trades.push({
      side: spec.side,
      signalIdx: i,
      entryIdx: fi,
      exitIdx: j,
      entryTime: bars[fi].time,
      exitTime: bars[j].time,
      entry: entryPx,
      exit: exitPx,
      stop: stopPx,
      target: tgtPx,
      r,
      bars: j - fi + 1,
      reason,
    });
    i = j; // 出場那根收盤的新訊號可在下一根開盤進場
  }
  return { trades, spec, bars: n };
}

/** 交易清單 → 統計。R 皆為未捨入值。 */
export function computeStats(trades) {
  const n = trades.length;
  const out = {
    trades: n,
    wins: 0,
    losses: 0,
    winRate: null,
    avgR: null,
    expectancyR: null,
    avgWinR: null,
    avgLossR: null,
    profitFactor: null,
    totalR: 0,
    maxDrawdownR: 0,
    maxConsecLosses: 0,
    avgBarsHeld: null,
  };
  if (n === 0) return out;
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let streak = 0;
  let barsSum = 0;
  let winSum = 0;
  let nonWinSum = 0;
  let nonWins = 0;
  for (const t of trades) {
    const r = t.r;
    cum += r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
    barsSum += t.bars;
    if (r > 0) {
      out.wins++;
      grossWin += r;
      winSum += r;
      streak = 0;
    } else {
      nonWins++;
      nonWinSum += r;
      if (r < 0) {
        out.losses++;
        grossLoss += -r;
        streak++;
        if (streak > out.maxConsecLosses) out.maxConsecLosses = streak;
      } else streak = 0;
    }
  }
  out.winRate = out.wins / n;
  out.avgR = cum / n;
  out.avgWinR = out.wins ? winSum / out.wins : null;
  out.avgLossR = nonWins ? nonWinSum / nonWins : null;
  out.expectancyR = out.winRate * (out.avgWinR ?? 0) + (1 - out.winRate) * (out.avgLossR ?? 0);
  out.profitFactor = grossLoss > 0 ? grossWin / grossLoss : null; // 無虧損 → null（無窮大）
  out.totalR = cum;
  out.maxDrawdownR = dd;
  out.avgBarsHeld = barsSum / n;
  return out;
}

// ───────────────────────── 歷史相似走勢 ─────────────────────────

/** z 標準化；標準差≈0（平盤）回傳 null。結果寫入 outBuf（長度 ≥ len）。 */
export function zNormalize(values, outBuf = null) {
  const len = values.length;
  if (len === 0) return null;
  let m = 0;
  for (let i = 0; i < len; i++) m += values[i];
  m /= len;
  let v = 0;
  for (let i = 0; i < len; i++) v += (values[i] - m) ** 2;
  const sd = Math.sqrt(v / len);
  if (!(sd > 1e-12)) return null;
  const out = outBuf || new Float64Array(len);
  for (let i = 0; i < len; i++) out[i] = (values[i] - m) / sd;
  return out;
}

/**
 * 找歷史相似窗口。
 * 以最近 lookback 根「單根報酬率」做 z 標準化後，與每個更早的窗口比歐氏距離
 * （對 z 向量而言，距離² = 2·L·(1-相關係數)，排名等同相關係數）。
 * 取互不重疊（間隔 ≥ lookback 根）的前 topK 個，統計其後 horizon 根的報酬分布。
 */
export function findAnalogs(rawBars, opts = {}) {
  const bars = cleanBars(rawBars);
  const L = toInt(opts.lookback, 20, 5, 100);
  const H = toInt(opts.horizon, 10, 1, 100);
  const K = toInt(opts.topK, 30, 1, 100);
  const n = bars.length;
  const lastE = n - 1 - L - H; // 最晚的候選窗口結尾：其後 H 根必須全落在最近 L 根窗口之前（避免前視/重疊）
  if (lastE < L) {
    return { error: `K 線不足：需要至少 ${2 * L + H + 1} 根，目前 ${n} 根`, barsUsed: n };
  }
  const closes = bars.map((b) => b.close);
  const rets = new Float64Array(n);
  for (let t = 1; t < n; t++) rets[t] = closes[t - 1] > 0 ? closes[t] / closes[t - 1] - 1 : NaN;

  const cur = zNormalize(rets.subarray(n - L, n));
  if (!cur) return { error: '最近視窗完全沒有波動（平盤），無法比對相似走勢', barsUsed: n };

  const buf = new Float64Array(L);
  const cands = [];
  for (let e = L; e <= lastE; e++) {
    const z = zNormalize(rets.subarray(e - L + 1, e + 1), buf);
    if (!z) continue;
    let d2 = 0;
    for (let k = 0; k < L; k++) {
      const df = z[k] - cur[k];
      d2 += df * df;
    }
    if (Number.isFinite(d2)) cands.push({ e, d2 });
  }
  cands.sort((x, y) => x.d2 - y.d2 || y.e - x.e);

  const picked = [];
  for (const c of cands) {
    if (picked.length >= K) break;
    let ok = true;
    for (const p of picked) {
      if (Math.abs(p.e - c.e) < L) {
        ok = false;
        break;
      }
    }
    if (ok) picked.push(c);
  }

  const atr = atrSeries(bars, 14, true);
  const matches = picked.map((c) => {
    const e = c.e;
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = e + 1; k <= e + H; k++) {
      if (bars[k].high > hi) hi = bars[k].high;
      if (bars[k].low < lo) lo = bars[k].low;
    }
    const a = atr[e];
    const base = closes[e];
    return {
      endIdx: e,
      time: bars[e].time,
      corr: 1 - c.d2 / (2 * L),
      fwdRet: closes[e + H] / base - 1,
      mfeAtr: a > 0 ? (hi - base) / a : null,
      maeAtr: a > 0 ? (base - lo) / a : null,
    };
  });

  const fwd = sortedCopy(matches.map((m) => m.fwdRet * 100));
  const mfe = sortedCopy(matches.map((m) => m.mfeAtr).filter((v) => v !== null));
  const mae = sortedCopy(matches.map((m) => m.maeAtr).filter((v) => v !== null));
  const cnt = matches.length;
  const distribution = {
    n: cnt,
    upPct: cnt ? (fwd.filter((v) => v > 0).length / cnt) * 100 : null,
    meanPct: cnt ? fwd.reduce((s, v) => s + v, 0) / cnt : null,
    medianPct: percentile(fwd, 0.5),
    p10Pct: percentile(fwd, 0.1),
    p90Pct: percentile(fwd, 0.9),
  };
  const excursion = {
    mfeMedian: percentile(mfe, 0.5),
    mfeMax: mfe.length ? mfe[mfe.length - 1] : null,
    maeMedian: percentile(mae, 0.5),
    maeMax: mae.length ? mae[mae.length - 1] : null,
  };
  return { lookback: L, horizon: H, topK: K, candidates: cands.length, matches, distribution, excursion, barsUsed: n };
}

// ───────────────────────── 工具介面 ─────────────────────────

export const TOOL_DEFS = [
  {
    name: 'quick_backtest',
    description:
      '在目前圖表的歷史 K 線上快速回測一條規則（進場條件＋停損＋停利），逐根模擬、無前視偏差，回傳交易數、勝率、平均 R、期望值、獲利因子、最大回撤與最近 5 筆交易。要用實測數據驗證某個交易想法、或評估停損停利設定是否合理時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        entry: {
          type: 'object',
          description:
            '進場條件。type：breakout_above/breakout_below（收盤突破前 period 根高/低點，period 預設 20）、cross_above_ema/cross_below_ema（收盤穿越 EMA，period 預設 20）、rsi_below/rsi_above（RSI 穿越 value 門檻，period 預設 14，value 預設 30/70）、close_above/close_below（收盤穿越 value 價位，value 必填）。',
          properties: {
            type: { type: 'string', enum: ENTRY_TYPES },
            value: { type: 'number', description: 'RSI 門檻或價位' },
            period: { type: 'integer', description: '指標或回看根數' },
          },
          required: ['type'],
        },
        side: { type: 'string', enum: ['long', 'short'], description: '交易方向' },
        stop: {
          type: 'object',
          description: '停損距離：atr（value 倍 ATR14）、pct（進場價的百分比）、points（價格點數）。',
          properties: {
            type: { type: 'string', enum: STOP_TYPES },
            value: { type: 'number' },
          },
          required: ['type', 'value'],
        },
        target: {
          type: 'object',
          description: '停利距離：rr（停損距離的 value 倍）、atr、pct、points。',
          properties: {
            type: { type: 'string', enum: TARGET_TYPES },
            value: { type: 'number' },
          },
          required: ['type', 'value'],
        },
        maxBars: { type: 'integer', description: '最多持有幾根，預設 50，到期以收盤價出場' },
        bars: { type: 'integer', description: '回測使用的 K 線根數，預設 500' },
      },
      required: ['entry', 'side', 'stop', 'target'],
    },
  },
  {
    name: 'historical_analogs',
    description:
      '把最近 lookback 根 K 線的報酬走勢，和圖表上更早的所有窗口比對，找出最相似且互不重疊的 topK 段，統計它們之後 horizon 根的報酬分布（上漲機率、中位數、P10/P90、最大有利/不利波動 ATR 倍數）與相似日期。想知道「類似走勢過去通常怎麼發展」時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        lookback: { type: 'integer', description: '比對的最近 K 線根數，預設 20（5~100）' },
        horizon: { type: 'integer', description: '往後統計的根數，預設 10（1~100）' },
        topK: { type: 'integer', description: '取最相似的幾段，預設 30（1~100）' },
        bars: { type: 'integer', description: '使用的歷史 K 線根數，預設 500' },
      },
      required: [],
    },
  },
];

async function loadBars(args, ctx) {
  const count = toInt(args?.bars, 500, 30, 5000);
  const r = await ctx.getBars(count);
  const arr = Array.isArray(r) ? r : Array.isArray(r?.bars) ? r.bars : [];
  return cleanBars(arr);
}

async function loadMeta(ctx) {
  try {
    const s = ctx.getSymbolInfo ? await ctx.getSymbolInfo() : null;
    return { symbol: s?.symbol ?? null, resolution: s?.resolution ?? null };
  } catch (_) {
    return { symbol: null, resolution: null };
  }
}

const NOTES_BT = '訊號於收盤判定、下一根開盤成交；同根停損停利衝突以停損優先；未計手續費與滑點。';

function describeSpec(spec) {
  const e = spec.entry;
  const bits = [ENTRY_LABEL[e.type]];
  if (e.period !== undefined) bits.push(`period=${e.period}`);
  if (e.value !== undefined) bits.push(`value=${e.value}`);
  return bits.join(' ');
}

async function runBacktestTool(args, ctx) {
  const norm = normalizeSpec(args);
  if (norm.error) return { error: norm.error, summary: `回測參數錯誤：${norm.error}` };
  const bars = await loadBars(args, ctx);
  const meta = await loadMeta(ctx);
  const warnings = [];
  if (bars.length < 60) {
    return {
      ...meta,
      error: `K 線不足（${bars.length} 根），回測至少需要 60 根`,
      summary: 'K 線數量太少，無法進行有意義的回測。',
      warnings,
    };
  }
  const res = runBacktest(bars, norm);
  const st = computeStats(res.trades);
  const spec = res.spec;

  if (st.trades === 0) warnings.push('此規則在這段歷史中沒有產生任何交易，請放寬條件或增加 K 線根數。');
  else if (st.trades < 30) warnings.push(`交易數僅 ${st.trades} 筆（< 30），統計結果不可靠，僅供參考。`);
  if (st.trades > 0 && st.profitFactor === null && st.losses === 0) warnings.push('沒有虧損交易，獲利因子為無窮大（以 null 表示）。');
  const endTrades = res.trades.filter((t) => t.reason === 'end').length;
  if (endTrades) warnings.push('最後一筆交易尚未出場，已以最新收盤價結算。');
  if (bars.length < 200) warnings.push(`僅使用 ${bars.length} 根 K 線，樣本期間偏短。`);

  const last5 = res.trades.slice(-5).map((t) => ({
    time: fmtTime(t.entryTime),
    entry: rndPx(t.entry),
    exit: rndPx(t.exit),
    r: rnd(t.r, 2),
    bars: t.bars,
    why: t.reason,
  }));

  const sideZh = spec.side === 'long' ? '做多' : '做空';
  const summary =
    st.trades === 0
      ? `${describeSpec(spec)}${sideZh}回測：沒有產生交易。`
      : `${describeSpec(spec)}${sideZh}回測 ${st.trades} 筆：勝率 ${rnd(st.winRate * 100, 1)}%、期望值 ${rnd(st.expectancyR, 2)}R、獲利因子 ${st.profitFactor === null ? '∞' : rnd(st.profitFactor, 2)}、最大回撤 ${rnd(st.maxDrawdownR, 2)}R${st.trades < 30 ? '（樣本偏少）' : ''}。`;

  return {
    ...meta,
    barsUsed: bars.length,
    strategy: { entry: spec.entry, side: spec.side, stop: spec.stop, target: spec.target, maxBars: spec.maxBars },
    trades: st.trades,
    winRatePct: st.winRate === null ? null : rnd(st.winRate * 100, 1),
    avgR: rnd(st.avgR, 3),
    expectancyR: rnd(st.expectancyR, 3),
    avgWinR: rnd(st.avgWinR, 2),
    avgLossR: rnd(st.avgLossR, 2),
    profitFactor: rnd(st.profitFactor, 2),
    totalR: rnd(st.totalR, 2),
    maxDrawdownR: rnd(st.maxDrawdownR, 2),
    maxConsecLosses: st.maxConsecLosses,
    avgBarsHeld: rnd(st.avgBarsHeld, 1),
    last5,
    notes: NOTES_BT,
    summary,
    warnings,
  };
}

async function runAnalogsTool(args, ctx) {
  const bars = await loadBars(args, ctx);
  const meta = await loadMeta(ctx);
  const res = findAnalogs(bars, args || {});
  if (res.error) return { ...meta, error: res.error, summary: res.error, warnings: [] };

  const d = res.distribution;
  const warnings = [];
  if (d.n < 10) warnings.push(`僅找到 ${d.n} 段互不重疊的相似走勢（< 10），機率不可靠。`);
  else if (d.n < 20) warnings.push(`相似走勢僅 ${d.n} 段，樣本偏少。`);
  if (d.n < res.topK) warnings.push(`要求 topK=${res.topK}，但歷史不足，只取得 ${d.n} 段；可增加 bars。`);

  const top = res.matches.slice(0, 10).map((m) => ({
    date: fmtTime(m.time),
    corr: rnd(m.corr, 3),
    fwdPct: rnd(m.fwdRet * 100, 2),
  }));
  const summary = `最近 ${res.lookback} 根與歷史 ${d.n} 段相似走勢比對：其後 ${res.horizon} 根上漲機率 ${rnd(d.upPct, 0)}%，中位報酬 ${rnd(d.medianPct, 2)}%（P10 ${rnd(d.p10Pct, 2)}% ~ P90 ${rnd(d.p90Pct, 2)}%）${d.n < 20 ? '，樣本偏少' : ''}。`;

  return {
    ...meta,
    barsUsed: res.barsUsed,
    lookback: res.lookback,
    horizon: res.horizon,
    matches: d.n,
    upPct: rnd(d.upPct, 1),
    meanPct: rnd(d.meanPct, 2),
    medianPct: rnd(d.medianPct, 2),
    p10Pct: rnd(d.p10Pct, 2),
    p90Pct: rnd(d.p90Pct, 2),
    excursionAtr: {
      mfeMedian: rnd(res.excursion.mfeMedian, 2),
      mfeMax: rnd(res.excursion.mfeMax, 2),
      maeMedian: rnd(res.excursion.maeMedian, 2),
      maeMax: rnd(res.excursion.maeMax, 2),
    },
    top,
    notes: '報酬以收盤價計；MFE/MAE 以做多方向、單位為進場 K 線的 ATR14；z 標準化相似度 corr 越接近 1 越像。',
    summary,
    warnings,
  };
}

export async function runTool(name, args, ctx) {
  try {
    if (name === 'quick_backtest') return await runBacktestTool(args || {}, ctx || {});
    if (name === 'historical_analogs') return await runAnalogsTool(args || {}, ctx || {});
    return { error: `unknown tool: ${name}`, summary: `未知工具：${name}` };
  } catch (e) {
    const msg = String(e?.message || e);
    return { error: msg, summary: `執行失敗：${msg}`, warnings: [] };
  }
}
