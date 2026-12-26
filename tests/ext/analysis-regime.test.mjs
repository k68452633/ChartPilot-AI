// impl25: regime / indicators / volume profile (src/lib/analysis/regime.js). Run: node --test tests/ext/
// Volume-profile numbers were computed by hand (see comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const R = await import('../../src/lib/analysis/regime.js');

const T0 = 1_700_000_000;
const STEP = 3600;
const B = (i, o, h, l, c, v = 100) => ({ time: T0 + i * STEP, open: o, high: h, low: l, close: c, volume: v });
const mk = (cl, w = 0.5) =>
  cl.map((c, i) => {
    const o = i ? cl[i - 1] : c;
    return B(i, o, Math.max(o, c) + w, Math.min(o, c) - w, c);
  });

test('regime: steady uptrend -> trend / up / strong', () => {
  const up = Array.from({ length: 120 }, (_, i) => 100 + i * 0.8 + (i % 2 ? 0.6 : -0.6));
  const r = R.computeRegime(mk(up));
  assert.equal(r.ok, true);
  assert.equal(r.label, 'trend');
  assert.equal(r.direction, 'up');
  assert.equal(r.strength, 'strong');
  assert.ok(r.adx > 40);
  assert.ok(r.emaSlopeAtrPerBar > 0);
  assert.equal(typeof r.summary, 'string');
});

test('regime: mirrored downtrend -> trend / down', () => {
  const dn = Array.from({ length: 120 }, (_, i) => 300 - (100 + i * 0.8 + (i % 2 ? 0.6 : -0.6)));
  const r = R.computeRegime(mk(dn));
  assert.equal(r.label, 'trend');
  assert.equal(r.direction, 'down');
  assert.ok(r.minusDi > r.plusDi);
});

test('regime: choppy sideways -> range / flat', () => {
  const chop = Array.from({ length: 120 }, (_, i) => 100 + ((i * 7) % 5) - 2);
  const r = R.computeRegime(mk(chop));
  assert.equal(r.label, 'range');
  assert.equal(r.direction, 'flat');
  assert.ok(r.adx < 20);
});

test('regime: volatility blow-up at the end -> high_volatility', () => {
  const hv = [
    ...Array.from({ length: 100 }, (_, i) => 100 + Math.sin(i / 3)),
    ...Array.from({ length: 20 }, (_, i) => 100 + (i % 2 ? 9 : -9)),
  ];
  const r = R.computeRegime(mk(hv));
  assert.equal(r.label, 'high_volatility');
  assert.ok(r.atrPercentile >= 90);
});

test('regime: too few bars -> ok:false with a Chinese warning, no throw', () => {
  const r = R.computeRegime(mk(Array.from({ length: 30 }, (_, i) => 100 + i)));
  assert.equal(r.ok, false);
  assert.ok(r.warnings.length > 0);
});

test('regime: perfectly flat zero-range bars do not produce NaN', () => {
  const r = R.computeRegime(mk(Array(100).fill(100), 0));
  assert.equal(r.ok, true);
  assert.equal(r.label, 'range');
  assert.equal(r.atr, 0);
  assert.ok(!JSON.stringify(r).includes('null'));
});

// ---- volume profile, hand fixture ----
// range 0..8, 4 bins of size 2: [0,2) [2,4) [4,6) [6,8]. Each bar spreads its volume over the bins it touches
// in proportion to overlap; expected bin volumes (computed by hand): [20,100,20,30], total 170.
// POC = bin 1 (centre 3), 100/170 = 58.8 %. Value area (70 %) grows from POC to the larger neighbour: 100 + 30 = 130 (76 %)... see asserts.
const VB = [
  { time: 1, open: 1, high: 4, low: 0, close: 3, volume: 40 },
  { time: 2, open: 3, high: 6, low: 2, close: 4, volume: 40 },
  { time: 3, open: 3, high: 4, low: 2, close: 3, volume: 60 },
  { time: 4, open: 7, high: 8, low: 6, close: 7.5, volume: 20 },
  { time: 5, open: 7, high: 7, low: 7, close: 7, volume: 10 },
];

test('volume profile: bins sum to total volume', () => {
  const b = R.buildVolumeBins(VB, 4);
  assert.equal(b.lo, 0);
  assert.equal(b.hi, 8);
  assert.equal(b.binSize, 2);
  assert.deepEqual(b.vols.map((v) => Math.round(v * 1000) / 1000), [20, 100, 20, 30]);
  assert.equal(b.vols.reduce((s, v) => s + v, 0), 170);
});

test('volume profile: POC, value area, LVN and current position', () => {
  const p = R.computeVolumeProfile(VB, { bins: 4 });
  assert.equal(p.ok, true);
  assert.equal(p.poc.price, 3);
  assert.equal(p.poc.volumePct, 58.8);
  assert.equal(p.val, 2);
  assert.equal(p.vah, 6);
  assert.equal(p.rangeLow, 0);
  assert.equal(p.rangeHigh, 8);
  assert.deepEqual(p.lvn.map((x) => x.price), [5]);
  assert.equal(p.currentPosition, 'above_value_area');
});

test('volume profile: all-zero volume -> ok:false with a warning', () => {
  const p = R.computeVolumeProfile(VB.map((b) => ({ ...b, volume: 0 })), { bins: 4 });
  assert.equal(p.ok, false);
  assert.ok(p.warnings.length > 0);
});

test('indicators: rsi of a pure up-move is 100, of a pure down-move is 0', () => {
  const up = R.rsiSeries(Array.from({ length: 30 }, (_, i) => 100 + i), 14);
  const dn = R.rsiSeries(Array.from({ length: 30 }, (_, i) => 100 - i), 14);
  assert.equal(up[29], 100);
  assert.equal(dn[29], 0);
  assert.equal(up[5], null);
});

test('indicators: percentileRank basics', () => {
  assert.equal(R.percentileRank([1, 2, 3, 4], 4) > R.percentileRank([1, 2, 3, 4], 1), true);
  assert.equal(R.percentileRank([], 1), null);
});

// fix33 regression (D3)
test('D3 computeVolumeProfile: bins:"q" falls back to default; null bars do not throw', () => {
  const bars = Array.from({ length: 30 }, (_, i) => B(i, 100 + i, 101 + i, 99 + i, 100.5 + i));
  const a = R.computeVolumeProfile(bars, { bins: 'q' });
  const b = R.computeVolumeProfile(bars, {});
  assert.deepEqual(a, b);
  assert.doesNotThrow(() => R.computeVolumeProfile(bars, null));
  assert.doesNotThrow(() => R.computeVolumeProfile(null, null));
  assert.doesNotThrow(() => R.computeRegime(null, null));
  assert.doesNotThrow(() => R.computeRegime(bars, null));
});
