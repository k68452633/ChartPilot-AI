/**
 * Pine auto-tune: scoring and IS/OOS splitting (pure, no DOM / extension APIs; testable in node).
 *
 * Score per segment (T5):  score = wPf*(PFc-1) + wNet*NET - wDd*DD,  PFc = min(PF ?? 5, 5)
 *   - fewer trades than the segment minimum -> null (no score)
 *   - PF null means "no losing trade" (infinite) -> capped at PF_CAP
 *   - R units (signal rules, from computeStats): NET = totalR, DD = maxDrawdownR
 *   - % units (strategy trades): NET = net profit % of initial capital, DD = max drawdown % of the cumulative profit curve
 */

export const PF_CAP = 5;
export const DEFAULT_IS_RATIO = 0.7;
export const DEFAULT_MIN_TRADES = Object.freeze({ is: 10, oos: 5 });
export const DEFAULT_WEIGHTS = Object.freeze({ pf: 1.0, net: 0.1, dd: 0.15 });

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** Clamp a user-provided ratio into (0,1); anything invalid falls back to the default. */
export function normalizeIsRatio(r) {
  const v = Number(r);
  return fin(v) && v > 0 && v < 1 ? v : DEFAULT_IS_RATIO;
}

/** Merge partial weights over the defaults (non-finite values are ignored). */
export function normalizeWeights(w) {
  const out = { ...DEFAULT_WEIGHTS };
  if (w && typeof w === 'object') {
    for (const k of ['pf', 'net', 'dd']) if (fin(w[k])) out[k] = w[k];
  }
  return out;
}

/**
 * Score one segment. m = { trades, pf, net, dd } (pf may be null = infinite).
 * Returns a number, or null when the segment has too few trades or net/dd is not finite.
 */
export function scoreSegment(m, opts = {}) {
  if (!m || !fin(m.trades)) return null;
  const minTrades = fin(opts.minTrades) ? opts.minTrades : DEFAULT_MIN_TRADES.is;
  if (m.trades < minTrades) return null;
  if (!fin(m.net) || !fin(m.dd)) return null;
  const w = normalizeWeights(opts.weights);
  // 沒有虧損交易時 pf 為 null：有獲利才算滿分，全部打平不加分
  const pf = m.pf === null || m.pf === undefined ? (m.net > 0 ? PF_CAP : 1) : Number(m.pf);
  if (Number.isNaN(pf)) return null;
  const pfc = Math.min(pf, PF_CAP);
  return w.pf * (pfc - 1) + w.net * m.net - w.dd * m.dd;
}

/** computeStats() output (R units) -> { trades, pf, net, dd }. */
export function metricsFromStats(stats) {
  const s = stats || {};
  return {
    trades: s.trades ?? 0,
    pf: s.profitFactor ?? null,
    net: s.totalR ?? 0,
    dd: s.maxDrawdownR ?? 0,
  };
}

/** Segment result = metrics + score. kind: 'is' | 'oos' picks the default minimum trade count. */
export function scoreResult(metrics, kind, opts = {}) {
  const minTrades = fin(opts.minTrades)
    ? opts.minTrades
    : (opts.minTradesBy && fin(opts.minTradesBy[kind]) ? opts.minTradesBy[kind] : DEFAULT_MIN_TRADES[kind] ?? DEFAULT_MIN_TRADES.is);
  return {
    score: scoreSegment(metrics, { minTrades, weights: opts.weights }),
    n: metrics?.trades ?? 0,
    pf: metrics?.pf ?? null,
    net: metrics?.net ?? 0,
    dd: metrics?.dd ?? 0,
    ...(metrics?.normalizerFallback ? { normalizerFallback: true } : {}),
  };
}

// ───────────────────────── split by index (signal rules) ─────────────────────────

/** split = floor(n * isRatio); IS = items[0,split), OOS = items[split,n). */
export function splitIndex(n, isRatio = DEFAULT_IS_RATIO) {
  return Math.floor(n * normalizeIsRatio(isRatio));
}

export function splitBarsByIndex(bars, isRatio = DEFAULT_IS_RATIO) {
  const arr = Array.isArray(bars) ? bars : [];
  const split = splitIndex(arr.length, isRatio);
  return { split, is: arr.slice(0, split), oos: arr.slice(split) };
}

// ───────────────────────── split by time (strategy trades) ─────────────────────────

/**
 * T_split = t0 + isRatio * (tLast - t0), t0 = earliest trade entryTime, tLast = last bar time.
 * A trade is IS when entryTime < T_split. Trades without a finite entryTime are dropped (reported in `dropped`).
 * If tLast is missing/not after t0, T_split = t0 (everything is OOS) and `degenerate` is true.
 */
export function splitTradesByTime(trades, tLast, isRatio = DEFAULT_IS_RATIO) {
  const list = Array.isArray(trades) ? trades : [];
  const ok = list.filter((t) => t && fin(t.entryTime));
  const dropped = list.length - ok.length;
  if (!ok.length) return { splitTime: null, t0: null, is: [], oos: [], dropped, degenerate: true };
  let t0 = Infinity;
  for (const t of ok) if (t.entryTime < t0) t0 = t.entryTime;
  const ratio = normalizeIsRatio(isRatio);
  const degenerate = !fin(tLast) || tLast <= t0;
  const splitTime = degenerate ? t0 : t0 + ratio * (tLast - t0);
  const is = [];
  const oos = [];
  for (const t of ok) (t.entryTime < splitTime ? is : oos).push(t);
  return { splitTime, t0, is, oos, dropped, degenerate };
}

// ───────────────────────── strategy trades -> metrics (% units) ─────────────────────────

function median(vals) {
  if (!vals.length) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Metrics for a list of strategy trades { profit } (profit in account currency).
 * NET = sum(profit) / base * 100; DD = max peak-to-trough fall of the cumulative profit curve / base * 100
 * (curve starts at 0, so a loss from the start counts). base = opts.initialCapital when > 0, otherwise the
 * fallback normalizer 10 x median |profit| and `normalizerFallback: true`.
 * PF = gross win / gross loss, null when there is no losing trade.
 */
export function strategyMetrics(trades, opts = {}) {
  const list = (Array.isArray(trades) ? trades : []).filter((t) => t && fin(t.profit));
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const t of list) {
    if (t.profit > 0) grossWin += t.profit;
    else if (t.profit < 0) grossLoss += -t.profit;
    cum += t.profit;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
  }
  let base = Number(opts.initialCapital);
  let normalizerFallback = false;
  if (!(fin(base) && base > 0)) {
    base = 10 * median(list.map((t) => Math.abs(t.profit)));
    normalizerFallback = true;
  }
  const out = {
    trades: list.length,
    pf: grossLoss > 0 ? grossWin / grossLoss : null,
    net: base > 0 ? (cum / base) * 100 : 0,
    dd: base > 0 ? (dd / base) * 100 : 0,
  };
  if (normalizerFallback) out.normalizerFallback = true;
  return out;
}

/**
 * Strategy trades -> { is, oos, split } results, each {score,n,pf,net,dd}.
 * The same base (initial capital or the fallback normalizer computed over ALL trades) is used for both segments.
 */
export function evaluateStrategyTrades(trades, { tLast, isRatio, initialCapital, minTrades, weights } = {}) {
  const sp = splitTradesByTime(trades, tLast, isRatio);
  let base = Number(initialCapital);
  let fallback = false;
  if (!(fin(base) && base > 0)) {
    const all = [...sp.is, ...sp.oos].filter((t) => fin(t.profit));
    base = 10 * median(all.map((t) => Math.abs(t.profit)));
    fallback = true;
  }
  const mk = (list, kind) => {
    const m = strategyMetrics(list, { initialCapital: base > 0 ? base : undefined });
    if (fallback) m.normalizerFallback = true;
    else delete m.normalizerFallback;
    return scoreResult(m, kind, { minTradesBy: minTrades, weights });
  };
  return { is: mk(sp.is, 'is'), oos: mk(sp.oos, 'oos'), split: { time: sp.splitTime, degenerate: sp.degenerate, dropped: sp.dropped } };
}
