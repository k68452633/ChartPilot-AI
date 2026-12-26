// impl29: src/lib/analysis/popular.js. Run: node --test tests/ext/analysis-popular.test.mjs
// Expected numbers come from (a) hand calculations (steps in the comments) or (b) an independent pure-python
// reference (REF below; same formulas, separate code, same LCG-generated bars), never from running popular.js.
import test from 'node:test';
import assert from 'node:assert/strict';

const P = await import('../../src/lib/analysis/popular.js');

const near = (a, b, eps = 1e-6, msg = '') =>
  assert.ok(typeof a === 'number' && Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);
const nearOrNull = (a, b, eps = 1e-6, msg = '') => (b == null ? assert.equal(a, null, msg) : near(a, b, eps, msg));
const sigPairs = (sigs) => sigs.map((s) => [s.index, s.type]);

// ---- deterministic random-walk bars (LCG; python replicates it exactly) ----
function genBars(n = 300) {
  let x = 12345n;
  const u = () => {
    x = (x * 1103515245n + 12345n) % 2147483648n;
    return Number(x) / 2147483648;
  };
  const bars = [];
  let pc = 100.0;
  for (let i = 0; i < n; i++) {
    const c = pc + (u() - 0.5) * 3 + (i % 60 < 30 ? 0.1 : -0.1);
    const o = pc;
    const h = Math.max(o, c) + u() * 1.0;
    const l = Math.min(o, c) - u() * 1.0;
    bars.push({ time: 1700000000 + i * 3600, open: o, high: h, low: l, close: c, volume: 1000 });
    pc = c;
  }
  return bars;
}
// bars from mids: range exactly 2 (high = mid+1, low = mid-1), close = mid. When mid changes <= 1 per bar, TR = 2 exactly.
const midBars = (mids, half = 1) => mids.map((m, i) => ({ time: 1700000000 + i * 60, open: m, high: m + half, low: m - half, close: m, volume: 1 }));

const REF = {"ut":{"stop":[108.29675925830891,98.31594628771693,104.7062046973463],"sig":[[33,"sell"],[43,"buy"],[47,"sell"],[49,"buy"],[63,"sell"],[66,"buy"],[74,"sell"],[83,"buy"],[88,"sell"],[105,"buy"],[112,"sell"],[122,"buy"],[127,"sell"],[134,"buy"],[138,"sell"],[142,"buy"],[146,"sell"],[150,"buy"],[156,"sell"],[163,"buy"],[168,"sell"],[175,"buy"],[185,"sell"],[191,"buy"],[214,"sell"],[234,"buy"],[242,"sell"],[246,"buy"],[263,"sell"],[268,"buy"],[279,"sell"]]},"wt":{"wt1":[68.47438084668029,-13.810938735663893,-58.85361828045952],"wt2":[60.274074644161665,-15.812519991092241,-55.18477838172624],"sig":[[43,"bull_cross"],[47,"bear_cross"],[50,"bull_cross"],[52,"bear_cross"],[54,"bull_cross"],[62,"sell_ob"],[67,"bull_cross"],[72,"sell_ob"],[83,"bull_cross"],[88,"bear_cross"],[104,"buy_os"],[112,"bear_cross"],[119,"buy_os"],[127,"bear_cross"],[133,"buy_os"],[146,"bear_cross"],[150,"bull_cross"],[156,"bear_cross"],[160,"bull_cross"],[164,"bear_cross"],[166,"bull_cross"],[167,"bear_cross"],[175,"bull_cross"],[186,"bear_cross"],[191,"bull_cross"],[200,"bear_cross"],[203,"bull_cross"],[212,"sell_ob"],[234,"bull_cross"],[242,"bear_cross"],[246,"bull_cross"],[259,"bear_cross"],[268,"bull_cross"],[275,"bear_cross"],[277,"bull_cross"],[278,"bear_cross"],[295,"bull_cross"],[296,"bear_cross"]]},"ce":{"ls":[105.52177107497756,96.28878643478981,104.69741450370907],"ss":[108.36154068777624,101.39988147632025,107.40626638010446],"dir":[1,-1,-1],"sig":[[89,"sell"],[177,"buy"],[221,"sell"],[249,"buy"],[285,"sell"]]},"hull":{"h":[null,98.45891471476907,104.54358584414013],"sig":[[78,"turn_down"],[87,"turn_up"],[88,"turn_down"],[139,"turn_up"],[159,"turn_down"],[179,"turn_up"],[218,"turn_down"],[247,"turn_up"],[280,"turn_down"]]},"sqz":{"val":[2.4355130660966786,0.690224510658007,-2.556330578962083],"state":["off","on","off"],"sig":[[45,"mom_cross_up"],[47,"mom_cross_down"],[48,"mom_cross_up"],[58,"release_bull"],[78,"mom_cross_down"],[98,"release_bear"],[141,"mom_cross_up"],[157,"mom_cross_down"],[172,"release_bear"],[174,"release_bear"],[178,"release_bear"],[179,"mom_cross_up"],[206,"release_bull"],[220,"mom_cross_down"],[244,"mom_cross_up"],[249,"release_bull"],[281,"mom_cross_down"],[287,"release_bear"]]},"nw":{"mid":[106.76280286691146,99.33181243739833,104.51464466629133],"up":[109.49792025916672,102.6365344869127,108.36457872393626],"lo":[104.0276854746562,96.02709038788396,100.6647106086464],"sig":[[58,"cross_above_upper"],[69,"cross_above_upper"],[100,"cross_below_lower"],[115,"cross_below_lower"],[180,"cross_above_upper"]]},"nw50":{"mid":[106.76280286691146,99.33181243739833,104.51464466629133],"up":[109.64608741239583,103.07201315706769,108.10047399280843],"lo":[103.87951832142708,95.59161171772897,100.92881533977423],"sig":[[59,"cross_above_upper"],[69,"cross_above_upper"],[116,"cross_below_lower"],[180,"cross_above_upper"]]},"nw15":{"up":[108.13036156303909,100.98417346215551,106.4396116951138],"lo":[105.39524417078383,97.67945141264114,102.58967763746887],"sig":[[45,"cross_above_upper"],[50,"cross_above_upper"],[55,"cross_above_upper"],[67,"cross_above_upper"],[76,"cross_below_lower"],[78,"cross_below_lower"],[85,"cross_above_upper"],[89,"cross_below_lower"],[96,"cross_below_lower"],[98,"cross_below_lower"],[113,"cross_below_lower"],[127,"cross_below_lower"],[131,"cross_below_lower"],[143,"cross_above_upper"],[147,"cross_below_lower"],[170,"cross_below_lower"],[177,"cross_above_upper"],[192,"cross_above_upper"],[203,"cross_above_upper"],[205,"cross_above_upper"],[221,"cross_below_lower"],[228,"cross_below_lower"],[232,"cross_below_lower"],[248,"cross_above_upper"],[253,"cross_above_upper"],[281,"cross_below_lower"],[285,"cross_below_lower"],[290,"cross_below_lower"]]},"sr":[{"bottom":96.55920151742168,"top":96.6600510512477,"pivots":2,"touches":2,"score":42},{"bottom":100.83630200689655,"top":101.54560392871485,"pivots":2,"touches":31,"score":71},{"bottom":105.50370144043103,"top":106.08138726158052,"pivots":2,"touches":42,"score":82},{"bottom":110.43064903775218,"top":111.23563232487052,"pivots":2,"touches":9,"score":49}],"srsig":[[204,"break_down",106.08138726158052],[206,"break_up",106.86771468082432],[215,"break_down",106.08138726158052],[218,"break_down",106.08138726158052],[249,"break_up",106.86771468082432],[252,"break_down",106.08138726158052],[253,"break_up",106.86771468082432],[267,"break_up",106.86771468082432],[285,"break_down",105.50370144043103],[289,"break_down",105.50370144043103]],"tl":{"up":{"i":277,"p":110.43064903775218,"s":0.11826938218150837,"br":false},"lo":{"i":233,"p":100.83630200689655,"s":0.11699983363722266,"br":true},"sig":[[78,"break_down"],[85,"break_up"],[147,"break_down"],[160,"break_up"],[164,"break_down"],[232,"break_down"],[249,"break_up"],[281,"break_down"]]}};
const B = genBars(300);
const PROBE = [59, 150, 299];

// ------------------------------------------------------------------ helpers
test('U1 helpers: sma/ema/rma/wma/stdev/highest/lowest/linreg/trueRange (hand values)', () => {
  assert.deepEqual(P.sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  // ema(3): seed = mean(1,2,3) = 2 at i=2; alpha .5: i3 = 2+.5*(4-2) = 3 ; i4 = 3+.5*(5-3) = 4
  assert.deepEqual(P.ema([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  // rma(2): seed mean(2,4)=3 ; alpha .5: 3+.5*(6-3)=4.5 ; 4.5+.5*(8-4.5)=6.25
  assert.deepEqual(P.rma([2, 4, 6, 8], 2), [null, 3, 4.5, 6.25]);
  // wma(3) of [1,2,3,4]: i2 = (1*1+2*2+3*3)/6 = 14/6 ; i3 = (1*2+2*3+3*4)/6 = 20/6
  const w = P.wma([1, 2, 3, 4], 3);
  assert.equal(w[0], null); assert.equal(w[1], null);
  near(w[2], 14 / 6); near(w[3], 20 / 6);
  assert.deepEqual(P.stdev([1, 3], 2), [null, 1]); // mean 2, population variance (1+1)/2 = 1
  assert.deepEqual(P.highest([1, 5, 2, 4], 2), [null, 5, 5, 4]);
  assert.deepEqual(P.lowest([3, 5, 2, 4], 2), [null, 3, 2, 2]);
  // linreg([1,2,4],3): mean y 7/3, slope (-1*(1-7/3) + 0 + 1*(4-7/3))/2 = 1.5, endpoint = 7/3 + 1.5*1
  near(P.linreg([1, 2, 4], 3)[2], 7 / 3 + 1.5);
  // gaps (nulls) poison only windows containing them
  assert.deepEqual(P.sma([1, null, 3, 4], 2), [null, null, null, 3.5]);
  // trueRange: bar0 = 10-8 = 2 ; bar1 = max(12-9, |12-9|, |9-9|) = 3
  assert.deepEqual(P.trueRange([{ high: 10, low: 8, close: 9 }, { high: 12, low: 9, close: 11 }]), [2, 3]);
});

test('U1 cleanBars drops bad rows, sorts, de-duplicates times', () => {
  const r = P.cleanBars([
    { time: 3, open: 1, high: 2, low: 0, close: 1, volume: 5 },
    { time: 1, open: 1, high: 2, low: 0, close: 1 },
    { time: 1, open: 9, high: 9, low: 9, close: 9 },
    { time: 2, open: 'x', high: 2, low: 0, close: 1 },
    null,
  ]);
  assert.deepEqual(r.map((b) => b.time), [1, 3]);
  assert.equal(r[0].close, 9); // later duplicate wins
  assert.equal(r[0].volume, 0);
});

// ------------------------------------------------------------------ UT Bot
// mids [100,100,100,101,102,103,104,103,102,101,100,99,104], c=3, a=1. TR=2 for i0..11 -> ATR(3)=2 from i2.
// i12: mid jumps to 104 (high 105, low 103, pc 99): TR = max(2, 6, 4) = 6 ; ATR = (2*2+6)/3 = 10/3.
// stops: i2 98 (first = close-2) ; i3 99 ; i4 100 ; i5 101 ; i6 102 ; i7 max(102,103-2)=102 ;
//   i8 close 102 == prev stop -> else branch stop = 102+2 = 104, close<stop && pc 103>=102 -> SELL ;
//   i9 min(104,101+2)=103 ; i10 102 ; i11 101 ; i12 close 104 > 101 but pc 99 < 101 -> stop = 104-10/3, pc 99 <= 101 -> BUY.
test('U1 UT Bot hand fixture: stops, sell at i8, buy at i12', () => {
  const b = midBars([100, 100, 100, 101, 102, 103, 104, 103, 102, 101, 100, 99, 104]);
  const r = P.utBot(b, { a: 1, c: 3 });
  const exp = [null, null, 98, 99, 100, 101, 102, 102, 104, 103, 102, 101, 104 - 10 / 3];
  exp.forEach((e, i) => nearOrNull(r.stop[i], e, 1e-9, `stop[${i}]`));
  assert.deepEqual(sigPairs(r.signals), [[8, 'sell'], [12, 'buy']]);
  assert.equal(r.signals[0].time, b[8].time);
  near(r.signals[1].stop, 104 - 10 / 3, 1e-9);
  assert.equal(r.dir[7], 1); assert.equal(r.dir[8], -1); assert.equal(r.dir[12], 1);
});

test('U1 UT Bot vs python reference (300 random-walk bars, a=1 c=10)', () => {
  const r = P.utBot(B, { a: 1, c: 10 });
  PROBE.forEach((idx, k) => near(r.stop[idx], REF.ut.stop[k], 1e-6, `stop@${idx}`));
  assert.deepEqual(sigPairs(r.signals), REF.ut.sig);
});

// ------------------------------------------------------------------ WaveTrend
test('U1 WaveTrend vs python reference', () => {
  const r = P.waveTrend(B);
  PROBE.forEach((idx, k) => {
    near(r.wt1[idx], REF.wt.wt1[k], 1e-6, `wt1@${idx}`);
    near(r.wt2[idx], REF.wt.wt2[k], 1e-6, `wt2@${idx}`);
  });
  assert.deepEqual(sigPairs(r.signals), REF.wt.sig);
  assert.ok(r.signals.some((s) => s.type === 'sell_ob') && r.signals.some((s) => s.type === 'buy_os' || s.type === 'bull_cross'));
});

test('U1 WaveTrend flat bars: d = 0 -> ci = 0, no NaN, no signals', () => {
  const flat = midBars(new Array(80).fill(100), 0);
  const r = P.waveTrend(flat);
  assert.equal(r.signals.length, 0);
  const last = r.wt1[79];
  assert.equal(last, 0);
  assert.equal(r.wt2[79], 0);
});

// ------------------------------------------------------------------ Chandelier Exit
// mids [100,100,100,101,102,103,102,101,100], period 3, mult 1, ATR = 2 all along; high = mid+1, low = mid-1.
// long = HH-2 (ratchets up while prev close > prev long), short = LL+2 (ratchets down while prev close < prev short).
//   i2: HH 101 LL 99  -> long 99,  short 101, dir 1 (first value)
//   i3: HH 102 LL 99  -> long 100, short 101 ; close 101 not > prev short 101, not < prev long 99 -> keep 1
//   i4: HH 103 LL 99  -> long 101, short 101 ; close 102 > 101 -> 1
//   i5: HH 104 LL 100 -> long 102, short 102 ; close 103 > prev short 101 -> 1
//   i6: HH 104 LL 101 -> long 102, short 103 ; close 102 not > prev short 102, not < prev long 102 -> keep 1 (no signal)
//   i7: HH 104 LL 100 -> long 102, short min(102, prev 103) = 102 ; close 101 < prev long 102 -> -1  => SELL, stop = short 102
//   i8: HH 103 LL 99  -> long 101, short min(101, prev 102) = 101 ; close 100 < prev long 102 -> -1
test('U1 Chandelier Exit hand fixture', () => {
  const b = midBars([100, 100, 100, 101, 102, 103, 102, 101, 100]);
  const r = P.chandelierExit(b, { period: 3, mult: 1 });
  const L = [99, 100, 101, 102, 102, 102, 101];
  const S = [101, 101, 101, 102, 103, 102, 101];
  const D = [1, 1, 1, 1, 1, -1, -1];
  for (let k = 0; k < 7; k++) {
    near(r.longStop[k + 2], L[k], 1e-9, `long[${k + 2}]`);
    near(r.shortStop[k + 2], S[k], 1e-9, `short[${k + 2}]`);
    assert.equal(r.dir[k + 2], D[k], `dir[${k + 2}]`);
  }
  assert.equal(r.longStop[1], null);
  assert.deepEqual(sigPairs(r.signals), [[7, 'sell']]);
  near(r.signals[0].stop, 102);
});

test('U1 Chandelier Exit vs python reference (22, 3)', () => {
  const r = P.chandelierExit(B, { period: 22, mult: 3 });
  PROBE.forEach((idx, k) => {
    near(r.longStop[idx], REF.ce.ls[k], 1e-6, `long@${idx}`);
    near(r.shortStop[idx], REF.ce.ss[k], 1e-6, `short@${idx}`);
    assert.equal(r.dir[idx], REF.ce.dir[k]);
  });
  assert.deepEqual(sigPairs(r.signals), REF.ce.sig);
});

// ------------------------------------------------------------------ Hull
// closes 1..6, n=4: half=2, sqrt=2. wma2 = [-,5/3,8/3,11/3,14/3,17/3], wma4 = [-,-,-,3,4,5],
// diff = 2*wma2 - wma4 = [13/3,16/3,19/3] at i3..5 ; hull = wma(diff,2): i4 = (13/3+2*16/3)/3 = 5 ; i5 = (16/3+2*19/3)/3 = 6.
test('U1 Hull hand fixture: linear data has zero lag', () => {
  const h = P.hullSeries([1, 2, 3, 4, 5, 6], 4);
  assert.deepEqual(h.slice(0, 4), [null, null, null, null]);
  near(h[4], 5); near(h[5], 6);
});

test('U1 Hull MA vs python reference (n=55)', () => {
  const r = P.hullMa(B, { n: 55 });
  PROBE.forEach((idx, k) => nearOrNull(r.hull[idx], REF.hull.h[k], 1e-6, `hull@${idx}`));
  assert.deepEqual(sigPairs(r.signals), REF.hull.sig);
});

// ------------------------------------------------------------------ Squeeze Momentum
test('U1 Squeeze Momentum vs python reference', () => {
  const r = P.squeezeMomentum(B);
  PROBE.forEach((idx, k) => {
    near(r.val[idx], REF.sqz.val[k], 1e-6, `val@${idx}`);
    assert.equal(r.state[idx], REF.sqz.state[k], `state@${idx}`);
  });
  assert.deepEqual(sigPairs(r.signals), REF.sqz.sig);
  assert.ok(r.signals.some((s) => s.type.startsWith('release')));
});

test('U1 Squeeze flat bars: BB == KC -> state none, momentum 0', () => {
  const r = P.squeezeMomentum(midBars(new Array(60).fill(100), 0));
  assert.equal(r.state[59], 'none');
  near(r.val[59], 0, 1e-12);
  assert.equal(r.signals.length, 0);
});

// ------------------------------------------------------------------ Nadaraya-Watson
test('U1 NW hand fixture: endpoint kernel on two bars (h=1)', () => {
  const b = midBars([10, 20]);
  const r = P.nadarayaWatson(b, { h: 1, mult: 3, win: 200 });
  near(r.mid[0], 10);
  const w1 = Math.exp(-0.5); // k=1, h=1
  near(r.mid[1], (20 + w1 * 10) / (1 + w1), 1e-12);
  assert.equal(r.upper[1], null); // fewer than 30 samples -> no envelope yet
});

test('U1 NW constant series: zero error -> upper == lower == mid', () => {
  const r = P.nadarayaWatson(midBars(new Array(60).fill(50), 0), { h: 8, mult: 3, win: 20 });
  near(r.mid[59], 50, 1e-9); near(r.upper[59], 50, 1e-9); near(r.lower[59], 50, 1e-9);
});

test('U1 NW envelope vs python reference (win 200 / win 50 / mult 1.5)', () => {
  const a = P.nadarayaWatson(B, { h: 8, mult: 3, win: 200 });
  PROBE.forEach((idx, k) => {
    near(a.mid[idx], REF.nw.mid[k], 1e-6);
    nearOrNull(a.upper[idx], REF.nw.up[k], 1e-6);
    nearOrNull(a.lower[idx], REF.nw.lo[k], 1e-6);
  });
  assert.deepEqual(sigPairs(a.signals), REF.nw.sig);
  const b = P.nadarayaWatson(B, { h: 8, mult: 3, win: 50 });
  PROBE.forEach((idx, k) => { nearOrNull(b.upper[idx], REF.nw50.up[k]); nearOrNull(b.lower[idx], REF.nw50.lo[k]); });
  assert.deepEqual(sigPairs(b.signals), REF.nw50.sig);
  const c = P.nadarayaWatson(B, { h: 8, mult: 1.5, win: 200 });
  PROBE.forEach((idx, k) => { nearOrNull(c.upper[idx], REF.nw15.up[k]); nearOrNull(c.lower[idx], REF.nw15.lo[k]); });
  assert.deepEqual(sigPairs(c.signals), REF.nw15.sig);
});

// ------------------------------------------------------------------ S/R channels
// period 2, widthPct 15. mids i0..14: 50 51 55 52 51 50 51 55 52 51 50 49 50 51 52 ; high = m+.5, low = m-.5
// pivot highs: i2, i7 (both 55.5). pivot lows: i5 (49.5), i11 (48.5). window high 55.5, low 48.5 -> range 7 -> maxW = 1.05.
// highs cluster width 0 -> [55.5,55.5], 2 pivots, touches = bars with high or low == 55.5 -> i2, i7 = 2, score 42.
// lows cluster width 1 <= 1.05 -> [48.5,49.5], 2 pivots, touches: lows in range i0,i5,i10,i11,i12 (i11's high 49.5 is the same bar) = 5, score 45.
// highs cannot absorb lows (width 7). Sorted ascending by price.
test('U1 S/R channels hand fixture', () => {
  const mids = [50, 51, 55, 52, 51, 50, 51, 55, 52, 51, 50, 49, 50, 51, 52];
  const b = mids.map((m, i) => ({ time: 1000 + i * 60, open: m, high: m + 0.5, low: m - 0.5, close: m, volume: 1 }));
  const ch = P.srChannels(b, { period: 2, widthPct: 15 });
  assert.equal(ch.length, 2);
  assert.deepEqual(
    ch.map((c) => [c.bottom, c.top, c.pivots, c.touches, c.score]),
    [[48.5, 49.5, 2, 5, 45], [55.5, 55.5, 2, 2, 42]]
  );
  // narrower width: lows (width 1) no longer cluster, only the highs channel survives
  const narrow = P.srChannels(b, { period: 2, widthPct: 5 });
  assert.deepEqual(narrow.map((c) => [c.bottom, c.top, c.pivots]), [[55.5, 55.5, 2]]);
  // too few bars
  assert.deepEqual(P.srChannels(b.slice(0, 4), { period: 2 }), []);
});

test('U1 S/R channels + causal break signals vs python reference', () => {
  const ch = P.srChannels(B);
  assert.equal(ch.length, REF.sr.length);
  ch.forEach((c, i) => {
    near(c.bottom, REF.sr[i].bottom); near(c.top, REF.sr[i].top);
    assert.equal(c.pivots, REF.sr[i].pivots); assert.equal(c.touches, REF.sr[i].touches); assert.equal(c.score, REF.sr[i].score);
  });
  const sg = P.srSignals(B, {}, 200);
  assert.equal(sg.length, REF.srsig.length);
  sg.forEach((s, i) => {
    assert.equal(s.index, REF.srsig[i][0]); assert.equal(s.type, REF.srsig[i][1]); near(s.level, REF.srsig[i][2]);
    assert.equal(s.time, B[s.index].time);
  });
});

// ------------------------------------------------------------------ Trendlines with breaks
// length 3, mult 1, mids i0..16: 100 101 102 103 102 101 100 99 98 97 98 99 100 101 102 103 104 (TR = 2, ATR = 2 -> slope = 2/3 per bar)
// pivot high i3 (high 104) confirmed at i6 ; line 104 - (2/3)(k-3) ; close>line first at k=11 (99 > 98.6667; k=10: 98 < 99.3333)
// pivot low i9 (low 96) confirmed at i12 ; line 96 + (2/3)(k-9) stays below price up to i16 -> not broken
test('U1 Trendlines hand fixture: resistance break at i11, support intact', () => {
  const mids = [100, 101, 102, 103, 102, 101, 100, 99, 98, 97, 98, 99, 100, 101, 102, 103, 104];
  const b = midBars(mids);
  const r = P.trendlines(b, { length: 3, mult: 1 });
  assert.equal(r.upper.index, 3); near(r.upper.price, 104); near(r.upper.slope, 2 / 3, 1e-12);
  assert.equal(r.upper.broken, true); assert.equal(r.upper.brokenTime, b[11].time);
  assert.equal(r.lower.index, 9); near(r.lower.price, 96); near(r.lower.slope, 2 / 3, 1e-12);
  assert.equal(r.lower.broken, false);
  assert.equal(r.signals.length, 1);
  const s = r.signals[0];
  assert.equal(s.index, 11); assert.equal(s.type, 'break_up'); assert.equal(s.time, b[11].time);
  near(s.level, 104 - (2 / 3) * 8, 1e-9); near(s.price, 99);
});

test('U1 Trendlines vs python reference (length 14)', () => {
  const r = P.trendlines(B, { length: 14, mult: 1 });
  assert.deepEqual(sigPairs(r.signals), REF.tl.sig);
  assert.equal(r.upper.index, REF.tl.up.i); near(r.upper.price, REF.tl.up.p); near(r.upper.slope, REF.tl.up.s, 1e-9);
  assert.equal(r.upper.broken, REF.tl.up.br);
  assert.equal(r.lower.index, REF.tl.lo.i); near(r.lower.price, REF.tl.lo.p); near(r.lower.slope, REF.tl.lo.s, 1e-9);
  assert.equal(r.lower.broken, REF.tl.lo.br);
});

// ------------------------------------------------------------------ U2 non-repainting
function assertCausal(name, fn, bars, cuts, key = 'index') {
  const full = fn(bars);
  assert.ok(full.length > 0, `${name}: fixture must produce signals`);
  for (const m of cuts) {
    const part = fn(bars.slice(0, m));
    const exp = full.filter((s) => s[key] < m);
    assert.deepEqual(part, exp, `${name}: prefix ${m} must equal full run restricted to index < ${m}`);
  }
}
const CUTS = [80, 120, 170, 230, 299];

test('U2 every signal carries a bar time that exists in the data', () => {
  const all = {
    ut: P.utBot(B).signals, wt: P.waveTrend(B).signals, ce: P.chandelierExit(B).signals, hull: P.hullMa(B).signals,
    sqz: P.squeezeMomentum(B).signals, nw: P.nadarayaWatson(B).signals, tl: P.trendlines(B).signals, sr: P.srSignals(B, {}, 250),
  };
  const times = new Set(B.map((b) => b.time));
  for (const [k, list] of Object.entries(all)) {
    assert.ok(list.length > 0, `${k} has signals`);
    for (const s of list) {
      assert.ok(times.has(s.time), `${k} signal time ${s.time} is a bar time`);
      assert.equal(B[s.index].time, s.time, `${k} index/time agree`);
    }
  }
});

test('U2 appending/removing future bars never changes past signals (prefix invariance)', () => {
  assertCausal('ut_bot', (b) => P.utBot(b).signals, B, CUTS);
  assertCausal('wavetrend', (b) => P.waveTrend(b).signals, B, CUTS);
  assertCausal('chandelier', (b) => P.chandelierExit(b).signals, B, CUTS);
  assertCausal('hull', (b) => P.hullMa(b).signals, B, CUTS);
  assertCausal('squeeze', (b) => P.squeezeMomentum(b).signals, B, CUTS);
  assertCausal('nw', (b) => P.nadarayaWatson(b).signals, B, CUTS);
  assertCausal('trendlines', (b) => P.trendlines(b).signals, B, CUTS);
  assertCausal('sr_channels', (b) => P.srSignals(b, {}, 0), B.slice(0, 270), [100, 150, 200, 240]);
});

test('U2 rewriting a future bar leaves earlier signals and series values untouched', () => {
  const K = 200;
  const mut = B.map((b) => ({ ...b }));
  mut[K] = { ...mut[K], high: mut[K].high + 7, low: mut[K].low - 7, close: mut[K].close + 5 };
  const pairs = [
    ['ut', (b) => P.utBot(b).signals], ['wt', (b) => P.waveTrend(b).signals], ['ce', (b) => P.chandelierExit(b).signals],
    ['hull', (b) => P.hullMa(b).signals], ['sqz', (b) => P.squeezeMomentum(b).signals],
    ['nw', (b) => P.nadarayaWatson(b).signals], ['tl', (b) => P.trendlines(b).signals],
  ];
  for (const [n, fn] of pairs) assert.deepEqual(fn(mut).filter((s) => s.index < K), fn(B).filter((s) => s.index < K), n);
  const a = P.nadarayaWatson(B); const c = P.nadarayaWatson(mut);
  for (let i = 0; i < K; i++) { assert.equal(a.mid[i], c.mid[i]); assert.equal(a.upper[i], c.upper[i]); }
  const s1 = P.srSignals(B, {}, 150).filter((s) => s.index < K);
  const s2 = P.srSignals(mut, {}, 150).filter((s) => s.index < K);
  assert.deepEqual(s2, s1);
});

test('U2 killzone sweeps are prefix-invariant', () => {
  const full = P.killzoneSessions(B).sweeps;
  assert.ok(full.length > 0);
  for (const m of [100, 160, 220, 299]) {
    const part = P.killzoneSessions(B.slice(0, m)).sweeps;
    const lastT = B[m - 1].time;
    assert.deepEqual(part, full.filter((s) => s.time <= lastT), `cut ${m}`);
  }
});

// ------------------------------------------------------------------ U3 killzones across DST
const utc = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;
const hourly = (fromSec, toSec) => {
  const out = [];
  for (let t = fromSec, i = 0; t < toSec; t += 3600, i++) out.push({ time: t, open: 1000 + i, high: 1000 + i, low: 999 + i, close: 1000 + i, volume: 1 });
  return out;
};

test('U3 nyParts follows New York wall clock (EST -> EDT on 2024-03-10)', () => {
  assert.deepEqual(P.nyParts(utc(2024, 3, 10, 6, 59)), { date: '2024-03-10', hour: 1, minute: 59, minOfDay: 119, time: '01:59' }); // EST
  assert.deepEqual(P.nyParts(utc(2024, 3, 10, 7, 0)), { date: '2024-03-10', hour: 3, minute: 0, minOfDay: 180, time: '03:00' }); // EDT
  assert.equal(P.nyParts(utc(2024, 3, 11, 4, 0)).time, '00:00'); // midnight, never "24:00"
});

test('U3 classifyKillzone: London 02:00 NY is 07:00Z before and 06:00Z after the March change', () => {
  const z = (t) => P.classifyKillzone(t, 0);
  assert.equal(z(utc(2024, 3, 8, 7, 0)).zone, 'london');   // EST 02:00
  assert.equal(z(utc(2024, 3, 8, 6, 59)), null);           // 01:59
  assert.equal(z(utc(2024, 3, 11, 6, 0)).zone, 'london');  // EDT 02:00
  assert.equal(z(utc(2024, 3, 11, 5, 59)), null);          // 01:59
  assert.equal(z(utc(2024, 3, 11, 8, 59)).zone, 'london'); // 04:59 EDT
  assert.equal(z(utc(2024, 3, 11, 9, 0)), null);           // 05:00 end is exclusive
  // NY AM 09:30
  assert.equal(z(utc(2024, 3, 8, 14, 30)).zone, 'ny_am');
  assert.equal(z(utc(2024, 3, 8, 14, 29)), null);
  assert.equal(z(utc(2024, 3, 11, 13, 30)).zone, 'ny_am');
  assert.equal(z(utc(2024, 3, 11, 13, 29)), null);
  // NY PM 13:30-16:00
  assert.equal(z(utc(2024, 3, 11, 17, 30)).zone, 'ny_pm');
  assert.equal(z(utc(2024, 3, 11, 20, 0)), null);
  // Asia 20:00-24:00 belongs to the day it starts on
  const a1 = z(utc(2024, 3, 8, 1, 0));   // Mar 7 20:00 EST
  assert.deepEqual([a1.zone, a1.date], ['asia', '2024-03-07']);
  const a2 = z(utc(2024, 3, 11, 0, 0));  // Mar 10 20:00 EDT
  assert.deepEqual([a2.zone, a2.date], ['asia', '2024-03-10']);
  assert.equal(z(utc(2024, 3, 10, 23, 59)), null); // 19:59 EDT
});

test('U3 classifyKillzone around the November change (EDT -> EST on 2024-11-03)', () => {
  const z = (t) => P.classifyKillzone(t, 0);
  assert.equal(z(utc(2024, 11, 1, 6, 0)).zone, 'london');  // EDT 02:00
  assert.equal(z(utc(2024, 11, 1, 5, 59)), null);
  assert.equal(z(utc(2024, 11, 4, 7, 0)).zone, 'london');  // EST 02:00
  assert.equal(z(utc(2024, 11, 4, 6, 59)), null);
  assert.equal(z(utc(2024, 11, 4, 14, 30)).zone, 'ny_am'); // EST 09:30
  assert.equal(z(utc(2024, 11, 1, 13, 30)).zone, 'ny_am'); // EDT 09:30
});

test('U3 killzoneSessions on hourly bars across 2024-03-10: session high/low use the correct UTC hours', () => {
  const bars = hourly(utc(2024, 3, 7, 0), utc(2024, 3, 13, 0)); // high = 1000 + hours since start (monotonic)
  const r = P.killzoneSessions(bars);
  assert.equal(r.barSec, 3600);
  const find = (date, zone) => r.sessions.find((s) => s.date === date && s.zone === zone);
  // London: Mar 8 (EST) 07,08,09Z ; Mar 11 (EDT) 06,07,08Z ; Mar 10 (DST day, 02:00 does not exist) 07,08Z only (03:00,04:00 EDT)
  const l8 = find('2024-03-08', 'london');
  assert.equal(l8.bars, 3); assert.equal(l8.start, utc(2024, 3, 8, 7)); assert.equal(l8.highTime, utc(2024, 3, 8, 9));
  const l10 = find('2024-03-10', 'london');
  assert.equal(l10.bars, 2); assert.equal(l10.start, utc(2024, 3, 10, 7)); assert.equal(l10.highTime, utc(2024, 3, 10, 8));
  const l11 = find('2024-03-11', 'london');
  assert.equal(l11.bars, 3); assert.equal(l11.start, utc(2024, 3, 11, 6)); assert.equal(l11.highTime, utc(2024, 3, 11, 8));
  // exact numbers: high = 1000 + hours since 2024-03-07T00:00Z
  const hrs = (t) => (t - utc(2024, 3, 7, 0)) / 3600;
  assert.equal(l11.high, 1000 + hrs(utc(2024, 3, 11, 8)));
  assert.equal(l11.low, 999 + hrs(utc(2024, 3, 11, 6)));
  // Asia: Mar 9 20:00 EST = Mar 10 01:00Z..04:00Z (4 bars); Mar 10 20:00 EDT = Mar 11 00:00Z..03:00Z (4 bars)
  const as9 = find('2024-03-09', 'asia'); const as10 = find('2024-03-10', 'asia');
  assert.equal(as9.start, utc(2024, 3, 10, 1)); assert.equal(as9.bars, 4);
  assert.equal(as10.start, utc(2024, 3, 11, 0)); assert.equal(as10.bars, 4);
  // NY AM (09:30-11:00, hourly bars 09:00 and 10:00): Mar 8 = 14Z,15Z ; Mar 11 = 13Z,14Z
  assert.equal(find('2024-03-08', 'ny_am').start, utc(2024, 3, 8, 14));
  assert.equal(find('2024-03-11', 'ny_am').start, utc(2024, 3, 11, 13));
  // monotonic prices: every session sweeps the previous session's high at its first bar, never its low
  assert.equal(r.sweeps.length, r.sessions.length - 1);
  assert.ok(r.sweeps.every((s) => s.type === 'sweep_high'));
});

test('U3 killzoneSessions on hourly bars across 2024-11-03 (fall back)', () => {
  const bars = hourly(utc(2024, 10, 31, 0), utc(2024, 11, 6, 0));
  const r = P.killzoneSessions(bars);
  const find = (date, zone) => r.sessions.find((s) => s.date === date && s.zone === zone);
  const l2 = find('2024-11-02', 'london');   // EDT: 06,07,08Z
  assert.equal(l2.start, utc(2024, 11, 2, 6)); assert.equal(l2.bars, 3); assert.equal(l2.highTime, utc(2024, 11, 2, 8));
  const l4 = find('2024-11-04', 'london');   // EST: 07,08,09Z
  assert.equal(l4.start, utc(2024, 11, 4, 7)); assert.equal(l4.bars, 3); assert.equal(l4.highTime, utc(2024, 11, 4, 9));
  // Nov 3 (the 25-hour day): 02:00 EST is 07:00Z
  const l3 = find('2024-11-03', 'london');
  assert.equal(l3.start, utc(2024, 11, 3, 7)); assert.equal(l3.bars, 3);
});

test('U3 killzones tool output: last 3 NY days, active zone, nyNow', async () => {
  const bars = hourly(utc(2024, 3, 7, 0), utc(2024, 3, 11, 15)); // last bar opens 2024-03-11T14:00Z = 10:00 EDT
  const out = await P.runTool('compute_popular_indicators', { names: ['killzones'] }, {
    getBars: async () => bars,
    getSymbolInfo: async () => ({ symbol: 'ES1!', resolution: '60' }),
  });
  const k = out.indicators.killzones;
  assert.equal(k.nyNow, '2024-03-11 10:00');
  assert.equal(k.activeZone, 'ny_am');
  const dates = new Set(k.sessions.map((s) => s.d));
  assert.ok(dates.size <= 3 && dates.has('03-11'));
  const live = k.sessions.filter((s) => s.live);
  assert.equal(live.length, 1); assert.equal(live[0].z, 'ny_am');
  assert.ok(JSON.stringify(out).length < 3000);
  // daily bars cannot be mapped to intraday killzones
  const daily = []; for (let i = 0; i < 20; i++) daily.push({ time: utc(2024, 3, 1) + i * 86400, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 });
  const o2 = await P.runTool('compute_popular_indicators', { names: ['killzones'] }, { getBars: async () => daily, getSymbolInfo: async () => ({}) });
  assert.ok(o2.indicators.killzones.error);
});

// ------------------------------------------------------------------ U4 contract
const ctxOf = (bars, info = { symbol: 'TEST', resolution: '60' }) => ({ getBars: async (n) => bars.slice(-n), getSymbolInfo: async () => info });
const walk = (v, f) => { if (v && typeof v === 'object') { for (const x of Object.values(v)) walk(x, f); } else f(v); };

test('U4 TOOL_DEFS follow the module contract', () => {
  assert.ok(Array.isArray(P.TOOL_DEFS) && P.TOOL_DEFS.length >= 1);
  const allowed = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  for (const d of P.TOOL_DEFS) {
    assert.match(d.name, /^[a-z_]+$/);
    assert.ok(/[一-鿿]/.test(d.description), 'description is zh-TW');
    assert.ok(d.description.length < 400);
    assert.equal(d.parameters.type, 'object');
    assert.ok(Array.isArray(d.parameters.required));
    const text = JSON.stringify(d.parameters);
    assert.ok(!/\$ref|oneOf|anyOf|allOf/.test(text));
    for (const prop of Object.values(d.parameters.properties)) {
      assert.ok(allowed.has(prop.type));
      if (prop.type === 'array') assert.ok(allowed.has(prop.items.type));
    }
  }
  assert.equal(P.TOOL_DEFS[0].name, 'compute_popular_indicators');
});

test('U4 runTool: all nine indicators on 500 bars -> JSON under 3000 chars, summary, finite numbers', async () => {
  const big = genBars(500);
  const out = await P.runTool('compute_popular_indicators', {}, ctxOf(big));
  const text = JSON.stringify(out);
  assert.ok(text.length < 3000, `size ${text.length}`);
  assert.equal(out.symbol, 'TEST'); assert.equal(out.resolution, '60'); assert.equal(out.bars, 500);
  assert.equal(typeof out.summary, 'string'); assert.ok(/[一-鿿]/.test(out.summary));
  assert.deepEqual(Object.keys(out.indicators), P.INDICATOR_IDS);
  for (const id of P.INDICATOR_IDS) assert.ok(!out.indicators[id].error, `${id} computed`);
  walk(out, (v) => { if (typeof v === 'number') assert.ok(Number.isFinite(v)); });
  const u = out.indicators.ut_bot;
  assert.ok(['long', 'short'].includes(u.dir));
  for (const ind of ['ut_bot', 'wavetrend', 'chandelier', 'hull', 'squeeze', 'nw_envelope', 'sr_channels', 'trendlines']) {
    for (const s of out.indicators[ind].signals) { assert.ok(Number.isInteger(s.time)); assert.ok(Number.isInteger(s.ago) && s.ago >= 0); }
  }
});

test('U4 runTool: subset, aliases, params override, unknown names -> warning', async () => {
  const out = await P.runTool('compute_popular_indicators', { names: ['UT', 'hma', 'bogus'], params: { ut_bot: { a: 2, c: 5 } } }, ctxOf(B));
  assert.deepEqual(Object.keys(out.indicators), ['ut_bot', 'hull']);
  assert.ok(out.warnings.some((w) => w.includes('bogus')));
  const ref = P.utBot(B, { a: 2, c: 5 });
  near(out.indicators.ut_bot.stop, Number(ref.stop[299].toPrecision(7)), 1e-3);
  const bad = await P.runTool('compute_popular_indicators', { names: ['nope'] }, ctxOf(B));
  assert.ok(bad.error);
  const unk = await P.runTool('other_tool', {}, ctxOf(B));
  assert.ok(unk.error);
});

test('U4 runTool: count is clamped and passed to getBars', async () => {
  const seen = [];
  const ctx = { getBars: async (n) => { seen.push(n); return B; }, getSymbolInfo: async () => ({ symbol: 'X', resolution: '1' }) };
  await P.runTool('compute_popular_indicators', { names: ['hull'], count: 9999 }, ctx);
  await P.runTool('compute_popular_indicators', { names: ['hull'], count: 10 }, ctx);
  await P.runTool('compute_popular_indicators', { names: ['hull'] }, ctx);
  assert.deepEqual(seen, [500, 50, 500]);
});

test('U4 edge: too few bars -> per-indicator error, no throw', async () => {
  const few = B.slice(0, 5);
  const out = await P.runTool('compute_popular_indicators', {}, ctxOf(few));
  for (const id of P.INDICATOR_IDS) { assert.equal(out.indicators[id].error, 'K 線不足', id); assert.ok(out.indicators[id].need > 5); }
  const none = await P.runTool('compute_popular_indicators', {}, ctxOf([]));
  assert.ok(none.error);
});

test('U4 edge: flat bars produce no NaN/Infinity and no signals', async () => {
  const flat = midBars(new Array(300).fill(100), 0);
  const out = await P.runTool('compute_popular_indicators', {}, ctxOf(flat));
  walk(out, (v) => { if (typeof v === 'number') assert.ok(Number.isFinite(v)); });
  assert.ok(JSON.stringify(out).length < 3000);
  for (const id of ['ut_bot', 'wavetrend', 'chandelier', 'hull', 'squeeze', 'nw_envelope', 'sr_channels', 'trendlines']) {
    assert.equal(out.indicators[id].signals.length, 0, id);
  }
});

test('U4 edge: gaps (weekends, missing bars) and unsorted/duplicate input do not break anything', async () => {
  const gapped = B.map((b, i) => ({ ...b, time: b.time + (i >= 100 ? 2 * 86400 : 0) + (i >= 200 ? 7 * 3600 : 0) }));
  const shuffled = [...gapped].reverse();
  shuffled.push({ ...gapped[10] }); // duplicate
  const a = await P.runTool('compute_popular_indicators', {}, ctxOf(gapped));
  const b = await P.runTool('compute_popular_indicators', {}, ctxOf(shuffled));
  assert.ok(JSON.stringify(a).length < 3000);
  assert.deepEqual(b.indicators, a.indicators);
  assert.equal(a.indicators.killzones.error, undefined);
});

test('U4 edge: ctx failures are reported, not thrown', async () => {
  const r = await P.runTool('compute_popular_indicators', {}, { getBars: async () => { throw new Error('boom'); }, getSymbolInfo: async () => { throw new Error('x'); } });
  assert.ok(r.error.includes('boom'));
  const r2 = await P.runTool('compute_popular_indicators', {}, {});
  assert.ok(r2.error);
});

test('U4 pure computePopular works without ctx and stays under budget for several shapes', () => {
  for (const n of [40, 80, 150, 300, 500]) {
    const out = P.computePopular(genBars(n), {});
    assert.ok(JSON.stringify(out).length < 3000, `n=${n} size`);
  }
  const trend = [];
  for (let i = 0; i < 400; i++) { const m = 100 + i * 0.5 + Math.sin(i / 5); trend.push({ time: 1700000000 + i * 900, open: m, high: m + 0.6, low: m - 0.6, close: m + 0.1, volume: 10 }); }
  const out = P.computePopular(trend, { symbol: 'T', resolution: '15' });
  assert.ok(JSON.stringify(out).length < 3000);
  assert.equal(out.indicators.hull.dir, 'up');
});
