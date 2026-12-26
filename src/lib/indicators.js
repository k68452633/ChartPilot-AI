/**
 * 本地端技術指標庫（純函式，輸入 K 線 {time,open,high,low,close,volume}，time 為 Unix 秒）
 * 含 George Angell「LSS 狙擊手」系統與 TradingView / MT4 最常用指標。
 * 全部以公開公式自行實作（無外部依賴、無封閉原始碼），供 AI 工具 compute_indicators 使用。
 *
 * 新增指標：在檔尾 INDICATORS 登錄表加一筆 { label, params, need, run }，工具 schema 與別名會自動更新。
 */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** 價格：7 位有效數字 */
export const rp = (v) => (isNum(v) ? Number(v.toPrecision(7)) : null);
/** 震盪指標：2 位小數 */
export const r2 = (v) => (isNum(v) ? Math.round(v * 100) / 100 : null);
const lastOf = (a) => a[a.length - 1];
const isoDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const isoTime = (t) => new Date(t * 1000).toISOString().slice(0, 16) + 'Z';

// ───────────────────────── 基礎序列運算（null = 尚無值） ─────────────────────────

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let s = 0;
    let ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      if (!isNum(values[j])) { ok = false; break; }
      s += values[j];
    }
    if (ok) out[i] = s / n;
  }
  return out;
}

/** 以前 n 個有效值的 SMA 為種子的遞迴平滑（alpha=2/(n+1) 為 EMA；alpha=1/n 為 Wilder RMA；與 TradingView ta.ema / ta.rma 相同） */
function smoothed(values, n, alpha) {
  const out = new Array(values.length).fill(null);
  let run = 0;
  let s = -1;
  for (let i = 0; i < values.length; i++) {
    if (isNum(values[i])) {
      run++;
      if (run === n) { s = i; break; }
    } else run = 0;
  }
  if (s < 0) return out;
  let sum = 0;
  for (let j = s - n + 1; j <= s; j++) sum += values[j];
  let prev = sum / n;
  out[s] = prev;
  for (let i = s + 1; i < values.length; i++) {
    if (!isNum(values[i])) continue;
    prev = alpha * values[i] + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}
export const ema = (values, n) => smoothed(values, n, 2 / (n + 1));
export const rma = (values, n) => smoothed(values, n, 1 / n);

function rollMax(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let m = -Infinity;
    for (let j = i - n + 1; j <= i; j++) if (values[j] > m) m = values[j];
    out[i] = m;
  }
  return out;
}
function rollMin(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let m = Infinity;
    for (let j = i - n + 1; j <= i; j++) if (values[j] < m) m = values[j];
    out[i] = m;
  }
  return out;
}
/** 母體標準差（TradingView ta.stdev / 布林通道使用） */
function rollStdev(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += values[j];
    const m = s / n;
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (values[j] - m) ** 2;
    out[i] = Math.sqrt(v / n);
  }
  return out;
}
/** 線性回歸線在視窗末端的值（Pine ta.linreg(src, n, 0)） */
export function rollLinreg(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let sy = 0;
    let sxy = 0;
    let ok = true;
    for (let k = 0; k < n; k++) {
      const y = values[i - n + 1 + k];
      if (!isNum(y)) { ok = false; break; }
      sy += y;
      sxy += k * y;
    }
    if (!ok) continue;
    const sx = (n * (n - 1)) / 2;
    const sxx = ((n - 1) * n * (2 * n - 1)) / 6;
    const b = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    const a = (sy - b * sx) / n;
    out[i] = a + b * (n - 1);
  }
  return out;
}

export function trueRange(bars) {
  return bars.map((b, i) =>
    i === 0
      ? b.high - b.low
      : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))
  );
}
export const atrSeries = (bars, n = 14) => rma(trueRange(bars), n);

// ───────────────────────── 各指標序列 ─────────────────────────

export function rsiSeries(closes, n = 14) {
  const gain = closes.map((c, i) => (i === 0 ? null : Math.max(c - closes[i - 1], 0)));
  const loss = closes.map((c, i) => (i === 0 ? null : Math.max(closes[i - 1] - c, 0)));
  const ag = rma(gain, n);
  const al = rma(loss, n);
  return closes.map((_, i) => {
    if (!isNum(ag[i]) || !isNum(al[i])) return null;
    if (al[i] === 0) return 100;
    if (ag[i] === 0) return 0;
    return 100 - 100 / (1 + ag[i] / al[i]);
  });
}

export function macdSeries(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const macd = closes.map((_, i) => (isNum(ef[i]) && isNum(es[i]) ? ef[i] - es[i] : null));
  const sig = ema(macd, signal);
  const hist = macd.map((m, i) => (isNum(m) && isNum(sig[i]) ? m - sig[i] : null));
  return { macd, signal: sig, hist };
}

export function bollingerSeries(closes, n = 20, mult = 2) {
  const basis = sma(closes, n);
  const sd = rollStdev(closes, n);
  const upper = basis.map((b, i) => (isNum(b) ? b + mult * sd[i] : null));
  const lower = basis.map((b, i) => (isNum(b) ? b - mult * sd[i] : null));
  return { basis, upper, lower };
}

/** Supertrend（與 TradingView ta.supertrend 相同：hl2 ± factor×ATR(RMA)）；trend 1=多、-1=空 */
export function supertrendSeries(bars, n = 10, factor = 3) {
  const atr = atrSeries(bars, n);
  const len = bars.length;
  const line = new Array(len).fill(null);
  const trend = new Array(len).fill(null);
  let upPrev = null;
  let dnPrev = null;
  let tr = 1;
  for (let i = 0; i < len; i++) {
    if (!isNum(atr[i])) continue;
    const src = (bars[i].high + bars[i].low) / 2;
    let up = src - factor * atr[i];
    let dn = src + factor * atr[i];
    const up1 = upPrev === null ? up : upPrev;
    const dn1 = dnPrev === null ? dn : dnPrev;
    const pc = i > 0 ? bars[i - 1].close : NaN;
    if (pc > up1) up = Math.max(up, up1);
    if (pc < dn1) dn = Math.min(dn, dn1);
    if (tr === -1 && bars[i].close > dn1) tr = 1;
    else if (tr === 1 && bars[i].close < up1) tr = -1;
    trend[i] = tr;
    line[i] = tr === 1 ? up : dn;
    upPrev = up;
    dnPrev = dn;
  }
  return { line, trend };
}

export function stochasticSeries(bars, kLen = 14, kSmooth = 3, dLen = 3) {
  const hh = rollMax(bars.map((b) => b.high), kLen);
  const ll = rollMin(bars.map((b) => b.low), kLen);
  const raw = bars.map((b, i) => {
    if (!isNum(hh[i])) return null;
    const d = hh[i] - ll[i];
    return d === 0 ? 50 : ((b.close - ll[i]) / d) * 100;
  });
  const k = sma(raw, kSmooth);
  const d = sma(k, dLen);
  return { raw, k, d };
}

export function ichimokuSeries(bars, conv = 9, base = 26, spanB = 52) {
  const hi = bars.map((b) => b.high);
  const lo = bars.map((b) => b.low);
  const mid = (n) => {
    const h = rollMax(hi, n);
    const l = rollMin(lo, n);
    return h.map((v, i) => (isNum(v) ? (v + l[i]) / 2 : null));
  };
  const tenkan = mid(conv);
  const kijun = mid(base);
  const senkouA = tenkan.map((t, i) => (isNum(t) && isNum(kijun[i]) ? (t + kijun[i]) / 2 : null));
  const senkouB = mid(spanB);
  return { tenkan, kijun, senkouA, senkouB }; // senkou 序列為「計算當下」的值，圖上要向右平移 base 根
}

/** DMI / ADX（與 TradingView ta.dmi 相同的 Wilder 平滑，含其種子對位方式） */
export function adxSeries(bars, n = 14, adxSmooth = 14) {
  const len = bars.length;
  const plusDM = new Array(len).fill(null);
  const minusDM = new Array(len).fill(null);
  for (let i = 1; i < len; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
  }
  const trur = rma(trueRange(bars), n);
  const pr = rma(plusDM, n);
  const mr = rma(minusDM, n);
  const plus = bars.map((_, i) => (isNum(pr[i]) && isNum(trur[i]) && trur[i] !== 0 ? (100 * pr[i]) / trur[i] : null));
  const minus = bars.map((_, i) => (isNum(mr[i]) && isNum(trur[i]) && trur[i] !== 0 ? (100 * mr[i]) / trur[i] : null));
  const dx = plus.map((p, i) => {
    if (!isNum(p) || !isNum(minus[i])) return null;
    const s = p + minus[i];
    return Math.abs(p - minus[i]) / (s === 0 ? 1 : s);
  });
  const adx = rma(dx, adxSmooth).map((v) => (isNum(v) ? v * 100 : null));
  return { plus, minus, adx };
}

/** TTM Squeeze（LazyBear 版）：BB(n, 2) 完全落入 KC(n, 1.5×SMA(TR)) → 擠壓；動能 = linreg(close − avg(avg(HH,LL), SMA)) */
export function squeezeSeries(bars, n = 20, bbMult = 2, kcMult = 1.5) {
  const closes = bars.map((b) => b.close);
  const bb = bollingerSeries(closes, n, bbMult);
  const ma = sma(closes, n);
  const rangeMa = sma(trueRange(bars), n);
  const hh = rollMax(bars.map((b) => b.high), n);
  const ll = rollMin(bars.map((b) => b.low), n);
  const on = bars.map((_, i) => {
    if (!isNum(ma[i]) || !isNum(rangeMa[i])) return null;
    const kcU = ma[i] + rangeMa[i] * kcMult;
    const kcL = ma[i] - rangeMa[i] * kcMult;
    return bb.lower[i] > kcL && bb.upper[i] < kcU;
  });
  const src = bars.map((b, i) => (isNum(hh[i]) && isNum(ma[i]) ? b.close - ((hh[i] + ll[i]) / 2 + ma[i]) / 2 : null));
  const mom = rollLinreg(src, n);
  return { on, mom };
}

// ───────────────────────── 日線 / 交易日彙整 ─────────────────────────

function medianSpacing(bars) {
  if (bars.length < 2) return 0;
  const d = [];
  for (let i = 1; i < bars.length; i++) d.push(bars[i].time - bars[i - 1].time);
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)];
}
/** K 線間距中位數 < 20 小時視為日內圖 */
export const isIntradayBars = (bars) => {
  const m = medianSpacing(bars);
  return m > 0 && m < 72000;
};

/**
 * 日內 K 線 → 交易日 K 線（以 UTC 日期＋offsetMin 分切；外匯 17:00 紐約換日可傳 offsetMin）。
 * 第一個日期若 K 線數明顯少於其他日（資料視窗截斷），視為不完整而丟棄。
 */
export function aggregateSessions(bars, offsetMin = 0) {
  const map = new Map();
  for (const b of bars) {
    const key = Math.floor((b.time + offsetMin * 60) / 86400);
    let s = map.get(key);
    if (!s) {
      s = { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: 0, n: 0 };
      map.set(key, s);
    }
    s.high = Math.max(s.high, b.high);
    s.low = Math.min(s.low, b.low);
    s.close = b.close;
    s.volume += b.volume || 0;
    s.n++;
  }
  const list = [...map.values()];
  let droppedPartial = false;
  if (list.length >= 3) {
    const counts = list.slice(1, -1).map((s) => s.n).sort((a, b) => a - b);
    const med = counts.length ? counts[Math.floor(counts.length / 2)] : list[1].n;
    if (list[0].n < med * 0.9) {
      list.shift();
      droppedPartial = true;
    }
  }
  return { sessions: list.map(({ n, ...s }) => s), droppedPartial };
}

// ───────────────────────── LSS 狙擊手（George Angell「Sniper Trading」） ─────────────────────────

/** 以參考日 d 的 OHLC 算下一交易日的狙擊價位。X=(H+L+C)/3；突破買=2X−L；突破賣=2X−H */
export function lssLevels(d) {
  const X = (d.high + d.low + d.close) / 3;
  return { X, breakoutBuy: 2 * X - d.low, breakoutSell: 2 * X - d.high };
}

/**
 * LSS 包絡（Angell 書評二手來源，INFERRED）：以參考日 idx 與其前 2 日（共 3 日）平均。
 * rally=今高−昨低；decline=昨高−今低；buyingHigh=今高−昨高；buyingUnder=昨低−今低。
 * 賣出包絡={avgRally+低, avgBuyingHigh+高, 高, 突破買}；買入包絡={高−avgDecline, 低−avgBuyingUnder, 低, 突破賣}。
 */
export function lssEnvelopes(days, idx) {
  if (idx < 3) return null;
  const d = days[idx];
  const sum = { rally: 0, decline: 0, bh: 0, bu: 0 };
  for (let j = idx - 2; j <= idx; j++) {
    sum.rally += days[j].high - days[j - 1].low;
    sum.decline += days[j - 1].high - days[j].low;
    sum.bh += days[j].high - days[j - 1].high;
    sum.bu += days[j - 1].low - days[j].low;
  }
  const lv = lssLevels(d);
  const sellEnv = [sum.rally / 3 + d.low, sum.bh / 3 + d.high, d.high, lv.breakoutBuy];
  const buyEnv = [d.high - sum.decline / 3, d.low - sum.bu / 3, d.low, lv.breakoutSell];
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const sellNo = mean(sellEnv);
  const buyNo = mean(buyEnv);
  return { sellEnv, buyEnv, sellNo, buyNo, range: sellNo - buyNo };
}

/** 3 日循環標籤。以最近 9 日最低點為錨：錨日本身=SS（殺尾盤跌至低點），其後依序 L → S → SS。啟發式，非書中定義。 */
export function lssCycle(days) {
  const n = days.length;
  const from = Math.max(0, n - 9);
  let anchor = from;
  for (let i = from; i < n; i++) if (days[i].low <= days[anchor].low) anchor = i;
  const label = (k) => (k === 0 ? 'SS' : ['L', 'S', 'SS'][(k - 1) % 3]);
  const k = n - 1 - anchor;
  return { low_date: isoDate(days[anchor].time), sessions_since_low: k, last_label: label(k), next_label: label(k + 1) };
}

function levelSet(days, idx, withEnv) {
  const d = days[idx];
  const lv = lssLevels(d);
  const out = { from: isoDate(d.time), X: rp(lv.X), breakout_buy: rp(lv.breakoutBuy), breakout_sell: rp(lv.breakoutSell) };
  if (withEnv) {
    const e = lssEnvelopes(days, idx);
    if (e) {
      out.sell_no = rp(e.sellNo);
      out.buy_no = rp(e.buyNo);
      out.range = rp(e.range);
    }
  }
  return out;
}

/** LSS 全套計算（days 為已彙整的日線 / 交易日 K 線，由舊到新） */
export function lssCompute(days) {
  const n = days.length;
  if (n < 2) return { error: `LSS needs >= 2 daily sessions (have ${n})` };
  const d = days[n - 1];
  const out = {
    last_session: { date: isoDate(d.time), o: rp(d.open), h: rp(d.high), l: rp(d.low), c: rp(d.close) },
    sessions_used: n,
  };
  const range = d.high - d.low;
  out.strength_1d = range > 0 ? r2(((d.close - d.low) / range) * 100) : null;
  if (out.strength_1d !== null) out.bias_next_day = out.strength_1d > 50 ? 'bullish' : out.strength_1d < 50 ? 'bearish' : 'neutral';
  if (n >= 5) {
    const w = days.slice(-5);
    const h5 = Math.max(...w.map((x) => x.high));
    const l5 = Math.min(...w.map((x) => x.low));
    const o5 = w[0].open;
    if (h5 > l5) {
      out.strength_5d = r2(((d.close - l5) / (h5 - l5)) * 100);
      const osc = ((h5 - o5 + (d.close - l5)) / ((h5 - l5) * 2)) * 100;
      out.osc_5d = r2(osc);
      out.osc_zone = osc > 70 ? 'strong_or_overheated' : osc < 30 ? 'weak' : 'neutral';
      const prevHigh = days.length >= 6 ? Math.max(...days.slice(-6, -1).map((x) => x.high)) : null;
      if (osc > 80 && prevHigh !== null && d.high < prevHigh) out.divergence = 'osc>80 but no new 5d high';
    }
    const ma5 = w.reduce((s, x) => s + x.close, 0) / 5;
    out.sma5_close = rp(ma5);
    out.close_vs_sma5 = d.close > ma5 ? 'above' : d.close < ma5 ? 'below' : 'on';
    if (n >= 6) {
      const prevVol = days.slice(-6, -1).reduce((s, x) => s + (x.volume || 0), 0) / 5;
      if (prevVol > 0) out.volume_vs_prev5 = r2((d.volume || 0) / prevVol);
    }
  }
  out.cycle = lssCycle(days);
  out.current_session = levelSet(days, n - 2, true); // 由上一日 OHLC 推得、目前這個交易日適用
  out.next_session = levelSet(days, n - 1, true); // 由最新日 OHLC 推得（該日收盤後才定案）
  const e = lssEnvelopes(days, n - 1);
  if (e) {
    out.detail = {
      sell_env_next: e.sellEnv.map(rp),
      buy_env_next: e.buyEnv.map(rp),
    };
  }
  return out;
}

/** 經典樞紐點（Classic Pivot Points）：P=(H+L+C)/3；R1=2P−L；S1=2P−H；R2=P+(H−L)；S2=P−(H−L)；R3=H+2(P−L)；S3=L−2(H−P) */
export function pivotClassic(d) {
  const p = (d.high + d.low + d.close) / 3;
  const rg = d.high - d.low;
  return {
    P: p,
    R1: 2 * p - d.low,
    S1: 2 * p - d.high,
    R2: p + rg,
    S2: p - rg,
    R3: d.high + 2 * (p - d.low),
    S3: d.low - 2 * (d.high - p),
  };
}

// ───────────────────────── 參數工具 ─────────────────────────

function pNum(params, key, def, min, max) {
  const v = Number(params?.[key]);
  if (!Number.isFinite(v)) return def;
  return Math.min(Math.max(v, min), max);
}
function pInt(params, key, def, min = 2, max = 400) {
  return Math.round(pNum(params, key, def, min, max));
}
function crossIn(a, b, lookback = 3) {
  // 最近 lookback 根內 a 與 b 的交叉：'up' | 'down' | null
  const n = a.length;
  for (let i = n - 1; i > n - 1 - lookback && i > 0; i--) {
    if (![a[i], b[i], a[i - 1], b[i - 1]].every(isNum)) continue;
    if (a[i - 1] <= b[i - 1] && a[i] > b[i]) return 'up';
    if (a[i - 1] >= b[i - 1] && a[i] < b[i]) return 'down';
  }
  return null;
}

// ───────────────────────── 指標登錄表 ─────────────────────────
// run(ctx, p) → 精簡結果（只含最新值與訊號）；ctx = { bars, closes, intraday, sessions(), offsetMin }

export const INDICATORS = {
  lss: {
    label: 'LSS 狙擊手（George Angell：突破買賣價、1日/5日強弱、3日循環、包絡）',
    params: { session_offset_minutes: 0 },
    need: () => 2,
    run(ctx) {
      const { days, note } = ctx.daily();
      if (note) ctx.notes.push('lss: ' + note);
      return lssCompute(days);
    },
  },
  rsi: {
    label: 'RSI（Wilder）',
    params: { rsi_period: 14 },
    need: (p) => p.rsi_period + 1,
    run(ctx, p) {
      const s = rsiSeries(ctx.closes, p.rsi_period);
      const v = lastOf(s);
      return {
        period: p.rsi_period,
        value: r2(v),
        prev: r2(s[s.length - 2]),
        signal: v >= 70 ? 'overbought' : v <= 30 ? 'oversold' : v > 50 ? 'bullish_bias' : 'bearish_bias',
      };
    },
  },
  macd: {
    label: 'MACD',
    params: { macd_fast: 12, macd_slow: 26, macd_signal: 9 },
    need: (p) => p.macd_slow + p.macd_signal,
    run(ctx, p) {
      const m = macdSeries(ctx.closes, p.macd_fast, p.macd_slow, p.macd_signal);
      const i = ctx.closes.length - 1;
      const cross = crossIn(m.macd, m.signal, 3);
      return {
        macd: rp(m.macd[i]),
        signal_line: rp(m.signal[i]),
        hist: rp(m.hist[i]),
        hist_prev: rp(m.hist[i - 1]),
        cross: cross === 'up' ? 'bullish_cross' : cross === 'down' ? 'bearish_cross' : null,
        signal: m.hist[i] > 0 ? (m.hist[i] >= m.hist[i - 1] ? 'bullish_rising' : 'bullish_fading') : m.hist[i] <= m.hist[i - 1] ? 'bearish_falling' : 'bearish_fading',
      };
    },
  },
  bollinger: {
    label: '布林通道',
    params: { bb_period: 20, bb_mult: 2 },
    need: (p) => p.bb_period,
    run(ctx, p) {
      const b = bollingerSeries(ctx.closes, p.bb_period, p.bb_mult);
      const i = ctx.closes.length - 1;
      const c = ctx.closes[i];
      const w = b.upper[i] - b.lower[i];
      return {
        upper: rp(b.upper[i]),
        basis: rp(b.basis[i]),
        lower: rp(b.lower[i]),
        pct_b: w > 0 ? r2((c - b.lower[i]) / w) : null,
        bandwidth_pct: r2((w / b.basis[i]) * 100),
        signal: c > b.upper[i] ? 'above_upper' : c < b.lower[i] ? 'below_lower' : c > b.basis[i] ? 'upper_half' : 'lower_half',
      };
    },
  },
  ma: {
    label: 'SMA / EMA 均線組（預設 20/50/200）',
    params: { ma_periods: [20, 50, 200] },
    need: () => 2,
    run(ctx, p) {
      const periods = (Array.isArray(p.ma_periods) ? p.ma_periods : [20, 50, 200])
        .map((x) => Math.round(Number(x)))
        .filter((x) => x >= 2 && x <= 400)
        .slice(0, 6);
      const out = { sma: {}, ema: {} };
      const emaVals = [];
      for (const n of periods) {
        out.sma[n] = rp(lastOf(sma(ctx.closes, n)));
        const e = lastOf(ema(ctx.closes, n));
        out.ema[n] = rp(e);
        emaVals.push(e);
      }
      const c = lastOf(ctx.closes);
      const defined = emaVals.every(isNum);
      const asc = [...emaVals].sort((a, b) => a - b);
      out.signal = !defined
        ? 'insufficient_bars_for_some_periods'
        : c > emaVals[0] && emaVals.every((v, i) => i === 0 || emaVals[i - 1] > v)
          ? 'bullish_stack'
          : c < emaVals[0] && emaVals.every((v, i) => i === 0 || emaVals[i - 1] < v)
            ? 'bearish_stack'
            : c > asc[asc.length - 1] ? 'above_all_ema' : c < asc[0] ? 'below_all_ema' : 'mixed';
      return out;
    },
  },
  supertrend: {
    label: 'Supertrend',
    params: { supertrend_period: 10, supertrend_mult: 3 },
    need: (p) => p.supertrend_period + 1,
    run(ctx, p) {
      const s = supertrendSeries(ctx.bars, p.supertrend_period, p.supertrend_mult);
      const i = ctx.bars.length - 1;
      let since = 0;
      while (i - since - 1 >= 0 && s.trend[i - since - 1] === s.trend[i]) since++;
      return {
        trend: s.trend[i] === 1 ? 'up' : 'down',
        line: rp(s.line[i]),
        bars_in_trend: since + 1,
        flipped_recently: since < 2 && isNum(s.trend[i - since - 1]),
        signal: s.trend[i] === 1 ? 'bullish' : 'bearish',
      };
    },
  },
  stochastic: {
    label: '隨機指標 Stochastic',
    params: { stoch_k: 14, stoch_smooth: 3, stoch_d: 3 },
    need: (p) => p.stoch_k + p.stoch_smooth + p.stoch_d - 2,
    run(ctx, p) {
      const s = stochasticSeries(ctx.bars, p.stoch_k, p.stoch_smooth, p.stoch_d);
      const i = ctx.bars.length - 1;
      const cross = crossIn(s.k, s.d, 3);
      return {
        k: r2(s.k[i]),
        d: r2(s.d[i]),
        cross: cross === 'up' ? 'bullish_cross' : cross === 'down' ? 'bearish_cross' : null,
        signal: s.k[i] >= 80 ? 'overbought' : s.k[i] <= 20 ? 'oversold' : 'neutral',
      };
    },
  },
  atr: {
    label: 'ATR（Wilder）',
    params: { atr_period: 14 },
    need: (p) => p.atr_period,
    run(ctx, p) {
      const a = lastOf(atrSeries(ctx.bars, p.atr_period));
      const c = lastOf(ctx.closes);
      return { period: p.atr_period, value: rp(a), pct_of_price: r2((a / c) * 100) };
    },
  },
  ichimoku: {
    label: '一目均衡表 Ichimoku',
    params: { ichimoku_conv: 9, ichimoku_base: 26, ichimoku_span_b: 52 },
    need: (p) => p.ichimoku_span_b + p.ichimoku_base,
    run(ctx, p) {
      const k = ichimokuSeries(ctx.bars, p.ichimoku_conv, p.ichimoku_base, p.ichimoku_span_b);
      const i = ctx.bars.length - 1;
      const sh = p.ichimoku_base;
      const nowA = k.senkouA[i - sh];
      const nowB = k.senkouB[i - sh];
      const top = Math.max(nowA, nowB);
      const bot = Math.min(nowA, nowB);
      const c = ctx.closes[i];
      const cross = crossIn(k.tenkan, k.kijun, 3);
      return {
        tenkan: rp(k.tenkan[i]),
        kijun: rp(k.kijun[i]),
        cloud_now: { top: rp(top), bottom: rp(bot) },
        cloud_ahead: { span_a: rp(k.senkouA[i]), span_b: rp(k.senkouB[i]), color: k.senkouA[i] >= k.senkouB[i] ? 'bullish' : 'bearish' },
        price_vs_cloud: c > top ? 'above' : c < bot ? 'below' : 'inside',
        tk_cross: cross === 'up' ? 'bullish_cross' : cross === 'down' ? 'bearish_cross' : null,
        chikou_vs_price_then: c > ctx.closes[i - sh] ? 'above' : 'below',
      };
    },
  },
  vwap: {
    label: 'VWAP（日內=當日成交量加權；日線以上=最近 N 根滾動；無成交量則略過）',
    params: { vwap_period: 20 },
    need: () => 1,
    run(ctx, p) {
      const bars = ctx.bars;
      let seg;
      let mode;
      if (ctx.intraday) {
        const key = (b) => Math.floor((b.time + ctx.offsetMin * 60) / 86400);
        const lk = key(lastOf(bars));
        seg = bars.filter((b) => key(b) === lk);
        mode = 'session';
      } else {
        seg = bars.slice(-p.vwap_period);
        mode = `rolling_${seg.length}_bars`;
      }
      let sv = 0;
      let spv = 0;
      let spv2 = 0;
      for (const b of seg) {
        const tp = (b.high + b.low + b.close) / 3;
        const v = b.volume || 0;
        sv += v;
        spv += tp * v;
        spv2 += tp * tp * v;
      }
      if (!(sv > 0)) return { skipped: 'no volume data' };
      const vwap = spv / sv;
      const sd = Math.sqrt(Math.max(spv2 / sv - vwap * vwap, 0));
      const c = lastOf(bars).close;
      return {
        mode,
        vwap: rp(vwap),
        upper_1sd: rp(vwap + sd),
        lower_1sd: rp(vwap - sd),
        signal: c > vwap ? 'above_vwap' : c < vwap ? 'below_vwap' : 'at_vwap',
      };
    },
  },
  pivots: {
    label: '經典樞紐點 Pivot Points（以前一交易日 OHLC）',
    params: { session_offset_minutes: 0 },
    need: () => 2,
    run(ctx) {
      const { days, note } = ctx.daily();
      if (note) ctx.notes.push('pivots: ' + note);
      if (days.length < 2) return { error: 'need >= 2 daily sessions' };
      const fmt = (d) => Object.fromEntries(Object.entries(pivotClassic(d)).map(([k, v]) => [k, rp(v)]));
      return {
        current_session: { from: isoDate(days[days.length - 2].time), ...fmt(days[days.length - 2]) },
        next_session: { from: isoDate(lastOf(days).time), ...fmt(lastOf(days)) },
      };
    },
  },
  squeeze: {
    label: 'TTM Squeeze 擠壓動能（LazyBear 版）',
    params: { squeeze_period: 20 },
    need: (p) => p.squeeze_period * 2,
    run(ctx, p) {
      const s = squeezeSeries(ctx.bars, p.squeeze_period);
      const i = ctx.bars.length - 1;
      let inSq = 0;
      while (i - inSq >= 0 && s.on[i - inSq] === true) inSq++;
      const m = s.mom[i];
      const mp = s.mom[i - 1];
      const fired = s.on[i] === false && s.on[i - 1] === true;
      return {
        squeeze_on: s.on[i] === true,
        bars_in_squeeze: inSq,
        just_fired: fired,
        momentum: rp(m),
        momentum_prev: rp(mp),
        momentum_dir: m > mp ? 'rising' : 'falling',
        signal: fired ? (m > 0 ? 'bullish_fire' : 'bearish_fire') : s.on[i] ? 'squeezing' : m > 0 ? 'bullish_momentum' : 'bearish_momentum',
      };
    },
  },
  adx: {
    label: 'ADX / DMI',
    params: { adx_period: 14 },
    need: (p) => p.adx_period * 2 + 1,
    run(ctx, p) {
      const a = adxSeries(ctx.bars, p.adx_period, p.adx_period);
      const i = ctx.bars.length - 1;
      return {
        adx: r2(a.adx[i]),
        adx_prev: r2(a.adx[i - 1]),
        plus_di: r2(a.plus[i]),
        minus_di: r2(a.minus[i]),
        trend_strength: a.adx[i] >= 25 ? 'trending' : a.adx[i] < 20 ? 'ranging' : 'transition',
        signal: a.plus[i] > a.minus[i] ? 'bullish_di' : 'bearish_di',
      };
    },
  },
};

export const INDICATOR_NAMES = Object.keys(INDICATORS);
export const DEFAULT_INDICATORS = ['lss', 'rsi', 'macd', 'bollinger', 'ma', 'supertrend', 'adx'];

const ALIASES = {
  sniper: 'lss', 'lss-sniper': 'lss', lss_sniper: 'lss',
  bb: 'bollinger', bbands: 'bollinger', boll: 'bollinger', bollinger_bands: 'bollinger',
  ema: 'ma', sma: 'ma', mas: 'ma', ma_set: 'ma', moving_average: 'ma', moving_averages: 'ma',
  st: 'supertrend', stoch: 'stochastic',
  ichi: 'ichimoku', cloud: 'ichimoku',
  pivot: 'pivots', pivot_points: 'pivots', pp: 'pivots',
  ttm: 'squeeze', ttm_squeeze: 'squeeze', squeeze_momentum: 'squeeze',
  dmi: 'adx',
};

/** 由登錄表產生 compute_indicators 的 params JSON Schema（flat、全部有明確型別，OpenAI / Anthropic / Gemini 皆相容） */
export function indicatorParamsSchema() {
  const props = {};
  for (const [name, def] of Object.entries(INDICATORS)) {
    for (const [k, v] of Object.entries(def.params || {})) {
      if (props[k]) continue;
      props[k] = Array.isArray(v)
        ? { type: 'array', items: { type: 'integer' }, description: `${name}：預設 [${v.join(', ')}]` }
        : { type: 'number', description: `${name}：預設 ${v}` };
    }
  }
  return props;
}

// ───────────────────────── 總入口 ─────────────────────────

/** 輸出上限（字元）：工具結果必須 < 3000 */
export const INDICATOR_RESULT_BUDGET = 2800;

function fitBudget(out, budget) {
  const size = () => JSON.stringify(out).length;
  if (size() <= budget) return out;
  for (const r of Object.values(out.results)) if (r && typeof r === 'object') delete r.detail;
  if (size() <= budget) return out;
  const names = Object.keys(out.results);
  const omitted = [];
  while (names.length > 1 && size() > budget) {
    const n = names.pop();
    delete out.results[n];
    omitted.push(n);
    out.omitted = omitted;
  }
  if (omitted.length) out.notes.push(`output trimmed; omitted: ${omitted.join(',')} (request them in a separate call)`);
  return out;
}

/**
 * @param {Array} rawBars 由舊到新
 * @param {{names?:string[], params?:object, offsetMin?:number}} opts
 */
export function computeIndicators(rawBars, opts = {}) {
  const bars = (Array.isArray(rawBars) ? rawBars : []).filter(
    (b) => b && [b.time, b.open, b.high, b.low, b.close].every(isNum)
  );
  if (bars.length < 2) return { error: 'not enough bars (need >= 2)' };
  const params = opts.params && typeof opts.params === 'object' ? opts.params : {};

  let names = Array.isArray(opts.names) ? opts.names : typeof opts.names === 'string' ? [opts.names] : [];
  names = names.map((n) => String(n).trim().toLowerCase());
  if (names.includes('all')) names = INDICATOR_NAMES.slice();
  if (!names.length) names = DEFAULT_INDICATORS.slice();
  const resolved = [];
  const unknown = [];
  for (const n of names) {
    const k = INDICATORS[n] ? n : ALIASES[n];
    if (!k) unknown.push(n);
    else if (!resolved.includes(k)) resolved.push(k);
  }

  const intraday = isIntradayBars(bars);
  const offsetMin = pNum(params, 'session_offset_minutes', 0, -1440, 1440);
  const notes = [];
  let dailyCache = null;
  const ctx = {
    bars,
    closes: bars.map((b) => b.close),
    intraday,
    offsetMin,
    notes,
    daily() {
      if (dailyCache) return dailyCache;
      if (intraday) {
        const a = aggregateSessions(bars, offsetMin);
        dailyCache = {
          days: a.sessions,
          note: `intraday chart: ${bars.length} bars aggregated into ${a.sessions.length} sessions by UTC date${offsetMin ? ` (offset ${offsetMin}m)` : ''}${a.droppedPartial ? ', first partial session dropped' : ''}; last session may be unfinished. For exact daily values switch chart to 1D`,
        };
      } else {
        dailyCache = { days: bars, note: medianSpacing(bars) >= 5 * 86400 ? 'chart is weekly or higher: each bar treated as one session' : '' };
      }
      return dailyCache;
    },
  };

  const results = {};
  for (const name of resolved) {
    const def = INDICATORS[name];
    const p = {};
    for (const [k, dv] of Object.entries(def.params || {})) {
      if (k === 'session_offset_minutes') continue; // 全域處理
      if (Array.isArray(dv)) p[k] = Array.isArray(params[k]) ? params[k] : dv;
      else if (k.endsWith('_mult')) p[k] = pNum(params, k, dv, 0.1, 20);
      else p[k] = pInt(params, k, dv, 1, 1000);
    }
    const need = def.need(p);
    if (name !== 'lss' && name !== 'pivots' && bars.length < need) {
      results[name] = { error: `need >= ${need} bars (have ${bars.length})` };
      continue;
    }
    try {
      results[name] = def.run(ctx, p);
    } catch (e) {
      results[name] = { error: String(e?.message || e) };
    }
  }

  const last = lastOf(bars);
  const out = {
    bars: bars.length,
    last_bar: isoTime(last.time),
    close: rp(last.close),
    bar_spacing_s: medianSpacing(bars),
    results,
    notes,
  };
  if (opts.interval) out.interval = String(opts.interval);
  if (unknown.length) {
    out.unknown = unknown;
    notes.push(`unknown names; valid: ${INDICATOR_NAMES.join(',')}`);
  }
  return fitBudget(out, INDICATOR_RESULT_BUDGET);
}
