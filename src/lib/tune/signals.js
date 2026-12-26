/**
 * Pine auto-tune: indicator plot rules -> bool signal array -> backtest (pure, node-testable).
 *
 * rule = { plot, op: cross_above|cross_below|gt|lt|nonzero, ref: <plot name>|<number>, side: 'long'|'short', edge? }
 * series = { [plotName]: Array<number|null> } aligned 1:1 with bars.
 * sig[i] = 1 means "condition true at the close of bar i" (only values at <= i are read), the contract of runBacktestOnSignals.
 * A null / NaN / non-finite value (the plot or its ref) never signals. For cross ops the previous bar must be finite too.
 * gt / lt / nonzero are per-bar truth; rule.edge = true keeps only the first bar of each run (rising edge), like buildSignals thresholds.
 */
import { runBacktestOnSignals, normalizeSpec, computeStats } from '../analysis/backtest.js';
import { splitIndex, normalizeIsRatio, metricsFromStats, scoreResult, DEFAULT_IS_RATIO } from './score.js';

export const SIGNAL_OPS = ['cross_above', 'cross_below', 'gt', 'lt', 'nonzero'];

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** Validate a rule; returns { rule } (normalized) or { error }. */
export function normalizeRule(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  if (typeof r.plot !== 'string' || !r.plot) return { error: 'rule.plot must be a plot name' };
  if (!SIGNAL_OPS.includes(r.op)) return { error: `rule.op must be ${SIGNAL_OPS.join(' / ')}` };
  if (r.side !== 'long' && r.side !== 'short') return { error: "rule.side must be 'long' or 'short'" };
  const out = { plot: r.plot, op: r.op, side: r.side };
  if (r.op !== 'nonzero') {
    if (fin(r.ref)) out.ref = r.ref;
    else if (typeof r.ref === 'string' && r.ref.trim() !== '' && fin(Number(r.ref))) out.ref = Number(r.ref);
    else if (typeof r.ref === 'string' && r.ref) out.ref = r.ref;
    else return { error: 'rule.ref must be a plot name or a number' };
  }
  if (r.edge) out.edge = true;
  return { rule: out };
}

function seriesOf(series, name, n) {
  const s = series && Array.isArray(series[name]) ? series[name] : null;
  return { arr: s, ok: !!s && s.length >= n };
}

/**
 * Build the signal array (Uint8Array, length = bars.length). Unknown plot names throw an Error
 * so a typo is never silently scored as "no trades".
 */
export function buildRuleSignals(bars, series, rule) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const sig = new Uint8Array(n);
  const nr = normalizeRule(rule);
  if (nr.error) throw new Error(nr.error);
  const { plot, op, ref } = nr.rule;
  const a = seriesOf(series, plot, n);
  if (!a.arr) throw new Error(`unknown plot "${plot}"`);
  let b = null;
  const refIsPlot = typeof ref === 'string';
  if (refIsPlot) {
    b = seriesOf(series, ref, n);
    if (!b.arr) throw new Error(`unknown plot "${ref}"`);
  }
  const A = (i) => (i < a.arr.length ? a.arr[i] : null);
  const B = (i) => (refIsPlot ? (i < b.arr.length ? b.arr[i] : null) : ref);
  const cond = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = A(i);
    if (!fin(x)) continue;
    if (op === 'nonzero') {
      cond[i] = x !== 0 ? 1 : 0;
      continue;
    }
    const y = B(i);
    if (!fin(y)) continue;
    if (op === 'gt') cond[i] = x > y ? 1 : 0;
    else if (op === 'lt') cond[i] = x < y ? 1 : 0;
    else {
      if (i === 0) continue;
      const px = A(i - 1);
      const py = B(i - 1);
      if (!fin(px) || !fin(py)) continue;
      if (op === 'cross_above') cond[i] = px <= py && x > y ? 1 : 0;
      else cond[i] = px >= py && x < y ? 1 : 0;
    }
  }
  if (nr.rule.edge && !(op === 'cross_above' || op === 'cross_below')) {
    for (let i = 0; i < n; i++) sig[i] = cond[i] && !(i > 0 && cond[i - 1]) ? 1 : 0;
  } else sig.set(cond);
  return sig;
}

/**
 * Align points [{time, value}] (e.g. a study history) to bars by exact time; missing -> null.
 */
export function alignSeriesByTime(bars, points) {
  const map = new Map();
  for (const p of Array.isArray(points) ? points : []) {
    if (p && fin(p.time)) map.set(p.time, fin(p.value) ? p.value : null);
  }
  return (Array.isArray(bars) ? bars : []).map((b) => (b && map.has(b.time) ? map.get(b.time) : null));
}

const barOk = (b) => b && fin(b.open) && fin(b.high) && fin(b.low) && fin(b.close);

/**
 * Backtest a rule on IS = bars[0,split) and OOS = bars[split,n), split = floor(n*isRatio), separately.
 * Signals are computed once on the full series (they only look backwards) and then sliced; a trade open at the
 * segment end is closed at that segment's last close by the backtest ("end").
 * Bars with a non-finite OHLC are dropped together with their series values.
 * params = { stop:{type,value}, target:{type,value}, maxBars, isRatio, minTrades:{is,oos}, weights }.
 * Returns { is, oos, split, spec } with is/oos = {score,n,pf,net,dd} (R units), or { error }.
 */
export function evaluateRule(bars, series, rule, params = {}) {
  const nr = normalizeRule(rule);
  if (nr.error) return { error: nr.error };
  const keep = [];
  const srcBars = Array.isArray(bars) ? bars : [];
  for (let i = 0; i < srcBars.length; i++) if (barOk(srcBars[i])) keep.push(i);
  const cleanBars = keep.map((i) => srcBars[i]);
  const cleanSeries = {};
  for (const k of Object.keys(series || {})) {
    const s = series[k];
    if (Array.isArray(s)) cleanSeries[k] = keep.map((i) => (i < s.length ? s[i] : null));
  }
  let sig;
  try {
    sig = buildRuleSignals(cleanBars, cleanSeries, nr.rule);
  } catch (e) {
    return { error: e.message };
  }
  // spec: entry is a placeholder (signals are supplied); only side/stop/target/maxBars are used
  const norm = normalizeSpec({
    entry: { type: 'close_above', value: 0 },
    side: nr.rule.side,
    stop: params.stop,
    target: params.target,
    maxBars: params.maxBars,
  });
  if (norm.error) return { error: norm.error };
  const spec = norm.spec;
  const isRatio = normalizeIsRatio(params.isRatio ?? DEFAULT_IS_RATIO);
  const n = cleanBars.length;
  const split = splitIndex(n, isRatio);
  const run = (lo, hi) => {
    const r = runBacktestOnSignals(cleanBars.slice(lo, hi), sig.slice(lo, hi), spec);
    return computeStats(r.trades);
  };
  const mt = params.minTrades || {};
  const mk = (stats, kind) => scoreResult(metricsFromStats(stats), kind, { minTradesBy: mt, weights: params.weights });
  return { is: mk(run(0, split), 'is'), oos: mk(run(split, n), 'oos'), split, spec };
}
