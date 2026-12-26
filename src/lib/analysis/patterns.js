/**
 * 型態偵測純函式模組：K 線形態、圖表型態、RSI/MACD 背離，並整合 regime.js 的市場狀態與成交量分佈。
 * 目的：型態與背離一律由程式計算，AI 不用憑肉眼判斷。無相依套件、不使用 DOM / chrome API。
 * K 線格式：[{ time(unix 秒), open, high, low, close, volume }]，由舊到新（與 page-bridge.js readOhlcvBarsSync 一致，上限 500 根）。
 */
import {
  atrSeries,
  rsiSeries,
  macdSeries,
  cleanBars,
  round,
  roundPrice,
  computeRegime,
  computeVolumeProfile,
} from './regime.js';

export { atrSeries, rsiSeries, macdSeries, computeRegime, computeVolumeProfile };
export { emaSeries, adxSeries, bollingerWidthSeries, percentileRank, buildVolumeBins } from './regime.js';

const MAX_AGE = 60; // 型態最後一個關鍵點距離最新 K 線的上限（根）
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const conf = (x) => round(clamp01(x), 2);

// =====================================================================
// 1. 波段轉折（ATR 過濾的 ZigZag）
// =====================================================================

/**
 * ATR 過濾的轉折點：價格從極值反向移動 >= mult*ATR 才確認一個轉折。
 * 回傳 [{ index, time, price, type:'high'|'low', tentative }]，高低交替；
 * 最後一個尚未被反向走勢確認的極值以 tentative:true 附在尾端。
 */
export function zigzagPivots(bars, mult = 2, period = 14) {
  if (!Array.isArray(bars)) return [];
  const n = bars.length;
  const pivots = [];
  if (n < 3) return pivots;
  const atr = atrSeries(bars, period);
  const firstAtr = atr.find((v) => v !== null && v > 0) ?? 0;
  const thrAt = (i) => {
    const a = atr[i] !== null && atr[i] > 0 ? atr[i] : firstAtr;
    return Math.max(mult * a, Math.abs(bars[i].close) * 1e-7, 1e-12);
  };
  const mk = (index, type) => ({
    index,
    time: bars[index].time,
    price: type === 'high' ? bars[index].high : bars[index].low,
    type,
    tentative: false,
  });
  const argMinLow = (from, to) => {
    let k = from;
    for (let i = from; i <= to; i++) if (bars[i].low < bars[k].low) k = i;
    return k;
  };
  const argMaxHigh = (from, to) => {
    let k = from;
    for (let i = from; i <= to; i++) if (bars[i].high > bars[k].high) k = i;
    return k;
  };
  let dir = 0;
  let hiI = 0;
  let loI = 0;
  let cand = 0;
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const thr = thrAt(i);
    if (dir === 0) {
      if (b.high > bars[hiI].high) hiI = i;
      if (b.low < bars[loI].low) loI = i;
      const canHigh = hiI < i && bars[hiI].high - b.low >= thr;
      const canLow = loI < i && b.high - bars[loI].low >= thr;
      if (canHigh && (!canLow || hiI < loI)) {
        pivots.push({ ...mk(hiI, 'high'), edge: true });
        dir = -1;
        cand = argMinLow(hiI + 1, i);
      } else if (canLow) {
        pivots.push({ ...mk(loI, 'low'), edge: true });
        dir = 1;
        cand = argMaxHigh(loI + 1, i);
      }
    } else if (dir === 1) {
      if (b.high > bars[cand].high) cand = i;
      else if (bars[cand].high - b.low >= thr) {
        pivots.push(mk(cand, 'high'));
        dir = -1;
        cand = argMinLow(cand + 1, i);
      }
    } else {
      if (b.low < bars[cand].low) cand = i;
      else if (b.high - bars[cand].low >= thr) {
        pivots.push(mk(cand, 'low'));
        dir = 1;
        cand = argMaxHigh(cand + 1, i);
      }
    }
  }
  if (dir === 1) pivots.push({ ...mk(cand, 'high'), tentative: true });
  else if (dir === -1) pivots.push({ ...mk(cand, 'low'), tentative: true });
  return pivots;
}

// =====================================================================
// 2. K 線形態
// =====================================================================

function contextTag(bars, first, last, atr, span = 10) {
  const from = Math.max(0, first - span);
  if (first - from < 3) return 'none';
  let pHigh = -Infinity;
  let pLow = Infinity;
  for (let i = from; i < first; i++) {
    if (bars[i].high > pHigh) pHigh = bars[i].high;
    if (bars[i].low < pLow) pLow = bars[i].low;
  }
  let patHigh = -Infinity;
  let patLow = Infinity;
  for (let i = first; i <= last; i++) {
    if (bars[i].high > patHigh) patHigh = bars[i].high;
    if (bars[i].low < patLow) patLow = bars[i].low;
  }
  const tol = 0.25 * atr;
  const atHigh = patHigh >= pHigh - tol;
  const atLow = patLow <= pLow + tol;
  if (atHigh && !atLow) return 'at_swing_high';
  if (atLow && !atHigh) return 'at_swing_low';
  return 'none';
}

const CANDLE_ZH = {
  bullish_engulfing: '看漲吞噬',
  bearish_engulfing: '看跌吞噬',
  hammer: '錘子線',
  hanging_man: '吊人線',
  shooting_star: '流星線',
  inverted_hammer: '倒錘線',
  doji: '十字星',
  morning_star: '晨星',
  evening_star: '夜星',
  inside_bar: '內包線',
  bullish_pin_bar: '看漲 Pin Bar',
  bearish_pin_bar: '看跌 Pin Bar',
};

/**
 * 掃描最近 lookback 根 K 線的單根/多根形態。
 * 形態含：吞噬、錘子/吊人、流星/倒錘、十字星、晨星/夜星、內包線、Pin Bar。
 * context：形態的極端是否位於前 10 根的波段高/低點 (at_swing_high / at_swing_low / none)。
 * 同樣的長下影線形態：位於波段低點→錘子、波段高點→吊人，其餘→ Pin Bar（長上影線同理：流星/倒錘/Pin Bar）。
 */
export function detectCandlePatterns(inputBars, opts = {}) {
  opts = opts || {};
  const bars = cleanBars(inputBars);
  const n = bars.length;
  const lookback = Math.max(1, Math.floor(opts.lookback ?? 20));
  if (n < 16) {
    return { ok: false, error: `K 線不足（需要至少 16 根，目前 ${n} 根）`, patterns: [], warnings: ['K 線不足，無法偵測 K 線形態'] };
  }
  const atr = atrSeries(bars, 14);
  const found = [];
  const start = Math.max(14, n - lookback);
  for (let i = start; i < n; i++) {
    const a = atr[i];
    if (!(a > 0)) continue;
    const cur = bars[i];
    const range = cur.high - cur.low;
    const body = Math.abs(cur.close - cur.open);
    const bodyTop = Math.max(cur.open, cur.close);
    const bodyBot = Math.min(cur.open, cur.close);
    const upper = cur.high - bodyTop;
    const lower = bodyBot - cur.low;
    const add = (pattern, direction, first, extra = {}) => {
      found.push({
        pattern,
        direction,
        time: cur.time,
        barsAgo: n - 1 - i,
        context: contextTag(bars, first, i, a),
        index: i,
        ...extra,
      });
    };

    // --- 單根：長影線 / 十字星 ---
    let wickShape = null;
    if (range >= 0.6 * a) {
      if (lower >= 2 * body && lower >= 0.55 * range && upper <= Math.max(0.5 * body, 0.1 * range)) wickShape = 'lower';
      else if (upper >= 2 * body && upper >= 0.55 * range && lower <= Math.max(0.5 * body, 0.1 * range)) wickShape = 'upper';
    }
    if (wickShape) {
      const ctx = contextTag(bars, i, i, a);
      if (wickShape === 'lower') {
        if (ctx === 'at_swing_low') add('hammer', 'bullish', i);
        else if (ctx === 'at_swing_high') add('hanging_man', 'bearish', i);
        else add('bullish_pin_bar', 'bullish', i);
      } else if (ctx === 'at_swing_high') add('shooting_star', 'bearish', i);
      else if (ctx === 'at_swing_low') add('inverted_hammer', 'bullish', i);
      else add('bearish_pin_bar', 'bearish', i);
    } else if (range >= 0.3 * a && body <= 0.1 * range) {
      add('doji', 'neutral', i);
    }

    // --- 雙根：吞噬、內包 ---
    if (i >= 1) {
      const prev = bars[i - 1];
      const pBody = Math.abs(prev.close - prev.open);
      if (
        prev.close < prev.open &&
        cur.close > cur.open &&
        cur.open <= prev.close &&
        cur.close >= prev.open &&
        body > pBody &&
        body >= 0.3 * a
      ) {
        add('bullish_engulfing', 'bullish', i - 1);
      } else if (
        prev.close > prev.open &&
        cur.close < cur.open &&
        cur.open >= prev.close &&
        cur.close <= prev.open &&
        body > pBody &&
        body >= 0.3 * a
      ) {
        add('bearish_engulfing', 'bearish', i - 1);
      }
      const pRange = prev.high - prev.low;
      if (pRange >= 0.5 * a && cur.high <= prev.high && cur.low >= prev.low && (cur.high < prev.high || cur.low > prev.low)) {
        add('inside_bar', 'neutral', i - 1);
      }
    }

    // --- 三根：晨星 / 夜星 ---
    if (i >= 2) {
      const c1 = bars[i - 2];
      const c2 = bars[i - 1];
      const b1 = Math.abs(c1.close - c1.open);
      const b2 = Math.abs(c2.close - c2.open);
      const mid1 = (c1.open + c1.close) / 2;
      const smallMid = b2 <= 0.3 * b1 && b2 <= 0.5 * a;
      if (smallMid && b1 >= 0.6 * a && body >= 0.5 * a) {
        if (c1.close < c1.open && cur.close > cur.open && Math.max(c2.open, c2.close) <= c1.close + 0.25 * a && cur.close > mid1) {
          add('morning_star', 'bullish', i - 2);
        } else if (c1.close > c1.open && cur.close < cur.open && Math.min(c2.open, c2.close) >= c1.close - 0.25 * a && cur.close < mid1) {
          add('evening_star', 'bearish', i - 2);
        }
      }
    }
  }
  found.sort((x, y) => y.index - x.index);
  const patterns = found.slice(0, 12).map(({ index, ...rest }) => rest);
  const warnings = [];
  if (n - 14 < lookback) warnings.push(`K 線只有 ${n} 根，實際只掃描最近 ${n - 14} 根`);
  const latest = patterns.filter((p) => p.barsAgo <= 2);
  const zh = (p) => `${CANDLE_ZH[p.pattern] || p.pattern}（${p.context === 'at_swing_high' ? '波段高點' : p.context === 'at_swing_low' ? '波段低點' : '非轉折位置'}）`;
  const summary =
    patterns.length === 0
      ? `最近 ${lookback} 根未偵測到明確的 K 線形態。`
      : latest.length
        ? `最新 3 根內偵測到：${latest.map(zh).join('、')}；最近 ${lookback} 根共 ${found.length} 個形態。`
        : `最近 ${lookback} 根共 ${found.length} 個形態，最新一個為 ${zh(patterns[0])}，距今 ${patterns[0].barsAgo} 根。`;
  return { ok: true, patterns, total: found.length, atr: roundPrice(atr[n - 1]), summary, warnings };
}

// =====================================================================
// 3. 圖表型態（建立在 ATR 過濾的轉折點上）
// =====================================================================

function linreg(pts) {
  const m = pts.length;
  if (m === 0) return { slope: 0, intercept: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
  }
  const mx = sx / m;
  const my = sy / m;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  return { slope, intercept: my - slope * mx };
}

function flipBars(bars) {
  return bars.map((b) => ({ time: b.time, open: -b.open, high: -b.low, low: -b.high, close: -b.close, volume: b.volume }));
}
function flipPivots(P) {
  return P.map((p) => ({ ...p, price: -p.price, type: p.type === 'high' ? 'low' : 'high' }));
}

const FLIP_TYPE = {
  double_top: 'double_bottom',
  head_and_shoulders: 'inverse_head_and_shoulders',
  bull_flag: 'bear_flag',
  bull_pennant: 'bear_pennant',
};
const FLIP_BIAS = { bullish: 'bearish', bearish: 'bullish', neutral: 'neutral' };

/** 把「向上/頂部方向」偵測的結果（在翻轉後的價格上算出）轉回原價格方向。 */
function flipRaw(r) {
  const neg = (v) => (typeof v === 'number' ? -v : v);
  const out = {
    ...r,
    type: FLIP_TYPE[r.type] || r.type,
    bias: FLIP_BIAS[r.bias] || r.bias,
    keyPoints: r.keyPoints.map((k) => ({ ...k, price: -k.price })),
    breakout: neg(r.breakout),
    target: neg(r.target),
  };
  if (r.lines) out.lines = { upper: -r.lines.lower, lower: -r.lines.upper };
  return out;
}

/** 首個極值（edge）需有實際的趨近走勢：之前最低價至少比該高點低 1 ATR（1.5 ATR 會誤殺 seed 99991 的真實雙重底）；前方無 K 線則拒絕。 */
function edgeRejected(bars, p, atr) {
  if (!p.edge) return false;
  if (p.index < 2) return true;
  let mn = Infinity;
  for (let i = 0; i <= p.index; i++) if (bars[i].low < mn) mn = bars[i].low;
  return !(mn <= p.price - 1.0 * atr);
}

const kp = (label, p) => ({ label, index: p.index, time: p.time, price: p.price });

/** 雙重頂（翻轉後即雙重底）：T1、N（頸線谷）、T2。 */
function findDoubleTop(env) {
  const { P, bars, closes, atr, n } = env;
  const tol = 0.6 * atr;
  for (let k = P.length - 3; k >= 0; k--) {
    const a = P[k];
    const b = P[k + 1];
    const c = P[k + 2];
    if (n - 1 - c.index > MAX_AGE) break;
    if (a.type !== 'high' || c.type !== 'high' || edgeRejected(bars, a, atr)) continue;
    const diff = Math.abs(a.price - c.price);
    if (diff > tol || c.index - a.index < 5) continue;
    const depth = Math.min(a.price, c.price) - b.price;
    if (depth < 1.5 * atr) continue;
    const neck = b.price;
    const top = Math.max(a.price, c.price);
    let status = 'forming';
    for (let j = c.index + 1; j < n; j++) {
      if (closes[j] > top + 0.5 * atr) {
        status = 'failed';
        break;
      }
      if (status === 'forming' && closes[j] < neck) status = 'confirmed';
    }
    let cf = 0.4 + 0.25 * (1 - diff / tol) + 0.15 * Math.min(1, depth / (4 * atr)) + (c.tentative ? 0 : 0.1);
    if (status === 'confirmed') cf += 0.1;
    if (status === 'failed') cf *= 0.5;
    return {
      type: 'double_top',
      bias: 'bearish',
      status,
      confidence: conf(cf),
      keyPoints: [kp('T1', a), kp('N', b), kp('T2', c)],
      breakout: neck,
      target: neck - ((a.price + c.price) / 2 - neck),
      lastIndex: c.index,
    };
  }
  return null;
}

/** 頭肩頂（翻轉後即頭肩底）：LS、N1、HEAD、N2、RS，頸線為 N1-N2 連線。 */
function findHeadShoulders(env) {
  const { P, bars, closes, atr, n } = env;
  for (let k = P.length - 5; k >= 0; k--) {
    const [ls, n1, hd, n2, rs] = P.slice(k, k + 5);
    if (n - 1 - rs.index > MAX_AGE) break;
    if (ls.type !== 'high' || hd.type !== 'high' || rs.type !== 'high' || edgeRejected(bars, ls, atr)) continue;
    if (hd.price - Math.max(ls.price, rs.price) < 0.5 * atr) continue;
    const slope = (n2.price - n1.price) / (n2.index - n1.index);
    const neckAt = (x) => n1.price + slope * (x - n1.index);
    const height = hd.price - neckAt(hd.index);
    if (height < 2 * atr) continue;
    if (Math.abs(ls.price - rs.price) > 0.35 * height) continue;
    if (Math.abs(n2.price - n1.price) > 0.5 * height) continue;
    const t1 = hd.index - ls.index;
    const t2 = rs.index - hd.index;
    if (t1 < 3 || t2 < 3 || t1 / t2 > 3 || t2 / t1 > 3) continue;
    if (rs.price - neckAt(rs.index) < 1 * atr) continue;
    let status = 'forming';
    let breakIdx = null;
    for (let j = rs.index + 1; j < n; j++) {
      if (closes[j] > hd.price + 0.25 * atr) {
        status = 'failed';
        break;
      }
      if (status === 'forming' && closes[j] < neckAt(j)) {
        status = 'confirmed';
        breakIdx = j;
      }
    }
    const ref = breakIdx ?? n - 1;
    const sym = 1 - Math.abs(ls.price - rs.price) / (0.35 * height);
    let cf = 0.4 + 0.2 * sym + 0.15 * Math.min(1, (hd.price - Math.max(ls.price, rs.price)) / atr) + (rs.tentative ? 0 : 0.1);
    if (status === 'confirmed') cf += 0.1;
    if (status === 'failed') cf *= 0.5;
    return {
      type: 'head_and_shoulders',
      bias: 'bearish',
      status,
      confidence: conf(cf),
      keyPoints: [kp('LS', ls), kp('N1', n1), kp('HEAD', hd), kp('N2', n2), kp('RS', rs)],
      breakout: neckAt(ref),
      target: neckAt(ref) - height,
      lastIndex: rs.index,
    };
  }
  return null;
}

/**
 * 多頭旗形 / 三角旗（翻轉後即空頭）：急漲旗桿（>= 4 ATR、走勢集中）後，窄幅回檔整理（回檔 5%-50% 旗桿）。
 * 整理區在收盤突破旗桿頂 (+0.25 ATR) 或回檔超過旗桿一半時結束；上下軌以整理區（略過剛開始的 1-3 根回檔）擬合。
 * 上下軌收斂（末端寬度 <= 70% 起始寬度）→ 三角旗，否則旗形。
 */
function findBullFlag(env) {
  const { bars, closes, atr, n } = env;
  if (n < 30) return null;
  for (let e = n - 4; e >= Math.max(5, n - 40); e--) {
    let isTop = true;
    for (let j = e - 5; j <= Math.min(n - 1, e + 3); j++) if (bars[j].high > bars[e].high) isTop = false;
    if (!isTop) continue;
    const s0 = Math.max(0, e - 20);
    let p = s0;
    for (let i = s0; i <= e; i++) if (bars[i].low < bars[p].low) p = i;
    if (e - p < 3) continue;
    const pole = bars[e].high - bars[p].low;
    if (pole < 4 * atr) continue;
    let path = 0;
    for (let i = p + 1; i <= e; i++) path += Math.abs(closes[i] - closes[i - 1]);
    if (!(path > 0) || (closes[e] - closes[p]) / path < 0.5) continue;
    let w = n;
    let breakUp = false;
    let failDown = false;
    for (let j = e + 1; j < n; j++) {
      if (closes[j] > bars[e].high + 0.25 * atr) {
        w = j;
        breakUp = true;
        break;
      }
      if (closes[j] < bars[e].high - 0.5 * pole) {
        w = j;
        failDown = true;
        break;
      }
    }
    const len = w - (e + 1);
    if (len < 4) continue;
    let consLow = Infinity;
    let consHigh = -Infinity;
    for (let i = e + 1; i < w; i++) {
      if (bars[i].low < consLow) consLow = bars[i].low;
      if (bars[i].high > consHigh) consHigh = bars[i].high;
    }
    const retr = (bars[e].high - consLow) / pole;
    if (retr > 0.5 || (retr < 0.05 && !breakUp) || consHigh - consLow > 0.6 * pole) continue;
    const fs = e + 1 + Math.min(3, Math.floor(len / 3));
    const hiPts = [];
    const loPts = [];
    for (let i = fs; i < w; i++) {
      hiPts.push({ x: i, y: bars[i].high });
      loPts.push({ x: i, y: bars[i].low });
    }
    const fh = linreg(hiPts);
    const fl = linreg(loPts);
    let maxUp = 0;
    let maxDown = 0;
    for (const q of hiPts) maxUp = Math.max(maxUp, q.y - (fh.intercept + fh.slope * q.x));
    for (const q of loPts) maxDown = Math.max(maxDown, fl.intercept + fl.slope * q.x - q.y);
    const upper = (x) => fh.intercept + fh.slope * x + maxUp;
    const lower = (x) => fl.intercept + fl.slope * x - maxDown;
    const wS = upper(fs) - lower(fs);
    const wE = upper(w - 1) - lower(w - 1);
    const converge = wE > 0 && wE <= 0.7 * wS;
    if (!converge && (fh.slope + fl.slope) / 2 > 0.05 * atr) continue; // 整理區不可明顯向上傾斜
    let status = 'forming';
    let breakIdx = null;
    if (breakUp) {
      status = 'confirmed';
      breakIdx = w;
    } else if (failDown) {
      status = 'failed';
    } else {
      for (let j = fs; j < n; j++) {
        if (closes[j] > upper(j)) {
          status = 'confirmed';
          breakIdx = j;
          break;
        }
        if (closes[j] < lower(j) - 0.5 * atr) {
          status = 'failed';
          break;
        }
      }
    }
    const ref = breakIdx ?? n - 1;
    let cf = 0.4 + 0.2 * Math.min(1, pole / atr / 8) + 0.15 * (1 - retr / 0.5) + 0.1;
    if (status === 'confirmed') cf += 0.1;
    if (status === 'failed') cf *= 0.5;
    return {
      type: converge ? 'bull_pennant' : 'bull_flag',
      bias: 'bullish',
      status,
      confidence: conf(cf),
      keyPoints: [
        { label: 'POLE_START', index: p, time: bars[p].time, price: bars[p].low },
        { label: 'POLE_END', index: e, time: bars[e].time, price: bars[e].high },
      ],
      breakout: upper(ref),
      target: upper(ref) + pole,
      lines: { upper: upper(Math.min(ref, n - 1)), lower: lower(Math.min(ref, n - 1)) },
      lastIndex: e,
    };
  }
  return null;
}

function candidateLists(P) {
  const lists = [P];
  if (P.length && P[P.length - 1].tentative) lists.push(P.slice(0, -1));
  return lists;
}

/** 三角形（上升/下降/對稱）與楔形（上升/下降）：用最近 4-6 個轉折點擬合上下兩條線。 */
function findConverging(env) {
  const { P, closes, atr, n } = env;
  const results = [];
  for (const list of candidateLists(P)) {
    for (const size of [6, 5, 4]) {
      if (list.length < size) continue;
      const W = list.slice(-size);
      const hs = W.filter((q) => q.type === 'high');
      const ls = W.filter((q) => q.type === 'low');
      if (hs.length < 2 || ls.length < 2) continue;
      const startIdx = W[0].index;
      const lastIdx = W[W.length - 1].index;
      if (n - 1 - lastIdx > MAX_AGE || lastIdx - startIdx < 12) continue;
      const fh = linreg(hs.map((q) => ({ x: q.index, y: q.price })));
      const fl = linreg(ls.map((q) => ({ x: q.index, y: q.price })));
      const resid = (pts, f) => Math.max(...pts.map((q) => Math.abs(q.price - (f.intercept + f.slope * q.index))));
      const rH = resid(hs, fh);
      const rL = resid(ls, fl);
      if (rH > 0.4 * atr || rL > 0.4 * atr) continue;
      const up = (x) => fh.intercept + fh.slope * x;
      const lo = (x) => fl.intercept + fl.slope * x;
      const wS = up(startIdx) - lo(startIdx);
      const wE = up(lastIdx) - lo(lastIdx);
      if (!(wS > 0) || !(wE > 0) || wE > 0.8 * wS) continue;
      const span = lastIdx - startIdx;
      const dH = (fh.slope * span) / atr;
      const dL = (fl.slope * span) / atr;
      const flat = (d) => Math.abs(d) < 1;
      let type;
      let bias;
      let expect; // 預期突破方向
      if (flat(dH) && dL >= 1) [type, bias, expect] = ['ascending_triangle', 'bullish', 'up'];
      else if (flat(dL) && dH <= -1) [type, bias, expect] = ['descending_triangle', 'bearish', 'down'];
      else if (dH <= -1 && dL >= 1) [type, bias, expect] = ['symmetric_triangle', 'neutral', 'any'];
      else if (dH >= 1 && dL >= 1) [type, bias, expect] = ['rising_wedge', 'bearish', 'down'];
      else if (dH <= -1 && dL <= -1) [type, bias, expect] = ['falling_wedge', 'bullish', 'up'];
      else continue;
      let breakDir = null;
      let breakIdx = null;
      for (let j = lastIdx + 1; j < n; j++) {
        const m = 0.1 * atr;
        if (closes[j] > up(j) + m) [breakDir, breakIdx] = ['up', j];
        else if (closes[j] < lo(j) - m) [breakDir, breakIdx] = ['down', j];
        if (breakDir) break;
      }
      if (!breakDir && up(n - 1) - lo(n - 1) <= 0) continue; // 已過頂點仍未突破：視為失效
      let status = 'forming';
      if (breakDir) status = expect === 'any' || expect === breakDir ? 'confirmed' : 'failed';
      // 僅限楔形且尚未突破確認：含未確認尾端點、每條線僅 2 次觸及時，單一暫定點可能把平行通道擬合成楔形
      if (/wedge/.test(type) && status !== 'confirmed' && W[W.length - 1].tentative && Math.max(hs.length, ls.length) < 3) continue;
      const ref = breakIdx ?? n - 1;
      const levelUp = up(ref);
      const levelDown = lo(ref);
      const raw = {
        type,
        bias,
        status,
        keyPoints: W.map((q, i) => kp(`${q.type === 'high' ? 'H' : 'L'}${i + 1}`, q)),
        lines: { upper: up(n - 1), lower: lo(n - 1) },
        lastIndex: lastIdx,
      };
      if (breakDir) raw.breakDirection = breakDir;
      const dirs = breakDir ? [breakDir] : expect === 'any' ? ['up', 'down'] : [expect];
      if (dirs.length === 1) {
        raw.breakout = dirs[0] === 'up' ? levelUp : levelDown;
        raw.target = dirs[0] === 'up' ? levelUp + wS : levelDown - wS;
      } else {
        raw.breakoutUp = levelUp;
        raw.breakoutDown = levelDown;
        raw.targetUp = levelUp + wS;
        raw.targetDown = levelDown - wS;
      }
      let cf = 0.35 + 0.1 * ((size - 4) / 2) + 0.15 * (1 - Math.max(rH, rL) / (0.4 * atr)) + 0.2 * clamp01(1 - wE / wS) + (W[W.length - 1].tentative ? 0 : 0.05);
      if (status === 'confirmed') cf += 0.1;
      if (status === 'failed') cf *= 0.5;
      raw.confidence = conf(cf);
      results.push(raw);
      break; // 此 list 以最大 size 成功即可
    }
  }
  return results;
}

/** 區間箱型：最近 4-6 個轉折點中，高點群與低點群各自水平，箱高 >= 2 ATR。 */
function findRangeBox(env) {
  const { P, closes, atr, n } = env;
  const results = [];
  for (const list of candidateLists(P)) {
    for (const size of [6, 5, 4]) {
      if (list.length < size) continue;
      const W = list.slice(-size);
      const hs = W.filter((q) => q.type === 'high').map((q) => q.price);
      const ls = W.filter((q) => q.type === 'low').map((q) => q.price);
      if (hs.length < 2 || ls.length < 2) continue;
      const lastIdx = W[W.length - 1].index;
      if (n - 1 - lastIdx > MAX_AGE || lastIdx - W[0].index < 15) continue;
      const spreadH = Math.max(...hs) - Math.min(...hs);
      const spreadL = Math.max(...ls) - Math.min(...ls);
      if (spreadH > 0.8 * atr || spreadL > 0.8 * atr) continue;
      const top = hs.reduce((s, v) => s + v, 0) / hs.length;
      const bottom = ls.reduce((s, v) => s + v, 0) / ls.length;
      const height = top - bottom;
      if (height < 2 * atr) continue;
      let breakDir = null;
      for (let j = lastIdx + 1; j < n; j++) {
        if (closes[j] > top + 0.5 * atr) breakDir = 'up';
        else if (closes[j] < bottom - 0.5 * atr) breakDir = 'down';
        if (breakDir) break;
      }
      const raw = {
        type: 'range_box',
        bias: breakDir === 'up' ? 'bullish' : breakDir === 'down' ? 'bearish' : 'neutral',
        status: breakDir ? 'confirmed' : 'forming',
        keyPoints: W.map((q, i) => kp(`${q.type === 'high' ? 'H' : 'L'}${i + 1}`, q)),
        lines: { upper: top, lower: bottom },
        lastIndex: lastIdx,
      };
      if (breakDir === 'up') Object.assign(raw, { breakDirection: 'up', breakout: top, target: top + height });
      else if (breakDir === 'down') Object.assign(raw, { breakDirection: 'down', breakout: bottom, target: bottom - height });
      else Object.assign(raw, { breakoutUp: top, breakoutDown: bottom, targetUp: top + height, targetDown: bottom - height });
      const touches = Math.min(hs.length, ls.length);
      raw.confidence = conf(0.35 + 0.1 * Math.min(3, touches - 1) + 0.15 * (1 - Math.max(spreadH, spreadL) / (0.8 * atr)) + 0.1 * Math.min(1, height / (4 * atr)) + (breakDir ? 0.1 : 0));
      results.push(raw);
      break;
    }
  }
  return results;
}

function orientedDetectors(env) {
  const out = [];
  for (const f of [findDoubleTop, findHeadShoulders, findBullFlag]) {
    const r = f(env);
    if (r) out.push(r);
  }
  return out;
}

const PATTERN_ZH = {
  double_top: '雙重頂',
  double_bottom: '雙重底',
  head_and_shoulders: '頭肩頂',
  inverse_head_and_shoulders: '頭肩底',
  ascending_triangle: '上升三角形',
  descending_triangle: '下降三角形',
  symmetric_triangle: '對稱三角形',
  rising_wedge: '上升楔形',
  falling_wedge: '下降楔形',
  bull_flag: '多頭旗形',
  bear_flag: '空頭旗形',
  bull_pennant: '多頭三角旗',
  bear_pennant: '空頭三角旗',
  range_box: '區間箱型',
};
const STATUS_ZH = { forming: '成形中', confirmed: '已確認突破', failed: '已失敗' };

const fmtRaw = (r) => {
  const o = {
    type: r.type,
    bias: r.bias,
    status: r.status,
    confidence: r.confidence,
    keyPoints: r.keyPoints.map((k) => ({ label: k.label, time: k.time, price: roundPrice(k.price) })),
  };
  for (const key of ['breakout', 'target', 'breakoutUp', 'breakoutDown', 'targetUp', 'targetDown']) {
    if (typeof r[key] === 'number' && Number.isFinite(r[key])) o[key] = roundPrice(r[key]);
  }
  if (r.breakDirection) o.breakDirection = r.breakDirection;
  if (r.lines) o.lines = { upper: roundPrice(r.lines.upper), lower: roundPrice(r.lines.lower) };
  return o;
};

/**
 * 偵測圖表型態：雙重頂/底、頭肩頂/底、上升/下降/對稱三角形、旗形/三角旗、上升/下降楔形、區間箱型。
 * 每個型態回傳：關鍵點(time, price)、突破/頸線價 breakout（對稱型態與箱型成形中則為 breakoutUp/Down）、
 * 等幅測量目標 target、status(forming/confirmed/failed)、confidence 0-1。
 */
export function detectChartPatterns(inputBars, opts = {}) {
  opts = opts || {};
  const all = cleanBars(inputBars);
  const lookback = Math.max(30, Math.floor(opts.lookback ?? 300));
  const bars = all.slice(-lookback);
  const n = bars.length;
  if (n < 30) {
    return { ok: false, error: `K 線不足（需要至少 30 根，目前 ${n} 根）`, patterns: [], warnings: ['K 線不足，無法偵測圖表型態'] };
  }
  const atrArr = atrSeries(bars, 14);
  const atr = atrArr[n - 1];
  if (!(atr > 0)) {
    return { ok: true, patterns: [], pivots: 0, summary: '價格幾乎沒有波動，未偵測到圖表型態。', warnings: ['ATR 為 0（K 線平盤）'] };
  }
  const pivots = zigzagPivots(bars, 2);
  const closes = bars.map((b) => b.close);
  const raws = [];
  raws.push(...orientedDetectors({ bars, closes, P: pivots, atr, n }));
  const fb = flipBars(bars);
  const fc = closes.map((c) => -c);
  for (const r of orientedDetectors({ bars: fb, closes: fc, P: flipPivots(pivots), atr, n })) raws.push(flipRaw(r));
  const base = { P: pivots, closes, atr, n };
  raws.push(...findConverging(base), ...findRangeBox(base));

  // 每種型態只留最近、信心最高的一個
  const best = new Map();
  for (const r of raws) {
    const cur = best.get(r.type);
    if (!cur || r.lastIndex > cur.lastIndex || (r.lastIndex === cur.lastIndex && r.confidence > cur.confidence)) best.set(r.type, r);
  }
  const list = [...best.values()].sort((a, b) => b.lastIndex - a.lastIndex || b.confidence - a.confidence).slice(0, 5);
  const patterns = list.map(fmtRaw);
  const warnings = [];
  if (all.length < lookback) warnings.push(`K 線只有 ${all.length} 根，少於要求的 ${lookback} 根`);
  const zh = (p) => `${PATTERN_ZH[p.type] || p.type}（${STATUS_ZH[p.status]}，信心 ${p.confidence}）`;
  const summary = patterns.length ? `偵測到 ${patterns.length} 個圖表型態：${patterns.map(zh).join('、')}。` : `最近 ${n} 根未偵測到明確的圖表型態。`;
  return { ok: true, patterns, pivots: pivots.length, atr: roundPrice(atr), summary, warnings };
}

// =====================================================================
// 4. RSI / MACD 背離
// =====================================================================

/**
 * 判斷兩個同類轉折（A 較早、B 較晚）的背離類型。kind: 'high' | 'low'。
 * 高點：價格更高、指標更低 → regular_bearish；價格更低、指標更高 → hidden_bearish。
 * 低點：價格更低、指標更高 → regular_bullish；價格更高、指標更低 → hidden_bullish。
 * 價格或指標的差距不超過 minPrice / minOsc 時視為持平，回傳 null。
 */
export function classifyDivergence(kind, priceA, priceB, oscA, oscB, { minPrice = 0, minOsc = 0 } = {}) {
  const dp = priceB - priceA;
  const dO = oscB - oscA;
  if (Math.abs(dp) <= minPrice || Math.abs(dO) <= minOsc) return null;
  if (kind === 'high') {
    if (dp > 0 && dO < 0) return 'regular_bearish';
    if (dp < 0 && dO > 0) return 'hidden_bearish';
  } else {
    if (dp < 0 && dO > 0) return 'regular_bullish';
    if (dp > 0 && dO < 0) return 'hidden_bullish';
  }
  return null;
}

const DIV_ZH = {
  regular_bullish: '常規看漲背離',
  regular_bearish: '常規看跌背離',
  hidden_bullish: '隱藏看漲背離',
  hidden_bearish: '隱藏看跌背離',
};

/**
 * 價格轉折 (ATR*1.5 ZigZag) 與指標轉折（轉折點前後 ±3 根內指標的極值）比較，偵測四種背離。
 * oscillator: 'rsi'（RSI14）或 'macd'（MACD 線 12/26/9）。lookback：只檢查最近幾根內的轉折，其餘 K 線僅作指標暖機。
 * 兩轉折相隔需 5-100 根。尚未被反向走勢確認的最新極值以 tentative:true 標示。
 */
export function detectDivergence(inputBars, opts = {}) {
  opts = opts || {};
  const bars = cleanBars(inputBars);
  const n = bars.length;
  const oscillator = opts.oscillator === 'macd' ? 'macd' : 'rsi';
  const lookback = Math.max(30, Math.floor(opts.lookback ?? 200));
  if (n < 50) {
    return { ok: false, error: `K 線不足（需要至少 50 根，目前 ${n} 根）`, divergences: [], warnings: ['K 線不足，無法偵測背離'] };
  }
  const closes = bars.map((b) => b.close);
  const osc = oscillator === 'macd' ? macdSeries(closes).macd : rsiSeries(closes, 14);
  const winStart = Math.max(0, n - lookback);
  const sub = bars.slice(winStart);
  const atr = atrSeries(bars, 14)[n - 1] || 0;
  const piv = zigzagPivots(sub, 1.5).map((p) => ({ ...p, index: p.index + winStart }));
  // 指標轉折：價格轉折附近的指標極值
  const near = 3;
  const withOsc = [];
  const warmup = oscillator === 'macd' ? 35 : 15; // 指標暖機期內的轉折不可信
  for (const p of piv) {
    if (p.index < warmup) continue;
    let best = null;
    for (let j = Math.max(0, p.index - near); j <= Math.min(n - 1, p.index + near); j++) {
      const v = osc[j];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (best === null || (p.type === 'high' ? v > best.value : v < best.value)) best = { index: j, value: v };
    }
    if (best) withOsc.push({ ...p, osc: best });
  }
  let oMin = Infinity;
  let oMax = -Infinity;
  for (let j = winStart; j < n; j++) {
    const v = osc[j];
    if (v === null || !Number.isFinite(v)) continue;
    if (v < oMin) oMin = v;
    if (v > oMax) oMax = v;
  }
  const minOsc = Number.isFinite(oMax - oMin) ? 0.03 * (oMax - oMin) : 0;
  const minPrice = 0.2 * atr;
  const found = [];
  for (const kind of ['high', 'low']) {
    const same = withOsc.filter((p) => p.type === kind);
    for (let k = 1; k < same.length; k++) {
      const A = same[k - 1];
      const B = same[k];
      const gap = B.index - A.index;
      if (gap < 5 || gap > 100) continue;
      const type = classifyDivergence(kind, A.price, B.price, A.osc.value, B.osc.value, { minPrice, minOsc });
      if (!type) continue;
      const item = {
        type,
        priceA: { time: A.time, price: roundPrice(A.price) },
        priceB: { time: B.time, price: roundPrice(B.price) },
        oscA: { time: bars[A.osc.index].time, value: round(A.osc.value, oscillator === 'rsi' ? 2 : 4) },
        oscB: { time: bars[B.osc.index].time, value: round(B.osc.value, oscillator === 'rsi' ? 2 : 4) },
        barsAgo: n - 1 - B.index,
      };
      if (B.tentative) item.tentative = true;
      found.push({ item, order: B.index });
    }
  }
  found.sort((x, y) => y.order - x.order);
  const divergences = found.slice(0, 6).map((f) => f.item);
  const warnings = [];
  if (n - 1 < lookback) warnings.push(`K 線只有 ${n} 根，少於要求的 ${lookback} 根`);
  const name = oscillator.toUpperCase();
  const d0 = divergences[0];
  const summary = d0
    ? `${name} 偵測到 ${found.length} 個背離，最近一個為${DIV_ZH[d0.type]}（價格 ${d0.priceA.price}→${d0.priceB.price}，${name} ${d0.oscA.value}→${d0.oscB.value}），距今 ${d0.barsAgo} 根${d0.tentative ? '（最新極值尚未被確認）' : ''}。`
    : `最近 ${Math.min(lookback, n)} 根 ${name} 與價格沒有出現背離。`;
  return { ok: true, oscillator, divergences, total: found.length, pivotsChecked: withOsc.length, summary, warnings };
}

// =====================================================================
// 5. 工具定義與入口
// =====================================================================

export const TOOL_DEFS = [
  {
    name: 'detect_candle_patterns',
    description:
      '用程式偵測最近 N 根 K 線的形態（吞噬、錘子/吊人、流星/倒錘、十字星、晨星/夜星、內包線、Pin Bar），並標註位於波段高點、低點或非轉折位置。要判斷 K 線反轉或持續訊號時呼叫，不要憑肉眼判斷。',
    parameters: {
      type: 'object',
      properties: {
        lookback: { type: 'integer', description: '掃描最近幾根 K 線，預設 20，範圍 5-100。' },
      },
      required: [],
    },
  },
  {
    name: 'detect_chart_patterns',
    description:
      '用 ATR 過濾的波段轉折偵測圖表型態（雙重頂/底、頭肩頂/底、上升/下降/對稱三角形、旗形/三角旗、上升/下降楔形、區間箱型），回傳關鍵點、頸線或突破價、等幅測量目標、狀態（成形中/已確認/已失敗）與信心。要確認圖表型態或計算目標價時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        lookback: { type: 'integer', description: '分析最近幾根 K 線，預設 300，範圍 60-500。' },
      },
      required: [],
    },
  },
  {
    name: 'detect_divergence',
    description:
      '計算價格轉折與 RSI 或 MACD 轉折之間的常規與隱藏背離（看漲/看跌），回傳雙方轉折的時間與數值。要判斷動能是否背離、趨勢是否衰竭或延續時呼叫。',
    parameters: {
      type: 'object',
      properties: {
        oscillator: { type: 'string', enum: ['rsi', 'macd'], description: '使用的指標：rsi（RSI14，預設）或 macd（MACD 線 12/26/9）。' },
        lookback: { type: 'integer', description: '檢查最近幾根 K 線內的轉折，預設 200，範圍 40-440。' },
      },
      required: [],
    },
  },
  {
    name: 'market_regime',
    description:
      '用 ADX(14)、ATR 百分位、布林帶寬百分位與 EMA20 斜率，判斷目前是趨勢、區間盤整還是高波動，並回傳各項數值。在選擇順勢或逆勢策略、調整部位大小與停損寬度前呼叫。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'volume_profile',
    description:
      '計算成交量分佈：POC（最大成交量價位）、70% 價值區上下緣 (VAH/VAL)、高/低成交量節點 (HVN/LVN)。要找價格接受區、支撐壓力或低量真空區時呼叫；若該商品沒有成交量資料會回傳警告而不是結果。',
    parameters: {
      type: 'object',
      properties: {
        lookback: { type: 'integer', description: '使用最近幾根 K 線，預設 300，範圍 20-500。' },
        bins: { type: 'integer', description: '價格區間分格數，預設 40，範圍 5-100。' },
      },
      required: [],
    },
  },
];

function intArg(v, def, min, max) {
  const x = Math.floor(Number(v));
  if (!Number.isFinite(x)) return def;
  return Math.max(min, Math.min(max, x));
}

/** 確保 JSON 長度不超過 max：逐一從最長的清單尾端移除項目（清單依重要性排序，最重要的在前）。 */
export function fitBudget(result, listKeys, max = 2900) {
  let trimmed = false;
  while (JSON.stringify(result).length > max) {
    let key = null;
    for (const k of listKeys) {
      if (Array.isArray(result[k]) && result[k].length > 1 && (key === null || JSON.stringify(result[k]).length > JSON.stringify(result[key]).length)) key = k;
    }
    if (key === null) break;
    result[key].pop();
    trimmed = true;
  }
  if (trimmed) {
    result.warnings = [...(result.warnings || []), '輸出過長，已省略較不重要的項目'];
  }
  return result;
}

async function loadBars(ctx, count) {
  if (!ctx || typeof ctx.getBars !== 'function') throw new Error('ctx.getBars 不存在');
  return cleanBars(await ctx.getBars(count));
}

async function symbolInfo(ctx) {
  try {
    const s = ctx && typeof ctx.getSymbolInfo === 'function' ? await ctx.getSymbolInfo() : null;
    return s ? { symbol: s.symbol, resolution: s.resolution } : {};
  } catch (_) {
    return {};
  }
}

export async function runTool(name, args, ctx) {
  const a = args && typeof args === 'object' ? args : {};
  const known = TOOL_DEFS.some((d) => d.name === name);
  if (!known) return { ok: false, error: `未知的工具：${name}`, summary: `未知的工具：${name}`, warnings: [] };
  try {
    let result;
    let lists = [];
    if (name === 'detect_candle_patterns') {
      const lookback = intArg(a.lookback, 20, 5, 100);
      const bars = await loadBars(ctx, Math.min(500, lookback + 40));
      result = detectCandlePatterns(bars, { lookback });
      result.lookback = lookback;
      lists = ['patterns'];
    } else if (name === 'detect_chart_patterns') {
      const lookback = intArg(a.lookback, 300, 60, 500);
      const bars = await loadBars(ctx, lookback);
      result = detectChartPatterns(bars, { lookback });
      result.lookback = lookback;
      lists = ['patterns'];
    } else if (name === 'detect_divergence') {
      const lookback = intArg(a.lookback, 200, 40, 440);
      const oscillator = String(a.oscillator || 'rsi').toLowerCase() === 'macd' ? 'macd' : 'rsi';
      const bars = await loadBars(ctx, Math.min(500, lookback + 60));
      result = detectDivergence(bars, { oscillator, lookback });
      result.lookback = lookback;
      lists = ['divergences'];
    } else if (name === 'market_regime') {
      const bars = await loadBars(ctx, 300);
      result = computeRegime(bars);
    } else {
      const lookback = intArg(a.lookback, 300, 20, 500);
      const bins = intArg(a.bins, 40, 5, 100);
      const bars = await loadBars(ctx, lookback);
      result = computeVolumeProfile(bars, { bins });
      result.lookback = lookback;
      lists = ['hvn', 'lvn'];
    }
    const info = await symbolInfo(ctx);
    const out = { tool: name, ...info, ...result };
    if (!out.warnings) out.warnings = [];
    if (!out.summary) out.summary = out.error || '無結果。';
    return fitBudget(out, lists);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    return { ok: false, tool: name, error: msg, summary: `執行 ${name} 失敗：${msg}`, warnings: [] };
  }
}
