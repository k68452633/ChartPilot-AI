/**
 * 市場狀態 (regime) 與成交量分佈 (volume profile) 的純函式模組，另提供 patterns.js 共用的指標序列。
 * 無任何相依套件、不使用 DOM / chrome API。
 * K 線格式：[{ time(unix 秒), open, high, low, close, volume }]，由舊到新（與 page-bridge.js readOhlcvBarsSync 一致）。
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

/** 過濾掉含非數值的 K 線，volume 缺失視為 0。 */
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
    const vol = Number(b.volume);
    out.push({ time, open, high, low, close, volume: Number.isFinite(vol) && vol > 0 ? vol : 0 });
  }
  return out;
}

// ---------- 指標序列（長度同輸入，暖機期為 null） ----------

/** Wilder ATR。第一個值在 index = period（前 period 根 TR 的簡單平均）。 */
export function atrSeries(bars, period = 14) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const out = new Array(n).fill(null);
  if (n < period + 1) return out;
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < n; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
}

/** Wilder RSI，與 quant.js calcRsi 同算法（全平盤時回傳 50 而非 100）。第一個值在 index = period。 */
export function rsiSeries(closes, period = 14) {
  const n = Array.isArray(closes) ? closes.length : 0;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d;
    else losses -= d;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  const toRsi = () => {
    if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
    return 100 - 100 / (1 + avgGain / avgLoss);
  };
  out[period] = toRsi();
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = toRsi();
  }
  return out;
}

/** EMA 序列，以第一個值為種子（與 quant.js calcEma 一致）。 */
export function emaSeries(values, period) {
  const n = Array.isArray(values) ? values.length : 0;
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

/** MACD(fast, slow, signal)：macd = EMA(fast) − EMA(slow)，signal = EMA(macd)，hist = macd − signal。 */
export function macdSeries(closes, fast = 12, slow = 26, signalPeriod = 9) {
  if (!Array.isArray(closes)) closes = [];
  const ef = emaSeries(closes, fast);
  const es = emaSeries(closes, slow);
  const macd = closes.map((_, i) => ef[i] - es[i]);
  const signal = emaSeries(macd, signalPeriod);
  const hist = macd.map((v, i) => v - signal[i]);
  return { macd, signal, hist };
}

/** Wilder ADX / +DI / −DI。第一個 ADX 在 index = 2*period − 1。 */
export function adxSeries(bars, period = 14) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const adx = new Array(n).fill(null);
  const plusDi = new Array(n).fill(null);
  const minusDi = new Array(n).fill(null);
  if (n < 2 * period) return { adx, plusDi, minusDi };
  const tr = new Array(n).fill(0);
  const pdm = new Array(n).fill(0);
  const mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close));
    const up = b.high - p.high;
    const down = p.low - b.low;
    pdm[i] = up > down && up > 0 ? up : 0;
    mdm[i] = down > up && down > 0 ? down : 0;
  }
  let sTr = 0;
  let sP = 0;
  let sM = 0;
  for (let i = 1; i <= period; i++) {
    sTr += tr[i];
    sP += pdm[i];
    sM += mdm[i];
  }
  const dx = new Array(n).fill(null);
  const setDx = (i) => {
    const pdi = sTr > 0 ? (100 * sP) / sTr : 0;
    const mdi = sTr > 0 ? (100 * sM) / sTr : 0;
    plusDi[i] = pdi;
    minusDi[i] = mdi;
    dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  };
  setDx(period);
  for (let i = period + 1; i < n; i++) {
    sTr = sTr - sTr / period + tr[i];
    sP = sP - sP / period + pdm[i];
    sM = sM - sM / period + mdm[i];
    setDx(i);
  }
  let first = 0;
  for (let i = period; i < 2 * period; i++) first += dx[i];
  let a = first / period;
  adx[2 * period - 1] = a;
  for (let i = 2 * period; i < n; i++) {
    a = (a * (period - 1) + dx[i]) / period;
    adx[i] = a;
  }
  return { adx, plusDi, minusDi };
}

/** 布林帶寬 = (上軌 − 下軌) / 中軌 = 2*mult*σ / SMA（σ 為母體標準差）。 */
export function bollingerWidthSeries(closes, period = 20, mult = 2) {
  const n = Array.isArray(closes) ? closes.length : 0;
  const out = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mean = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (closes[j] - mean) ** 2;
    const sd = Math.sqrt(sq / period);
    out[i] = mean !== 0 ? (2 * mult * sd) / Math.abs(mean) : 0;
  }
  return out;
}

/** x 在 values（忽略 null）中的百分位 0-100，採 mid-rank：(小於 + 0.5*等於) / 總數。 */
export function percentileRank(values, x) {
  if (!Array.isArray(values)) return null;
  let less = 0;
  let eq = 0;
  let cnt = 0;
  const eps = 1e-12 * Math.max(1, Math.abs(x));
  for (const v of values) {
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    cnt++;
    if (Math.abs(v - x) <= eps) eq++;
    else if (v < x) less++;
  }
  if (cnt === 0) return null;
  return ((less + 0.5 * eq) / cnt) * 100;
}

// ---------- 市場狀態 ----------

const REGIME_ZH = { trend: '趨勢盤', range: '區間盤整', high_volatility: '高波動' };
const DIR_ZH = { up: '向上', down: '向下', flat: '無明確方向' };

/**
 * 以 ADX(14)、ATR 百分位、布林帶寬百分位、EMA20 斜率判斷目前市場狀態。
 * 判斷順序：高波動(ATR% 百分位>=90，或 >=80 且帶寬百分位>=90) > 趨勢(ADX>=25，或 ADX>=20 且方向明確) > 區間。
 */
export function computeRegime(inputBars) {
  const bars = cleanBars(inputBars);
  const n = bars.length;
  if (n < 60) {
    return { ok: false, error: `K 線不足（需要至少 60 根，目前 ${n} 根）`, warnings: ['K 線不足，無法判斷市場狀態'] };
  }
  const closes = bars.map((b) => b.close);
  const atr = atrSeries(bars, 14);
  const { adx, plusDi, minusDi } = adxSeries(bars, 14);
  const bbw = bollingerWidthSeries(closes, 20, 2);
  const ema20 = emaSeries(closes, 20);
  const last = n - 1;
  const atrNow = atr[last];
  const adxNow = adx[last];
  const lastClose = closes[last];
  const atrPctile = percentileRank(atr, atrNow); // 絕對 ATR 百分位（不受價格水位漂移影響）
  const bbwPctile = percentileRank(bbw, bbw[last]);

  const slopeBars = 10;
  const slopeRaw = (ema20[last] - ema20[last - slopeBars]) / slopeBars; // 價格/根
  const slopeAtr = atrNow > 0 ? slopeRaw / atrNow : 0; // ATR/根
  const slopePct10 = ema20[last - slopeBars] ? ((ema20[last] - ema20[last - slopeBars]) / Math.abs(ema20[last - slopeBars])) * 100 : 0;
  const eps = 0.02;
  const dirSlope = slopeAtr > eps ? 'up' : slopeAtr < -eps ? 'down' : 'flat';
  const dirDi = plusDi[last] > minusDi[last] ? 'up' : plusDi[last] < minusDi[last] ? 'down' : 'flat';
  const direction = dirSlope === dirDi ? dirSlope : 'flat';

  const highVol = atrPctile >= 90 || (atrPctile >= 80 && bbwPctile >= 90);
  let label;
  if (highVol) label = 'high_volatility';
  else if (adxNow >= 25 || (adxNow >= 20 && direction !== 'flat')) label = 'trend';
  else label = 'range';
  const strength = adxNow >= 40 ? 'strong' : adxNow >= 25 ? 'moderate' : 'weak';

  let summary;
  if (label === 'trend') {
    summary = `目前為${REGIME_ZH.trend}（${DIR_ZH[direction]}），ADX ${round(adxNow, 1)}，ATR 百分位 ${round(atrPctile, 0)}。`;
  } else if (label === 'high_volatility') {
    summary = `目前為${REGIME_ZH.high_volatility}，ATR 百分位 ${round(atrPctile, 0)}、布林帶寬百分位 ${round(bbwPctile, 0)}（方向傾向${DIR_ZH[direction]}），宜縮小部位或放寬停損。`;
  } else {
    summary = `目前為${REGIME_ZH.range}，ADX ${round(adxNow, 1)} 偏低、EMA20 斜率 ${round(slopeAtr, 3)} ATR/根，適合區間操作。`;
  }
  return {
    ok: true,
    label,
    direction,
    strength: label === 'range' ? 'weak' : strength,
    adx: round(adxNow, 2),
    plusDi: round(plusDi[last], 2),
    minusDi: round(minusDi[last], 2),
    atr: roundPrice(atrNow),
    atrPercent: round((atrNow / Math.abs(lastClose)) * 100, 3),
    atrPercentile: round(atrPctile, 1),
    bbWidthPercent: round(bbw[last] * 100, 3),
    bbWidthPercentile: round(bbwPctile, 1),
    ema20: roundPrice(ema20[last]),
    emaSlopeAtrPerBar: round(slopeAtr, 3),
    emaSlopePct10: round(slopePct10, 3),
    barsUsed: n,
    summary,
  };
}

// ---------- 成交量分佈 ----------

/**
 * 把每根 K 線的成交量依 [low, high] 與各價格區間的重疊比例均勻分攤到 bins 個區間。
 * 回傳 { lo, hi, binSize, vols[] }；平盤(high==low)的 K 線全部放入所在區間。
 */
export function buildVolumeBins(bars, bins = 40) {
  if (!Array.isArray(bars)) bars = [];
  if (!Number.isFinite(bins) || bins < 1) bins = 40;
  bins = Math.floor(bins);
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  const binSize = (hi - lo) / bins;
  const vols = new Array(bins).fill(0);
  if (!(binSize > 0)) return { lo, hi, binSize: 0, vols };
  for (const b of bars) {
    const v = b.volume;
    if (!(v > 0)) continue;
    const range = b.high - b.low;
    if (range <= 0) {
      const k = Math.min(bins - 1, Math.max(0, Math.floor((b.low - lo) / binSize)));
      vols[k] += v;
      continue;
    }
    const k0 = Math.min(bins - 1, Math.max(0, Math.floor((b.low - lo) / binSize)));
    const k1 = Math.min(bins - 1, Math.max(0, Math.floor((b.high - lo) / binSize)));
    for (let k = k0; k <= k1; k++) {
      const binLo = lo + k * binSize;
      const binHi = binLo + binSize;
      const overlap = Math.min(b.high, binHi) - Math.max(b.low, binLo);
      if (overlap > 0) vols[k] += (v * overlap) / range;
    }
  }
  return { lo, hi, binSize, vols };
}

/**
 * Volume Profile：POC、70% 價值區 (VAL/VAH)、高/低成交量節點 (HVN/LVN)。
 * 價值區由 POC 起，每次往上/往下併入「相鄰量較大」的一格（相同時先往上），直到累積 >= valueAreaPct。
 * HVN：內部局部極大且量 >= 1.3 倍平均、非 POC；LVN：內部局部極小且量 <= 0.5 倍平均。各最多 3 個。
 * 成交量全為 0/缺失 → { ok:false, warnings } 且不含結果。
 */
export function computeVolumeProfile(inputBars, opts = {}) {
  opts = opts || {};
  const binsIn = Number(opts.bins ?? 40);
  const bins = Math.max(2, Number.isFinite(binsIn) ? Math.floor(binsIn) : 40);
  const vaIn = Number(opts.valueAreaPct ?? 0.7);
  const valueAreaPct = Number.isFinite(vaIn) ? vaIn : 0.7;
  const bars = cleanBars(inputBars);
  if (bars.length === 0) return { ok: false, error: '沒有可用的 K 線', warnings: ['沒有可用的 K 線'] };
  const total = bars.reduce((s, b) => s + b.volume, 0);
  if (!(total > 0)) {
    return {
      ok: false,
      warnings: ['此商品/週期的成交量全為 0 或缺失，無法計算 Volume Profile'],
      summary: '成交量資料缺失，無法計算成交量分佈。',
    };
  }
  const { lo, hi, binSize, vols } = buildVolumeBins(bars, bins);
  if (!(binSize > 0)) {
    return { ok: false, warnings: ['價格區間為 0（所有 K 線價格相同），無法計算 Volume Profile'], summary: '價格區間為 0，無法計算成交量分佈。' };
  }
  const sum = vols.reduce((s, v) => s + v, 0);
  let poc = 0;
  for (let k = 1; k < bins; k++) if (vols[k] > vols[poc]) poc = k;

  let lowK = poc;
  let highK = poc;
  let acc = vols[poc];
  while (acc < valueAreaPct * sum - 1e-9 && (lowK > 0 || highK < bins - 1)) {
    const below = lowK > 0 ? vols[lowK - 1] : -1;
    const above = highK < bins - 1 ? vols[highK + 1] : -1;
    if (above >= below) {
      highK++;
      acc += vols[highK];
    } else {
      lowK--;
      acc += vols[lowK];
    }
  }
  const center = (k) => lo + (k + 0.5) * binSize;
  const mean = sum / bins;
  const hvn = [];
  const lvn = [];
  for (let k = 1; k < bins - 1; k++) {
    const v = vols[k];
    if (k !== poc && v > vols[k - 1] && v >= vols[k + 1] && v >= 1.3 * mean) hvn.push(k);
    if (v < vols[k - 1] && v <= vols[k + 1] && v <= 0.5 * mean) lvn.push(k);
  }
  hvn.sort((a, b) => vols[b] - vols[a]);
  lvn.sort((a, b) => vols[a] - vols[b]);
  const node = (k) => ({ price: roundPrice(center(k)), volumePct: round((vols[k] / sum) * 100, 1) });
  const result = {
    ok: true,
    poc: { price: roundPrice(center(poc)), volumePct: round((vols[poc] / sum) * 100, 1) },
    vah: roundPrice(lo + (highK + 1) * binSize),
    val: roundPrice(lo + lowK * binSize),
    valueAreaPct: round((acc / sum) * 100, 1),
    hvn: hvn.slice(0, 3).map(node),
    lvn: lvn.slice(0, 3).map(node),
    rangeLow: roundPrice(lo),
    rangeHigh: roundPrice(hi),
    binSize: roundPrice(binSize),
    bins,
    barsUsed: bars.length,
  };
  const lastClose = bars[bars.length - 1].close;
  const pos = lastClose > result.vah ? '價值區上方' : lastClose < result.val ? '價值區下方' : '價值區內';
  result.currentPosition = lastClose > result.vah ? 'above_value_area' : lastClose < result.val ? 'below_value_area' : 'inside_value_area';
  result.summary = `POC ${result.poc.price}，價值區 ${result.val} – ${result.vah}（${result.valueAreaPct}% 成交量），目前價格 ${roundPrice(lastClose)} 位於${pos}。`;
  return result;
}
