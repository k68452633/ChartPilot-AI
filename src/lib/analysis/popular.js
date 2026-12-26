/**
 * 熱門 TradingView 社群指標（自行依通用公式實作，未複製任何授權腳本程式碼）：
 * UT Bot、WaveTrend、Chandelier Exit、Hull MA、Squeeze Momentum（LazyBear 變體）、
 * Nadaraya-Watson 包絡線（非重繪的端點版）、支撐/壓力通道、自動趨勢線（含突破）、ICT 殺戮區（Killzones）。
 * 無任何相依套件、不使用 DOM / chrome API。
 * K 線格式：[{ time(unix 秒), open, high, low, close, volume }]，由舊到新
 * （已對照 src/content/page-bridge.js readOhlcvBarsSync：time 經 normUnixSec 轉為秒、由舊到新、最多 500 根）。
 *
 * 非重繪保證：每個訊號只用「該 K 線（含）以前」的資料計算；樞紐（pivot）訊號在樞紐確認之後才出現。
 * 最後一根 K 線若尚未收盤，其訊號仍可能改變；工具輸出的 `ago: 0` 即代表最後一根。
 */

// ---------- 共用小工具 ----------

/** 依價格大小決定小數位數（>=1000: 2、>=10: 3、>=1: 4、其餘 6）。 */
export function roundPrice(v) {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  const d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 6;
  return Number(v.toFixed(d));
}

export function round(v, digits = 2) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** 過濾含非數值的 K 線（volume 缺失視為 0），並依時間由舊到新排序、去除重複時間。 */
export function cleanBars(bars) {
  if (!Array.isArray(bars)) return [];
  const out = [];
  for (const b of bars) {
    if (!b) continue;
    const time = Number(b.time);
    const open = Number(b.open);
    const high = Number(b.high);
    const low = Number(b.low);
    const close = Number(b.close);
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    out.push({ time, open, high, low, close, volume: Number.isFinite(Number(b.volume)) ? Number(b.volume) : 0 });
  }
  out.sort((a, b) => a.time - b.time);
  const dedup = [];
  for (const b of out) {
    if (dedup.length && dedup[dedup.length - 1].time === b.time) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  return dedup;
}

// ---------- 序列函式（輸出與輸入等長，資料不足處為 null） ----------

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

/** 指數型平滑：以前 n 個連續有效值的平均作種子，之後 prev + alpha * (v - prev)。 */
function smoothed(values, n, alpha) {
  const out = new Array(values.length).fill(null);
  let cnt = 0;
  let sum = 0;
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v)) { cnt = 0; sum = 0; prev = null; continue; }
    if (prev == null) {
      cnt++;
      sum += v;
      if (cnt === n) { prev = sum / n; out[i] = prev; }
    } else {
      prev = alpha * v + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

export const ema = (values, n) => smoothed(values, n, 2 / (n + 1));
export const rma = (values, n) => smoothed(values, n, 1 / n);

/** 加權移動平均（最新一根權重 n）。 */
export function wma(values, n) {
  const out = new Array(values.length).fill(null);
  const den = (n * (n + 1)) / 2;
  for (let i = n - 1; i < values.length; i++) {
    let s = 0;
    let ok = true;
    for (let k = 1; k <= n; k++) {
      const v = values[i - n + k];
      if (!isNum(v)) { ok = false; break; }
      s += k * v;
    }
    if (ok) out[i] = s / den;
  }
  return out;
}

/** 母體標準差（與 Pine ta.stdev 相同）。 */
export function stdev(values, n) {
  const m = sma(values, n);
  const out = new Array(values.length).fill(null);
  for (let i = 0; i < values.length; i++) {
    if (m[i] == null) continue;
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += (values[j] - m[i]) ** 2;
    out[i] = Math.sqrt(s / n);
  }
  return out;
}

export function highest(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let m = -Infinity;
    for (let j = i - n + 1; j <= i; j++) if (values[j] > m) m = values[j];
    out[i] = m;
  }
  return out;
}

export function lowest(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let m = Infinity;
    for (let j = i - n + 1; j <= i; j++) if (values[j] < m) m = values[j];
    out[i] = m;
  }
  return out;
}

/** 最小平方線性回歸在視窗終點的值（等同 Pine linreg(src, n, 0)）。 */
export function linreg(values, n) {
  const out = new Array(values.length).fill(null);
  const sx = (n * (n - 1)) / 2;
  const sxx = ((n - 1) * n * (2 * n - 1)) / 6;
  const den = n * sxx - sx * sx;
  for (let i = n - 1; i < values.length; i++) {
    let sy = 0;
    let sxy = 0;
    let ok = true;
    for (let x = 0; x < n; x++) {
      const y = values[i - n + 1 + x];
      if (!isNum(y)) { ok = false; break; }
      sy += y;
      sxy += x * y;
    }
    if (!ok) continue;
    const slope = den === 0 ? 0 : (n * sxy - sx * sy) / den;
    const intercept = (sy - slope * sx) / n;
    out[i] = intercept + slope * (n - 1);
  }
  return out;
}

/** True Range；第一根為 high - low。 */
export function trueRange(bars) {
  return bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
}

/** Wilder ATR（TR 的 RMA，SMA 種子）。 */
export const atrSeries = (bars, n = 14) => rma(trueRange(bars), n);

/** 樞紐高點：high 嚴格高於左側 left 根、不低於右側 right 根（同價取最左）。 */
export function isPivotHigh(bars, p, left, right) {
  if (p - left < 0 || p + right >= bars.length) return false;
  const h = bars[p].high;
  for (let j = p - left; j < p; j++) if (bars[j].high >= h) return false;
  for (let j = p + 1; j <= p + right; j++) if (bars[j].high > h) return false;
  return true;
}

export function isPivotLow(bars, p, left, right) {
  if (p - left < 0 || p + right >= bars.length) return false;
  const l = bars[p].low;
  for (let j = p - left; j < p; j++) if (bars[j].low <= l) return false;
  for (let j = p + 1; j <= p + right; j++) if (bars[j].low < l) return false;
  return true;
}

export function findPivots(bars, left, right) {
  const highs = [];
  const lows = [];
  for (let p = left; p + right < bars.length; p++) {
    if (isPivotHigh(bars, p, left, right)) highs.push({ index: p, time: bars[p].time, price: bars[p].high });
    if (isPivotLow(bars, p, left, right)) lows.push({ index: p, time: bars[p].time, price: bars[p].low });
  }
  return { highs, lows };
}

// ---------- 1. UT Bot（ATR 追蹤停損） ----------

/**
 * 追蹤停損 = 收盤 -/+ a * ATR(c)，只朝有利方向移動；收盤上穿停損 = buy，下穿 = sell。
 * 回傳 { stop[], dir[](1 多 / -1 空 / null), signals:[{index,time,type,price,stop}] }。
 */
export function utBot(bars, { a = 1, c = 10 } = {}) {
  const n = bars.length;
  const atr = atrSeries(bars, c);
  const stop = new Array(n).fill(null);
  const dir = new Array(n).fill(null);
  const signals = [];
  let prevStop = null;
  for (let i = 0; i < n; i++) {
    if (atr[i] == null) continue;
    const src = bars[i].close;
    const nLoss = a * atr[i];
    let s;
    if (prevStop == null) {
      s = src - nLoss;
    } else {
      const pc = bars[i - 1].close;
      if (src > prevStop && pc > prevStop) s = Math.max(prevStop, src - nLoss);
      else if (src < prevStop && pc < prevStop) s = Math.min(prevStop, src + nLoss);
      else if (src > prevStop) s = src - nLoss;
      else s = src + nLoss;
      if (src > s && pc <= prevStop) signals.push({ index: i, time: bars[i].time, type: 'buy', price: src, stop: s });
      else if (src < s && pc >= prevStop) signals.push({ index: i, time: bars[i].time, type: 'sell', price: src, stop: s });
    }
    stop[i] = s;
    dir[i] = src > s ? 1 : src < s ? -1 : (dir[i - 1] ?? 1);
    prevStop = s;
  }
  return { stop, dir, signals };
}

// ---------- 2. WaveTrend ----------

/**
 * ap = hlc3；esa = EMA(ap, n1)；d = EMA(|ap-esa|, n1)；ci = (ap-esa)/(0.015*d)；wt1 = EMA(ci, n2)；wt2 = SMA(wt1, sig)。
 * 訊號：wt1 與 wt2 交叉；交叉時 wt2 位於超賣區（<= -os）記為 buy_os，位於超買區（>= ob）記為 sell_ob，其餘為一般交叉。
 */
export function waveTrend(bars, { n1 = 10, n2 = 21, sig = 4, ob = 60, os = 53 } = {}) {
  const ap = bars.map((b) => (b.high + b.low + b.close) / 3);
  const esa = ema(ap, n1);
  const dev = ap.map((v, i) => (esa[i] == null ? null : Math.abs(v - esa[i])));
  const d = ema(dev, n1);
  const ci = ap.map((v, i) => {
    if (esa[i] == null || d[i] == null) return null;
    return d[i] === 0 ? 0 : (v - esa[i]) / (0.015 * d[i]);
  });
  const wt1 = ema(ci, n2);
  const wt2 = sma(wt1, sig);
  const signals = [];
  for (let i = 1; i < bars.length; i++) {
    if (wt2[i] == null || wt2[i - 1] == null) continue;
    const up = wt1[i - 1] <= wt2[i - 1] && wt1[i] > wt2[i];
    const dn = wt1[i - 1] >= wt2[i - 1] && wt1[i] < wt2[i];
    if (!up && !dn) continue;
    let type = up ? 'bull_cross' : 'bear_cross';
    if (up && wt2[i] <= -os) type = 'buy_os';
    if (dn && wt2[i] >= ob) type = 'sell_ob';
    signals.push({ index: i, time: bars[i].time, type, wt1: wt1[i], wt2: wt2[i] });
  }
  return { wt1, wt2, signals };
}

// ---------- 3. Chandelier Exit ----------

/**
 * 多單停損 = HH(period) - mult*ATR；空單停損 = LL(period) + mult*ATR；兩者只朝有利方向棘輪式移動。
 * dir：收盤高於前一根空單停損 → 1；低於前一根多單停損 → -1；否則沿用。方向翻轉 = 訊號。
 */
export function chandelierExit(bars, { period = 22, mult = 3 } = {}) {
  const n = bars.length;
  const atr = atrSeries(bars, period);
  const hh = highest(bars.map((b) => b.high), period);
  const ll = lowest(bars.map((b) => b.low), period);
  const longStop = new Array(n).fill(null);
  const shortStop = new Array(n).fill(null);
  const dir = new Array(n).fill(null);
  const signals = [];
  for (let i = 0; i < n; i++) {
    if (atr[i] == null || hh[i] == null) continue;
    let ls = hh[i] - mult * atr[i];
    let ss = ll[i] + mult * atr[i];
    const pls = longStop[i - 1];
    const pss = shortStop[i - 1];
    let d = 1;
    if (pls != null) {
      if (bars[i - 1].close > pls) ls = Math.max(ls, pls);
      if (bars[i - 1].close < pss) ss = Math.min(ss, pss);
      d = bars[i].close > pss ? 1 : bars[i].close < pls ? -1 : dir[i - 1];
      if (d !== dir[i - 1]) {
        signals.push({ index: i, time: bars[i].time, type: d === 1 ? 'buy' : 'sell', price: bars[i].close, stop: d === 1 ? ls : ss });
      }
    }
    longStop[i] = ls;
    shortStop[i] = ss;
    dir[i] = d;
  }
  return { longStop, shortStop, dir, signals };
}

// ---------- 4. Hull MA ----------

/** HMA(n) = WMA(2*WMA(close, floor(n/2)) - WMA(close, n), round(sqrt(n)))。 */
export function hullSeries(values, n = 55) {
  const half = Math.max(1, Math.floor(n / 2));
  const sq = Math.max(1, Math.round(Math.sqrt(n)));
  const w1 = wma(values, half);
  const w2 = wma(values, n);
  const diff = values.map((_, i) => (w1[i] == null || w2[i] == null ? null : 2 * w1[i] - w2[i]));
  return wma(diff, sq);
}

/** 斜率 = hull[i] - hull[i-2]；斜率正負號翻轉 = 轉折訊號（turn_up / turn_down）。 */
export function hullMa(bars, { n = 55 } = {}) {
  const hull = hullSeries(bars.map((b) => b.close), n);
  const slope = hull.map((v, i) => (i >= 2 && v != null && hull[i - 2] != null ? v - hull[i - 2] : null));
  const dir = new Array(bars.length).fill(null);
  const signals = [];
  let prev = 0;
  for (let i = 0; i < bars.length; i++) {
    if (slope[i] == null) continue;
    const d = slope[i] > 0 ? 1 : slope[i] < 0 ? -1 : prev;
    if (prev !== 0 && d !== prev) {
      signals.push({ index: i, time: bars[i].time, type: d === 1 ? 'turn_up' : 'turn_down', price: bars[i].close, hull: hull[i] });
    }
    dir[i] = d;
    prev = d;
  }
  return { hull, slope, dir, signals };
}

// ---------- 5. Squeeze Momentum（LazyBear 變體） ----------

/**
 * 布林帶（SMA, 母體標準差 * bbMult）完全落在 Keltner 通道（SMA ± SMA(TR) * kcMult）內 = squeeze on；
 * 布林帶完全包住 Keltner = squeeze off；其餘 = none。
 * 動能 val = linreg(close - avg(avg(HH(len), LL(len)), SMA(close, len)), len)。
 * 訊號：squeeze_release（前一根 on、這一根不再 on，type 帶動能方向）、mom_cross_up / mom_cross_down（動能穿越 0）。
 */
export function squeezeMomentum(bars, { len = 20, bbMult = 2, kcMult = 1.5 } = {}) {
  const n = bars.length;
  const close = bars.map((b) => b.close);
  const basis = sma(close, len);
  const sd = stdev(close, len);
  const rangeMa = sma(trueRange(bars), len);
  const hh = highest(bars.map((b) => b.high), len);
  const ll = lowest(bars.map((b) => b.low), len);
  const src = close.map((c, i) => (hh[i] == null || basis[i] == null ? null : c - ((hh[i] + ll[i]) / 2 + basis[i]) / 2));
  const val = linreg(src, len);
  const state = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (basis[i] == null || rangeMa[i] == null) continue;
    const dev = bbMult * sd[i];
    const upBB = basis[i] + dev;
    const loBB = basis[i] - dev;
    const upKC = basis[i] + rangeMa[i] * kcMult;
    const loKC = basis[i] - rangeMa[i] * kcMult;
    state[i] = loBB > loKC && upBB < upKC ? 'on' : loBB < loKC && upBB > upKC ? 'off' : 'none';
  }
  const signals = [];
  for (let i = 1; i < n; i++) {
    if (state[i] == null || state[i - 1] == null || val[i] == null) continue;
    if (state[i - 1] === 'on' && state[i] !== 'on') {
      signals.push({ index: i, time: bars[i].time, type: val[i] >= 0 ? 'release_bull' : 'release_bear', val: val[i] });
    }
    if (val[i - 1] != null) {
      if (val[i - 1] <= 0 && val[i] > 0) signals.push({ index: i, time: bars[i].time, type: 'mom_cross_up', val: val[i] });
      else if (val[i - 1] >= 0 && val[i] < 0) signals.push({ index: i, time: bars[i].time, type: 'mom_cross_down', val: val[i] });
    }
  }
  return { val, state, signals };
}

// ---------- 6. Nadaraya-Watson 包絡線（非重繪端點版） ----------

export const NW_MIN_SAMPLES = 30;

/**
 * 端點（單邊）高斯核迴歸：yhat[i] = Σ_{k=0..K} w(k)*close[i-k] / Σ w(k)，w(k) = exp(-k²/(2h²))，K = ceil(6h)。
 * 只用第 i 根以前的資料 → 不重繪（雙邊核的版本會隨新 K 線改寫過去，本實作刻意不用）。
 * 通道 = yhat ± mult * SMA(|close - yhat|, win)。訊號：收盤上穿上軌 / 下穿下軌。
 */
export function nadarayaWatson(bars, { h = 8, mult = 3, win = 200 } = {}) {
  const n = bars.length;
  const K = Math.min(Math.ceil(6 * h), n); // 權重在 n 之後永遠用不到，避免巨大 h 配置超大陣列
  const w = [];
  for (let k = 0; k <= K; k++) w.push(Math.exp(-(k * k) / (2 * h * h)));
  const close = bars.map((b) => b.close);
  const yhat = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    let num = 0;
    let den = 0;
    for (let k = 0; k <= K && i - k >= 0; k++) {
      num += w[k] * close[i - k];
      den += w[k];
    }
    yhat[i] = num / den;
  }
  // 平均絕對誤差：視窗為最近 win 根（資料不足時用已有的根數，至少 30 根才輸出），只用第 i 根以前的資料。
  const absErr = close.map((c, i) => Math.abs(c - yhat[i]));
  const mae = new Array(n).fill(null);
  for (let i = NW_MIN_SAMPLES - 1; i < n; i++) {
    const from = Math.max(0, i - win + 1);
    let s = 0;
    for (let j = from; j <= i; j++) s += absErr[j];
    mae[i] = s / (i - from + 1);
  }
  const upper = yhat.map((y, i) => (mae[i] == null ? null : y + mult * mae[i]));
  const lower = yhat.map((y, i) => (mae[i] == null ? null : y - mult * mae[i]));
  const signals = [];
  for (let i = 1; i < n; i++) {
    if (upper[i] == null || upper[i - 1] == null) continue;
    if (mae[i] <= 1e-9 * Math.max(1, Math.abs(close[i]))) continue; // 完全無波動（平盤）時不報訊號，避免浮點誤差造成假穿越
    if (close[i - 1] <= upper[i - 1] && close[i] > upper[i]) signals.push({ index: i, time: bars[i].time, type: 'cross_above_upper', price: close[i], level: upper[i] });
    else if (close[i - 1] >= lower[i - 1] && close[i] < lower[i]) signals.push({ index: i, time: bars[i].time, type: 'cross_below_lower', price: close[i], level: lower[i] });
  }
  return { mid: yhat, upper, lower, win, signals };
}

// ---------- 7. 支撐/壓力通道（樞紐群集） ----------

/**
 * 以 period 根左右確認的樞紐（高點與低點一起算）為基礎：
 * 每個樞紐往外吸收其他樞紐，只要整體寬度 <= 近 loopback 根高低範圍的 widthPct%；
 * 強度 score = 樞紐數 * 20 + 觸及根數（high 或 low 落在通道內的 K 線數）。
 * 依 score 由高到低挑選互不重疊的通道，最多 maxChannels 個，回傳依價格由低到高排序。
 */
export function srChannels(bars, { period = 10, widthPct = 5, loopback = 300, minPivots = 2, maxChannels = 6 } = {}) {
  const n = bars.length;
  if (n < 2 * period + 2) return [];
  const start = Math.max(0, n - loopback);
  const win = bars.slice(start);
  let hi = -Infinity;
  let lo = Infinity;
  for (const b of win) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
  }
  const maxW = ((hi - lo) * widthPct) / 100;
  const { highs, lows } = findPivots(bars, period, period);
  const pv = [...highs, ...lows].filter((p) => p.index >= start).sort((a, b) => a.index - b.index || a.price - b.price);
  const cands = [];
  for (const p of pv) {
    let cl = p.price;
    let ch = p.price;
    let cnt = 1;
    for (const q of pv) {
      if (q === p) continue;
      const nl = Math.min(cl, q.price);
      const nh = Math.max(ch, q.price);
      if (nh - nl <= maxW) { cl = nl; ch = nh; cnt++; }
    }
    if (cnt < minPivots) continue;
    let touches = 0;
    for (const b of win) if ((b.high >= cl && b.high <= ch) || (b.low >= cl && b.low <= ch)) touches++;
    cands.push({ bottom: cl, top: ch, pivots: cnt, touches, score: cnt * 20 + touches });
  }
  cands.sort((a, b) => b.score - a.score || b.pivots - a.pivots || a.bottom - b.bottom);
  const picked = [];
  for (const c of cands) {
    if (picked.length >= maxChannels) break;
    if (picked.some((x) => c.bottom <= x.top && c.top >= x.bottom)) continue;
    picked.push(c);
  }
  return picked.sort((a, b) => a.bottom - b.bottom);
}

/**
 * 通道突破訊號（因果式）：第 k 根的訊號只用 bars[0..k-1] 算出的通道，再看第 k 根收盤是否穿越。
 * fromIndex 為絕對索引（不是相對最後一根），因此前綴資料的訊號與完整資料一致。
 */
export function srSignals(bars, opts = {}, fromIndex = 0) {
  const signals = [];
  const period = opts.period ?? 10;
  for (let k = Math.max(1, fromIndex, 2 * period + 2); k < bars.length; k++) {
    const chans = srChannels(bars.slice(0, k), opts);
    const pc = bars[k - 1].close;
    const c = bars[k].close;
    for (const ch of chans) {
      if (pc <= ch.top && c > ch.top) signals.push({ index: k, time: bars[k].time, type: 'break_up', level: ch.top, strength: ch.score });
      else if (pc >= ch.bottom && c < ch.bottom) signals.push({ index: k, time: bars[k].time, type: 'break_down', level: ch.bottom, strength: ch.score });
    }
  }
  return signals;
}

// ---------- 8. 自動趨勢線（含突破） ----------

/**
 * 樞紐（左右各 length 根）確認後建立趨勢線：壓力線從樞紐高點出發每根下降 slope、支撐線從樞紐低點每根上升 slope，
 * slope = mult * ATR(length)（取確認那根的值）/ length。新樞紐出現即取代舊線。
 * 突破：確認後的第一根起，收盤高於壓力線 = break_up、低於支撐線 = break_down（每條線只報一次）。
 * 全程因果式，不重繪。
 */
export function trendlines(bars, { length = 14, mult = 1 } = {}) {
  const n = bars.length;
  const atr = atrSeries(bars, length);
  let upper = null;
  let lower = null;
  const signals = [];
  for (let i = 0; i < n; i++) {
    if (upper && !upper.broken) {
      const v = upper.price - upper.slope * (i - upper.index);
      if (bars[i].close > v) {
        upper.broken = true;
        upper.brokenTime = bars[i].time;
        signals.push({ index: i, time: bars[i].time, type: 'break_up', price: bars[i].close, level: v });
      }
    }
    if (lower && !lower.broken) {
      const v = lower.price + lower.slope * (i - lower.index);
      if (bars[i].close < v) {
        lower.broken = true;
        lower.brokenTime = bars[i].time;
        signals.push({ index: i, time: bars[i].time, type: 'break_down', price: bars[i].close, level: v });
      }
    }
    const p = i - length;
    if (p >= length && atr[i] != null) {
      if (isPivotHigh(bars, p, length, length)) upper = { index: p, time: bars[p].time, price: bars[p].high, slope: (mult * atr[i]) / length, broken: false };
      if (isPivotLow(bars, p, length, length)) lower = { index: p, time: bars[p].time, price: bars[p].low, slope: (mult * atr[i]) / length, broken: false };
    }
  }
  return { upper, lower, signals };
}

// ---------- 9. ICT 殺戮區（Killzones，紐約時間，Intl 處理夏令時間） ----------

/** 時段以紐約當地時間表示（分鐘數）。Asia 20:00-24:00（歸屬於開始那一天）、London 02:00-05:00、NY AM 09:30-11:00、NY PM 13:30-16:00。 */
export const KILLZONES = [
  { id: 'asia', label: 'Asia', startMin: 20 * 60, endMin: 24 * 60 },
  { id: 'london', label: 'London', startMin: 2 * 60, endMin: 5 * 60 },
  { id: 'ny_am', label: 'NY AM', startMin: 9 * 60 + 30, endMin: 11 * 60 },
  { id: 'ny_pm', label: 'NY PM', startMin: 13 * 60 + 30, endMin: 16 * 60 },
];

let nyFormatter = null;

/** unix 秒 → 紐約當地時間（含夏令時間）。 */
export function nyParts(timeSec) {
  if (!nyFormatter) {
    nyFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  const o = {};
  for (const p of nyFormatter.formatToParts(new Date(timeSec * 1000))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  const pad = (x) => String(x).padStart(2, '0');
  return {
    date: `${o.year}-${pad(o.month)}-${pad(o.day)}`,
    hour: o.hour,
    minute: o.minute,
    minOfDay: o.hour * 60 + o.minute,
    time: `${pad(o.hour)}:${pad(o.minute)}`,
  };
}

/** 一根（開盤時間 timeSec、長度 durSec）的 K 線所屬殺戮區；沒有則回傳 null。 */
export function classifyKillzone(timeSec, durSec = 0) {
  const p = nyParts(timeSec);
  const durMin = Math.max(0, durSec) / 60;
  const m = p.minOfDay;
  for (const z of KILLZONES) {
    const hit = durMin > 0 ? m < z.endMin && m + durMin > z.startMin : m >= z.startMin && m < z.endMin;
    if (hit) return { zone: z.id, date: p.date, nyTime: p.time };
  }
  return null;
}

/** 以時間差的眾數估計 K 線週期（秒）。 */
export function barSeconds(bars) {
  const counts = new Map();
  for (let i = 1; i < bars.length; i++) {
    const d = bars[i].time - bars[i - 1].time;
    if (d > 0) counts.set(d, (counts.get(d) || 0) + 1);
  }
  let best = 0;
  let bc = 0;
  for (const [d, c] of counts) if (c > bc || (c === bc && d < best)) { best = d; bc = c; }
  return best;
}

/**
 * 逐殺戮區統計高低點：回傳 { sessions:[{date,zone,start,high,low,highTime,lowTime,bars,open}] (時間順序), sweeps:[...], barSec }。
 * sweeps：每個時段相對「前一個時段」是否掃過其高/低（time = 第一根突破的 K 線，訊號只用到該根為止的資料）。
 */
export function killzoneSessions(bars) {
  const barSec = barSeconds(bars);
  const map = new Map();
  const list = [];
  const lastTime = bars.length ? bars[bars.length - 1].time : null;
  let lastKey = null;
  for (const b of bars) {
    const z = classifyKillzone(b.time, barSec);
    if (!z) continue;
    const key = `${z.date}|${z.zone}`;
    let s = map.get(key);
    if (!s) {
      s = { date: z.date, zone: z.zone, start: b.time, high: b.high, low: b.low, highTime: b.time, lowTime: b.time, bars: 0, open: false, members: [] };
      map.set(key, s);
      list.push(s);
    }
    if (b.high > s.high) { s.high = b.high; s.highTime = b.time; }
    if (b.low < s.low) { s.low = b.low; s.lowTime = b.time; }
    s.bars++;
    s.members.push(b);
    if (b.time === lastTime) lastKey = key;
  }
  if (lastKey) map.get(lastKey).open = true;
  list.sort((a, b) => a.start - b.start);
  const sweeps = [];
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    const cur = list[i];
    const hiBar = cur.members.find((b) => b.high > prev.high);
    const loBar = cur.members.find((b) => b.low < prev.low);
    if (hiBar) sweeps.push({ time: hiBar.time, type: 'sweep_high', zone: cur.zone, date: cur.date, of: prev.zone, level: prev.high });
    if (loBar) sweeps.push({ time: loBar.time, type: 'sweep_low', zone: cur.zone, date: cur.date, of: prev.zone, level: prev.low });
  }
  sweeps.sort((a, b) => a.time - b.time);
  for (const s of list) delete s.members;
  return { sessions: list, sweeps, barSec };
}

// ---------- 工具層：參數、格式化、預算 ----------

export const INDICATOR_IDS = ['ut_bot', 'wavetrend', 'chandelier', 'hull', 'squeeze', 'nw_envelope', 'sr_channels', 'trendlines', 'killzones'];

const ALIASES = {
  ut: 'ut_bot', utbot: 'ut_bot', ut_bot: 'ut_bot', 'ut bot': 'ut_bot',
  wt: 'wavetrend', wavetrend: 'wavetrend', wave_trend: 'wavetrend',
  ce: 'chandelier', chandelier: 'chandelier', chandelier_exit: 'chandelier',
  hull: 'hull', hma: 'hull', hull_ma: 'hull', hull_suite: 'hull',
  squeeze: 'squeeze', sqz: 'squeeze', squeeze_momentum: 'squeeze', lazybear: 'squeeze',
  nw: 'nw_envelope', nadaraya: 'nw_envelope', nadaraya_watson: 'nw_envelope', nw_envelope: 'nw_envelope',
  sr: 'sr_channels', sr_channels: 'sr_channels', support_resistance: 'sr_channels',
  trendline: 'trendlines', trendlines: 'trendlines', trendlines_with_breaks: 'trendlines', auto_trendlines: 'trendlines',
  ict: 'killzones', killzone: 'killzones', killzones: 'killzones', ict_killzones: 'killzones',
};

export function normalizeNames(names) {
  const picked = [];
  const unknown = [];
  const list = Array.isArray(names) && names.length ? names : INDICATOR_IDS;
  for (const raw of list) {
    const k = String(raw).trim().toLowerCase().replace(/[-\s]+/g, '_');
    const id = ALIASES[k] || ALIASES[String(raw).trim().toLowerCase()];
    if (!id) { unknown.push(String(raw)); continue; }
    if (!picked.includes(id)) picked.push(id);
  }
  return { picked, unknown };
}

const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);

/** 各指標所需的最少 K 線數。 */
export function minBars(id, p = {}) {
  switch (id) {
    case 'ut_bot': return num(p.c, 10) + 2;
    case 'wavetrend': return num(p.n1, 10) * 2 + num(p.n2, 21) + 4;
    case 'chandelier': return num(p.period, 22) + 2;
    case 'hull': return num(p.n, 55) + Math.round(Math.sqrt(num(p.n, 55))) + 3;
    case 'squeeze': return num(p.len, 20) * 2;
    case 'nw_envelope': return NW_MIN_SAMPLES;
    case 'sr_channels': return 2 * num(p.period, 10) + 5;
    case 'trendlines': return 2 * num(p.length, 14) + 2;
    case 'killzones': return 10;
    default: return 1;
  }
}

function sigOut(list, k, n, map) {
  return list.slice(-k).map((s) => ({ time: s.time, ago: n - 1 - s.index, ...map(s) }));
}

const lastOf = (arr) => arr[arr.length - 1];

/** 單一指標 → 緊湊輸出。detail：每個指標最多附幾筆最近訊號（killzones 另含 >=2 時帶高低點時間）。 */
export function computeOne(id, bars, params = {}, detail = 3) {
  const n = bars.length;
  const need = minBars(id, params);
  if (n < need) return { error: 'K 線不足', need, have: n };
  const close = lastOf(bars).close;
  const p = params || {};
  switch (id) {
    case 'ut_bot': {
      const r = utBot(bars, { a: num(p.a, 1), c: num(p.c, 10) });
      return {
        dir: lastOf(r.dir) === 1 ? 'long' : 'short',
        stop: roundPrice(lastOf(r.stop)),
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, price: roundPrice(s.price) })),
      };
    }
    case 'wavetrend': {
      const o = { n1: num(p.n1, 10), n2: num(p.n2, 21) };
      const r = waveTrend(bars, o);
      const w1 = lastOf(r.wt1);
      const w2 = lastOf(r.wt2);
      return {
        wt1: round(w1), wt2: round(w2),
        zone: w2 >= 60 ? 'overbought' : w2 <= -53 ? 'oversold' : 'neutral',
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, wt2: round(s.wt2, 1) })),
      };
    }
    case 'chandelier': {
      const r = chandelierExit(bars, { period: num(p.period, 22), mult: num(p.mult, 3) });
      const d = lastOf(r.dir);
      return {
        dir: d === 1 ? 'long' : 'short',
        stop: roundPrice(d === 1 ? lastOf(r.longStop) : lastOf(r.shortStop)),
        longStop: roundPrice(lastOf(r.longStop)), shortStop: roundPrice(lastOf(r.shortStop)),
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, price: roundPrice(s.price) })),
      };
    }
    case 'hull': {
      const r = hullMa(bars, { n: num(p.n, 55) });
      const h = lastOf(r.hull);
      return {
        hull: roundPrice(h), slope: roundPrice(lastOf(r.slope)),
        dir: lastOf(r.dir) === 1 ? 'up' : 'down',
        priceVsHull: close >= h ? 'above' : 'below',
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, price: roundPrice(s.price) })),
      };
    }
    case 'squeeze': {
      const r = squeezeMomentum(bars, { len: num(p.len, 20), bbMult: num(p.bbMult, 2), kcMult: num(p.kcMult, 1.5) });
      const v = lastOf(r.val);
      const pv = r.val[n - 2];
      let run = 0;
      for (let i = n - 1; i >= 0 && r.state[i] === 'on'; i--) run++;
      return {
        squeeze: lastOf(r.state), barsInSqueeze: run,
        mom: roundPrice(v),
        momState: v >= 0 ? (pv != null && v > pv ? 'bull_rising' : 'bull_fading') : (pv != null && v < pv ? 'bear_falling' : 'bear_fading'),
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, val: roundPrice(s.val) })),
      };
    }
    case 'nw_envelope': {
      const r = nadarayaWatson(bars, { h: num(p.h, 8), mult: num(p.mult, 3), win: num(p.win, 200) });
      const u = lastOf(r.upper);
      const l = lastOf(r.lower);
      return {
        mid: roundPrice(lastOf(r.mid)), upper: roundPrice(u), lower: roundPrice(l),
        position: close > u ? 'above_upper' : close < l ? 'below_lower' : 'inside',
        win: r.win, note: 'endpoint kernel, non-repainting',
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, price: roundPrice(s.price) })),
      };
    }
    case 'sr_channels': {
      const o = { period: num(p.period, 10), widthPct: num(p.widthPct, 5) };
      const chans = srChannels(bars, o);
      const sig = srSignals(bars, o, Math.max(0, n - 30));
      return {
        channels: chans.map((c) => ({
          bottom: roundPrice(c.bottom), top: roundPrice(c.top), strength: c.score, pivots: c.pivots,
          side: close > c.top ? 'support' : close < c.bottom ? 'resistance' : 'inside',
        })),
        signals: sigOut(sig, detail, n, (s) => ({ type: s.type, level: roundPrice(s.level), strength: s.strength })),
      };
    }
    case 'trendlines': {
      const len = num(p.length, 14);
      const r = trendlines(bars, { length: len, mult: num(p.mult, 1) });
      const fmt = (ln, sign) => (ln ? {
        anchorTime: ln.time, anchor: roundPrice(ln.price),
        now: roundPrice(ln.price + sign * ln.slope * (n - 1 - ln.index)),
        slopePerBar: roundPrice(ln.slope * sign), broken: ln.broken,
      } : null);
      return {
        resistance: fmt(r.upper, -1), support: fmt(r.lower, 1),
        signals: sigOut(r.signals, detail, n, (s) => ({ type: s.type, price: roundPrice(s.price) })),
      };
    }
    case 'killzones': {
      const ks = killzoneSessions(bars);
      const warn = [];
      if (ks.barSec >= 86400) return { error: '日線以上週期無法對應殺戮區，請改用 1 小時以下週期' };
      if (ks.barSec > 3600) warn.push('週期大於 1 小時，殺戮區邊界不精確');
      else if (ks.barSec >= 1800) warn.push('週期較粗，殺戮區邊界為近似');
      const dates = [...new Set(ks.sessions.map((s) => s.date))].sort().slice(-3);
      const sessions = ks.sessions.filter((s) => dates.includes(s.date));
      const lastBar = lastOf(bars);
      const now = classifyKillzone(lastBar.time, ks.barSec);
      const sw = ks.sweeps.filter((s) => dates.includes(s.date));
      return {
        nyNow: `${nyParts(lastBar.time).date} ${nyParts(lastBar.time).time}`,
        activeZone: now ? now.zone : null,
        sessions: sessions.map((s) => {
          const o = { d: s.date.slice(5), z: s.zone, hi: roundPrice(s.high), lo: roundPrice(s.low) };
          if (detail >= 2) { o.hiT = s.highTime; o.loT = s.lowTime; }
          if (s.open) o.live = true;
          return o;
        }),
        sweeps: sw.slice(-detail).map((s) => ({ time: s.time, ago: bars.filter((b) => b.time > s.time).length, type: s.type, zone: s.zone, of: s.of, level: roundPrice(s.level) })),
        ...(warn.length ? { warnings: warn } : {}),
      };
    }
    default:
      return { error: '未知指標' };
  }
}

function oneLine(id, r) {
  if (r.error) return `${id} 無法計算`;
  switch (id) {
    case 'ut_bot': return `UT Bot ${r.dir === 'long' ? '偏多' : '偏空'}（停損 ${r.stop}）`;
    case 'wavetrend': return `WaveTrend ${r.wt1}/${r.wt2}（${r.zone === 'overbought' ? '超買' : r.zone === 'oversold' ? '超賣' : '中性'}）`;
    case 'chandelier': return `Chandelier ${r.dir === 'long' ? '多方' : '空方'}（停損 ${r.stop}）`;
    case 'hull': return `Hull ${r.dir === 'up' ? '向上' : '向下'}`;
    case 'squeeze': return `Squeeze ${r.squeeze === 'on' ? '壓縮中' : r.squeeze === 'off' ? '已釋放' : '無壓縮'}，動能 ${r.mom}`;
    case 'nw_envelope': return `NW 包絡 ${r.position === 'above_upper' ? '價在上軌外' : r.position === 'below_lower' ? '價在下軌外' : '價在通道內'}`;
    case 'sr_channels': return `S/R 通道 ${r.channels.length} 個`;
    case 'trendlines': return `趨勢線 壓力${r.resistance ? (r.resistance.broken ? '已突破' : '有效') : '無'}／支撐${r.support ? (r.support.broken ? '已跌破' : '有效') : '無'}`;
    case 'killzones': return `ICT 殺戮區 ${r.activeZone ? `現處 ${r.activeZone}` : '目前不在殺戮區'}`;
    default: return id;
  }
}

export const RESULT_BUDGET = 2900;

/** 純函式：給 bars 與 { names, params }，回傳預算內的結果（供測試，不需 ctx）。 */
export function computePopular(rawBars, opts) {
  const { names, params = {}, symbol, resolution } = opts || {};
  const bars = cleanBars(rawBars);
  const { picked, unknown } = normalizeNames(names);
  const warnings = [];
  if (unknown.length) warnings.push(`未知指標已忽略：${unknown.join(', ')}`);
  if (!picked.length) return { error: '沒有可計算的指標', available: INDICATOR_IDS, warnings };
  if (!bars.length) return { error: '沒有 K 線資料' };
  let out = null;
  for (const detail of [3, 2, 1, 0]) {
    const indicators = {};
    for (const id of picked) {
      try {
        indicators[id] = computeOne(id, bars, (params && params[id]) || {}, detail);
      } catch (e) {
        indicators[id] = { error: String(e && e.message ? e.message : e) };
      }
    }
    out = {
      symbol: symbol || null,
      resolution: resolution || null,
      bars: bars.length,
      lastTime: lastOf(bars).time,
      lastClose: roundPrice(lastOf(bars).close),
      indicators,
      summary: picked.map((id) => oneLine(id, indicators[id])).join('；'),
      ...(warnings.length ? { warnings: [...warnings] } : {}),
    };
    if (JSON.stringify(out).length <= RESULT_BUDGET) return out;
  }
  out.warnings = [...(out.warnings || []), '結果過長，已省略訊號細節；請減少 names 後重試'];
  return out;
}

// ---------- 工具定義與入口 ----------

export const TOOL_DEFS = [
  {
    name: 'compute_popular_indicators',
    description:
      '用程式碼計算熱門 TradingView 社群指標的最新值與近期訊號：UT Bot、WaveTrend、Chandelier Exit、Hull MA、Squeeze Momentum、Nadaraya-Watson 包絡線、支撐壓力通道、自動趨勢線（含突破）、ICT 殺戮區（紐約時段高低點）。當使用者問到這些指標、想找進出場訊號、趨勢轉折、壓縮突破或時段高低點時呼叫；訊號皆附 K 線時間且不重繪。',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: '要計算的指標，可選 ut_bot, wavetrend, chandelier, hull, squeeze, nw_envelope, sr_channels, trendlines, killzones；省略則全算（輸出會較精簡）。',
        },
        count: { type: 'integer', description: '讀取目前圖表最近幾根 K 線（預設 500，最多 500）。' },
        params: {
          type: 'object',
          description: '可選的參數覆寫，以指標名為鍵，例如 {"ut_bot":{"a":2,"c":10},"hull":{"n":55}}。',
        },
      },
      required: [],
    },
  },
];

export async function runTool(name, args, ctx) {
  if (name !== 'compute_popular_indicators') return { error: `未知工具：${name}`, summary: '此模組沒有這個工具。' };
  const a = args || {};
  let bars = Array.isArray(a.bars) ? a.bars : null;
  let info = {};
  if (ctx && typeof ctx.getSymbolInfo === 'function') {
    try { info = (await ctx.getSymbolInfo()) || {}; } catch { info = {}; }
  }
  if (!bars) {
    if (!ctx || typeof ctx.getBars !== 'function') return { error: '缺少 K 線來源', summary: '無法讀取圖表 K 線。' };
    const count = Math.min(Math.max(Math.trunc(Number(a.count)) || 500, 50), 500);
    try {
      bars = await ctx.getBars(count);
    } catch (e) {
      return { error: `讀取 K 線失敗：${e && e.message ? e.message : e}`, summary: '無法讀取圖表 K 線。' };
    }
  }
  return computePopular(bars, { names: a.names, params: a.params, symbol: info.symbol, resolution: info.resolution });
}
