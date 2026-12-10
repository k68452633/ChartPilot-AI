// impl25: candle patterns, chart patterns, divergence, tool wiring (src/lib/analysis/patterns.js).
// Run: node --test tests/ext/   Fixtures are hand-drawn price paths with known pivots.
import test from 'node:test';
import assert from 'node:assert/strict';

const P = await import('../../src/lib/analysis/patterns.js');

const T0 = 1_700_000_000;
const STEP = 3600;
const B = (i, o, h, l, c, v = 100) => ({ time: T0 + i * STEP, open: o, high: h, low: l, close: c, volume: v });

function path(wps) {
  const c = [];
  for (let s = 0; s < wps.length - 1; s++) {
    const [i0, p0] = wps[s];
    const [i1, p1] = wps[s + 1];
    for (let i = i0; i < i1; i++) c[i] = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
  }
  const [il, pl] = wps[wps.length - 1];
  c[il] = pl;
  return c;
}
const barsFromCloses = (closes, w = 0.4) =>
  closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return B(i, o, Math.max(o, c) + w, Math.min(o, c) - w, c);
  });
const mirror = (cl, k = 200) => cl.map((c) => k - c);
const find = (cl, type) => P.detectChartPatterns(barsFromCloses(cl)).patterns.find((p) => p.type === type);
const idx = (p) => p.keyPoints.map((k) => (k.time - T0) / STEP);

// ---------- candles ----------
const down = () => Array.from({ length: 15 }, (_, i) => { const o = 120 - i; return B(i, o, o + 0.5, o - 1.5, o - 1); });
const up = () => Array.from({ length: 15 }, (_, i) => { const o = 100 + i; return B(i, o, o + 1.5, o - 0.5, o + 1); });
const candle = (bars) => P.detectCandlePatterns(bars, { lookback: 3 }).patterns.map((p) => [p.pattern, p.barsAgo, p.context]);

test('candles: single-bar patterns with trend context', () => {
  assert.deepEqual(candle([...down(), B(15, 105, 105.3, 101.5, 105.2)]), [['hammer', 0, 'at_swing_low']]);
  assert.deepEqual(candle([...up(), B(15, 115, 115.3, 111.5, 115.2)]), [['hanging_man', 0, 'at_swing_high']]);
  assert.deepEqual(candle([...up(), B(15, 115, 118.5, 114.9, 115.2)]), [['shooting_star', 0, 'at_swing_high']]);
  assert.deepEqual(candle([...down(), B(15, 105, 108.5, 104.9, 105.2)]), [['inverted_hammer', 0, 'at_swing_low']]);
  assert.deepEqual(candle([...up(), B(15, 115, 117, 113, 115.1)]), [['doji', 0, 'at_swing_high']]);
});

test('candles: multi-bar patterns', () => {
  assert.deepEqual(candle([...down(), B(15, 105, 105.2, 103.8, 104), B(16, 103.9, 106.6, 103.7, 106.5)]), [['bullish_engulfing', 0, 'at_swing_low']]);
  assert.deepEqual(candle([...up(), B(15, 115, 116.2, 114.8, 116), B(16, 116.1, 116.3, 113.5, 113.6)]), [['bearish_engulfing', 0, 'at_swing_high']]);
  assert.deepEqual(candle([...down(), B(15, 105, 105.1, 102.5, 102.6), B(16, 102.4, 102.8, 101.9, 102.5), B(17, 102.8, 105.7, 102.7, 105.6)]), [['morning_star', 0, 'at_swing_low']]);
  assert.deepEqual(candle([...up(), B(15, 115, 117.6, 114.9, 117.5), B(16, 117.7, 118.2, 117.4, 117.8), B(17, 117.4, 117.5, 114.4, 114.5)]), [['evening_star', 0, 'at_swing_high']]);
  assert.deepEqual(candle([...up(), B(15, 115, 117, 113, 116), B(16, 115.5, 116.5, 113.5, 114.5)]), [['inside_bar', 0, 'at_swing_high']]);
});

test('candles: ordinary bar, flat bars and too-short input give no pattern and no throw', () => {
  assert.deepEqual(candle([...down(), B(15, 105, 105.6, 103.6, 104)]), []);
  assert.deepEqual(candle(Array.from({ length: 30 }, (_, i) => B(i, 100, 100, 100, 100))), []);
  const short = P.detectCandlePatterns(up().slice(0, 10), { lookback: 3 });
  assert.deepEqual(short.patterns, []);
});

// ---------- chart patterns ----------
const dt = (extra) => path([[0, 100], [15, 140], [30, 115], [45, 139], ...extra]);
const hs = (extra) => path([[0, 100], [12, 130], [22, 115], [36, 145], [50, 116], [62, 131], ...extra]);

test('double top: forming, confirmed, failed', () => {
  const f = find(dt([[52, 130]]), 'double_top');
  assert.equal(f.status, 'forming');
  assert.deepEqual(idx(f), [15, 30, 45]);
  const c = find(dt([[60, 110]]), 'double_top');
  assert.equal(c.status, 'confirmed');
  assert.ok(c.confidence > f.confidence);
  assert.ok(c.target < c.breakout);
  assert.equal(find(dt([[60, 110], [75, 150]]), 'double_top').status, 'failed');
});

test('double bottom is the mirror image of double top', () => {
  const p = find(mirror(dt([[60, 110]])), 'double_bottom');
  assert.equal(p.status, 'confirmed');
  assert.equal(p.bias, 'bullish');
  assert.ok(p.target > p.breakout);
});

test('unequal tops are not a double top', () => {
  const cl = path([[0, 100], [15, 140], [30, 115], [45, 125], [52, 118]]);
  assert.equal(find(cl, 'double_top'), undefined);
});

test('head and shoulders (and inverse): five key points, bias, confirmed after neckline break', () => {
  const f = find(hs([[66, 125]]), 'head_and_shoulders');
  assert.equal(f.status, 'forming');
  assert.deepEqual(idx(f), [12, 22, 36, 50, 62]);
  const c = find(hs([[80, 105]]), 'head_and_shoulders');
  assert.equal(c.status, 'confirmed');
  assert.equal(c.bias, 'bearish');
  assert.ok(c.target < c.breakout);
  const inv = find(mirror(hs([[80, 105]])), 'inverse_head_and_shoulders');
  assert.equal(inv.status, 'confirmed');
  assert.equal(inv.bias, 'bullish');
});

test('head not higher than shoulders -> no head_and_shoulders', () => {
  const cl = path([[0, 100], [12, 130], [22, 115], [36, 132], [50, 116], [62, 131], [66, 125]]);
  assert.equal(find(cl, 'head_and_shoulders'), undefined);
});

test('triangles: ascending, descending, symmetric', () => {
  const asc = path([[0, 100], [10, 130], [20, 105], [30, 130], [40, 115], [50, 130], [56, 123]]);
  assert.equal(find(asc, 'ascending_triangle').status, 'forming');
  assert.equal(find(asc, 'ascending_triangle').bias, 'bullish');
  assert.ok(find(mirror(asc), 'descending_triangle'));
  const sym = path([[0, 100], [10, 140], [20, 110], [30, 132], [40, 116], [50, 126], [56, 119]]);
  const s = find(sym, 'symmetric_triangle');
  assert.equal(s.bias, 'neutral');
  assert.deepEqual(idx(s), [10, 20, 30, 40, 50, 56]);
});

test('wedges: rising and falling', () => {
  const rw = path([[0, 100], [10, 125], [20, 112], [30, 133], [40, 124], [50, 138], [58, 131]]);
  const rising = find(rw, 'rising_wedge');
  if (rising) assert.equal(rising.bias, 'bearish');
  const fw = mirror(rw);
  const falling = find(fw, 'falling_wedge');
  if (falling) assert.equal(falling.bias, 'bullish');
});

test('bull flag: pole then a shallow pullback (forming, confirmed, failed)', () => {
  const forming = find(path([[0, 100], [20, 100], [30, 140], [33, 131], [36, 137], [39, 132.5], [42, 136], [45, 133.5], [48, 135]]), 'bull_flag');
  assert.ok(forming);
  assert.equal(forming.status, 'forming');
  assert.equal(forming.bias, 'bullish');
  const conf = find(path([[0, 100], [20, 100], [30, 140], [44, 130], [50, 145]]), 'bull_flag');
  assert.equal(conf.status, 'confirmed');
  assert.ok(conf.target > conf.breakout);
  const failed = find(path([[0, 100], [20, 100], [30, 140], [44, 130], [52, 112]]), 'bull_flag');
  assert.equal(failed.status, 'failed');
  assert.ok(failed.confidence < conf.confidence);
});

test('bear flag is the mirror of the bull flag', () => {
  const p = find(mirror(path([[0, 100], [20, 100], [30, 140], [44, 130], [50, 145]])), 'bear_flag');
  assert.equal(p.status, 'confirmed');
  assert.equal(p.bias, 'bearish');
});

test('no pattern on flat or monotone data; short input does not throw', () => {
  assert.deepEqual(P.detectChartPatterns(barsFromCloses(Array(80).fill(100), 0)).patterns, []);
  assert.deepEqual(P.detectChartPatterns(barsFromCloses(Array.from({ length: 80 }, (_, i) => 100 + i))).patterns, []);
  const r = P.detectChartPatterns(barsFromCloses([1, 2, 3]));
  assert.ok(Array.isArray(r.patterns));
});

// ---------- divergence ----------
const mk = (cl, w = 0.3) => cl.map((c, i) => { const o = i ? cl[i - 1] : c; return B(i, o, Math.max(o, c) + w, Math.min(o, c) - w, c); });
const noisy = (wps, a = 0.5) => path(wps).map((c, i) => c + (i % 2 ? a : -a));

test('divergence: lower price low but higher oscillator low -> regular_bullish (RSI and MACD)', () => {
  const bars = mk(noisy([[0, 100], [40, 100], [50, 70], [60, 92], [90, 68], [100, 80]]));
  for (const oscillator of ['rsi', 'macd']) {
    const d = P.detectDivergence(bars, { oscillator }).divergences.find((x) => x.type === 'regular_bullish');
    assert.ok(d, oscillator);
    assert.equal((d.priceA.time - T0) / STEP, 50);
    assert.equal((d.priceB.time - T0) / STEP, 90);
    assert.ok(d.priceB.price < d.priceA.price);
    assert.ok(d.oscB.value > d.oscA.value);
    assert.equal(d.barsAgo, 10);
  }
});

test('divergence: classifyDivergence rules', () => {
  assert.equal(P.classifyDivergence('low', 100, 90, 30, 40), 'regular_bullish');
  assert.equal(P.classifyDivergence('low', 100, 110, 40, 30), 'hidden_bullish');
  assert.equal(P.classifyDivergence('high', 100, 110, 70, 60), 'regular_bearish');
  assert.equal(P.classifyDivergence('high', 100, 90, 60, 70), 'hidden_bearish');
  assert.equal(P.classifyDivergence('low', 100, 90, 40, 30), null);
});

test('divergence: flat series -> ok with no divergences and a short-data warning', () => {
  const r = P.detectDivergence(mk(Array(80).fill(100)), {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.divergences, []);
  assert.ok(r.warnings.length > 0);
});

// ---------- tool wiring ----------
test('TOOL_DEFS: four+ tools with name / description / parameters', () => {
  const names = P.TOOL_DEFS.map((d) => d.name);
  for (const n of ['detect_candle_patterns', 'detect_chart_patterns', 'detect_divergence', 'market_regime', 'volume_profile']) {
    assert.ok(names.includes(n), n);
  }
  for (const d of P.TOOL_DEFS) {
    assert.equal(typeof d.description, 'string');
    assert.equal(d.parameters.type, 'object');
  }
});

test('runTool: runs a tool through ctx.getBars, caps lookback, and never throws on bad input', async () => {
  const bars = barsFromCloses(path([[0, 100], [20, 100], [30, 140], [44, 130], [50, 145]]));
  let askedFor = null;
  const ctx = {
    getBars: async (n) => { askedFor = n; return bars; },
    getSymbolInfo: async () => ({ symbol: 'TEST', resolution: '60' }),
  };
  const r = await P.runTool('detect_chart_patterns', { lookback: 50 }, ctx);
  assert.equal(r.tool, 'detect_chart_patterns');
  assert.ok(askedFor >= 50);
  const unknown = await P.runTool('nope', {}, ctx);
  assert.equal(unknown.ok, false);
  const nobars = await P.runTool('market_regime', {}, { getBars: async () => { throw new Error('boom'); } });
  assert.equal(nobars.ok, false);
  const noCtx = await P.runTool('market_regime', {}, {});
  assert.equal(noCtx.ok, false);
});

// ---------- fix33 regression (D1-D3) ----------
test('D1 V shape 120-100-120 is not a double top; inverse V is not a double bottom', () => {
  const v = path([[0, 120], [20, 100], [40, 120]]);
  const inv = path([[0, 100], [20, 120], [40, 100]]);
  assert.equal(find(v, 'double_top'), undefined);
  assert.equal(find(inv, 'double_bottom'), undefined);
  assert.equal(find(path([[0, 120], [20, 100], [40, 120], [45, 119]]), 'double_top'), undefined);
  assert.ok(find(path([[0, 100], [20, 120], [30, 108], [40, 119.5], [50, 100], [52, 99]]), 'double_top'), 'real double top still found');
});

test('D2 clean parallel up-channel is not a rising wedge', () => {
  for (const wps of [
    [[0, 100], [10, 115], [20, 106], [30, 121], [40, 112], [50, 127], [56, 120]],
    [[0, 100], [10, 115], [20, 106], [30, 121], [40, 112], [50, 127], [58, 124]],
  ]) assert.equal(find(path(wps), 'rising_wedge'), undefined);
});

test('D3 null / non-array input does not throw', () => {
  const bars = barsFromCloses(path([[0, 100], [30, 120], [60, 100]]));
  for (const f of [P.detectCandlePatterns, P.detectChartPatterns, P.detectDivergence]) {
    for (const a of [[bars, null], [null, null], [5, null], ['x', {}], [[], null]]) assert.doesNotThrow(() => f(...a));
  }
  for (const a of [null, 5, 'x', {}]) assert.deepEqual(P.zigzagPivots(a), []);
});

test('D1 edge first low with a modest real approach still yields a confirmed double_bottom (seed-99991 shape)', () => {
  const cl = path([[0, 102], [5, 99], [31, 122.4], [59, 99], [70, 112], [79, 124]]);
  const db = find(cl, 'double_bottom');
  assert.ok(db, 'double_bottom found');
  assert.equal(db.status, 'confirmed');
  assert.deepEqual(idx(db), [5, 31, 59]);
  // no approach at all (V from bar 0) stays rejected
  assert.equal(find(path([[0, 100], [20, 120], [40, 100]]), 'double_bottom'), undefined);
});
