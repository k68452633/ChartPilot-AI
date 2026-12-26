// S10: src/lib/tune/{score,search,signals,source-defaults}.js + runBacktestOnSignals in analysis/backtest.js.
// Run: node --test tests/ext/tune-core.test.mjs
// Expected numbers were derived by hand (steps in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const BT = await import('../../src/lib/analysis/backtest.js');
const SC = await import('../../src/lib/tune/score.js');
const SE = await import('../../src/lib/tune/search.js');
const SG = await import('../../src/lib/tune/signals.js');
const SD = await import('../../src/lib/tune/source-defaults.js');

const near = (a, b, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);

// ───────────── S10-A runBacktestOnSignals ─────────────

function wave(n) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + 5 * Math.sin(i / 4) + (i % 7) * 0.3;
    bars.push({ time: 1000 + i * 60, open: c - 0.4, high: c + 1.2, low: c - 1.3, close: c, volume: 10 });
  }
  return bars;
}

test('S10-A runBacktestOnSignals is exported and runBacktest delegates to it (same trades)', () => {
  assert.equal(typeof BT.runBacktestOnSignals, 'function');
  const bars = wave(300);
  const raw = {
    entry: { type: 'cross_above_ema', period: 10 },
    side: 'long',
    stop: { type: 'atr', value: 1.5 },
    target: { type: 'rr', value: 2 },
    maxBars: 20,
  };
  const norm = BT.normalizeSpec(raw);
  const a = BT.runBacktest(bars, raw);
  const b = BT.runBacktestOnSignals(bars, BT.buildSignals(bars, norm.spec.entry), norm.spec);
  assert.ok(a.trades.length > 3, 'fixture must produce trades');
  assert.deepEqual(b.trades, a.trades);
  assert.equal(b.bars, a.bars);
});

test('S10-A runBacktest keeps its error / short-input contract', () => {
  assert.ok(BT.runBacktest(wave(50), { side: 'long' }).error);
  const r = BT.runBacktest(wave(2), {
    entry: { type: 'close_above', value: 1 },
    side: 'long',
    stop: { type: 'pct', value: 1 },
    target: { type: 'pct', value: 1 },
  });
  assert.deepEqual(r.trades, []);
  assert.equal(r.bars, 2);
});

test('S10-A runBacktestOnSignals honours an externally supplied signal (hand-made trade)', () => {
  // signal on bar 1 -> enter bar 2 open 100; stop 99 (points 1), target 102 (points 2); bar 3 high 102.5 -> target at 102 => r = +2
  const bars = [
    { time: 1, open: 100, high: 100.5, low: 99.5, close: 100 },
    { time: 2, open: 100, high: 100.5, low: 99.5, close: 100 },
    { time: 3, open: 100, high: 100.5, low: 99.5, close: 100 },
    { time: 4, open: 100, high: 102.5, low: 99.5, close: 102 },
    { time: 5, open: 102, high: 103, low: 101, close: 102 },
  ];
  const spec = BT.normalizeSpec({
    entry: { type: 'close_above', value: 0 },
    side: 'long',
    stop: { type: 'points', value: 1 },
    target: { type: 'points', value: 2 },
  }).spec;
  const r = BT.runBacktestOnSignals(bars, [0, 1, 0, 0, 0], spec);
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0].entryIdx, 2);
  assert.equal(r.trades[0].exitIdx, 3);
  assert.equal(r.trades[0].reason, 'target');
  near(r.trades[0].r, 2);
});

// ───────────── S10-B score ─────────────

test('S10-B min-trade gate returns null (IS 10 / OOS 5 defaults)', () => {
  const m = (n) => ({ trades: n, pf: 2, net: 1, dd: 1 });
  assert.equal(SC.scoreSegment(m(9), { minTrades: SC.DEFAULT_MIN_TRADES.is }), null);
  assert.notEqual(SC.scoreSegment(m(10), { minTrades: SC.DEFAULT_MIN_TRADES.is }), null);
  assert.equal(SC.scoreResult(m(4), 'oos').score, null);
  assert.notEqual(SC.scoreResult(m(5), 'oos').score, null);
  assert.equal(SC.scoreResult(m(9), 'is').score, null);
  assert.notEqual(SC.scoreResult(m(10), 'is').score, null);
  assert.equal(SC.scoreResult(m(9), 'is').n, 9, 'n is still reported when there is no score');
  assert.equal(SC.DEFAULT_IS_RATIO, 0.7);
  assert.deepEqual({ ...SC.DEFAULT_WEIGHTS }, { pf: 1.0, net: 0.1, dd: 0.15 });
});

test('S10-B PF cap at 5; null PF (no loss) counts as 5', () => {
  // net 2, dd 1: 1*(5-1) + 0.1*2 - 0.15*1 = 4.05
  near(SC.scoreSegment({ trades: 10, pf: null, net: 2, dd: 1 }, { minTrades: 10 }), 4.05);
  near(SC.scoreSegment({ trades: 10, pf: 8, net: 2, dd: 1 }, { minTrades: 10 }), 4.05);
  near(SC.scoreSegment({ trades: 10, pf: 5, net: 2, dd: 1 }, { minTrades: 10 }), 4.05);
  // pf 2, net 10, dd 4: 1 + 1 - 0.6 = 1.4 ; pf 0 : -1 + ...
  near(SC.scoreSegment({ trades: 10, pf: 2, net: 10, dd: 4 }, { minTrades: 10 }), 1.4);
  near(SC.scoreSegment({ trades: 10, pf: 0, net: -7, dd: 7 }, { minTrades: 10 }), -1 - 0.7 - 1.05);
  assert.equal(SC.scoreSegment({ trades: 10, pf: 2, net: NaN, dd: 1 }, { minTrades: 10 }), null);
});

test('S10-B weights come from settings', () => {
  const m = { trades: 10, pf: 3, net: 10, dd: 2 };
  near(SC.scoreSegment(m, { minTrades: 10, weights: { pf: 2, net: 0, dd: 1 } }), 2 * 2 + 0 - 2); // 2
  near(SC.scoreSegment(m, { minTrades: 10, weights: { pf: 'x' } }), 2 + 1 - 0.3); // bad weight ignored -> default 1.0
});

test('S10-B R units via computeStats: trades r = [1,-0.5,2,-1]', () => {
  // grossWin 3, grossLoss 1.5 -> PF 2; cum 1, 0.5, 2.5, 1.5 -> totalR 1.5; DD: 2.5-1.5 = 1
  const trades = [1, -0.5, 2, -1].map((r) => ({ r, bars: 3 }));
  const m = SC.metricsFromStats(BT.computeStats(trades));
  assert.equal(m.trades, 4);
  near(m.pf, 2);
  near(m.net, 1.5);
  near(m.dd, 1);
  // 1*(2-1) + 0.1*1.5 - 0.15*1 = 1.0
  near(SC.scoreSegment(m, { minTrades: 4 }), 1.0);
});

test('S10-B % units: strategy trades profit [100,-50,200,-100], capital 1000', () => {
  // grossWin 300, grossLoss 150 -> PF 2; cum 100,50,250,150 -> NET 150/1000 = 15 %; DD = 250-150 = 100 -> 10 %
  const trades = [100, -50, 200, -100].map((profit, i) => ({ profit, entryTime: i }));
  const m = SC.strategyMetrics(trades, { initialCapital: 1000 });
  near(m.pf, 2);
  near(m.net, 15);
  near(m.dd, 10);
  assert.equal(m.normalizerFallback, undefined);
  // 1*(2-1) + 0.1*15 - 0.15*10 = 1.0
  near(SC.scoreSegment(m, { minTrades: 4 }), 1.0);
});

test('S10-B % units: fallback normalizer = 10 x median |profit|, flagged', () => {
  // |profit| 50,100,100,200 -> median 100 -> base 1000 -> same numbers as above
  const trades = [100, -50, 200, -100].map((profit) => ({ profit }));
  const m = SC.strategyMetrics(trades, {});
  assert.equal(m.normalizerFallback, true);
  near(m.net, 15);
  near(m.dd, 10);
  const all = SC.strategyMetrics([{ profit: 10 }, { profit: 20 }], { initialCapital: 100 });
  assert.equal(all.pf, null, 'no losing trade -> PF null');
});

// ───────────── S10-C split ─────────────

test('S10-C trades split by time: T_split = t0 + ratio*(tLast-t0); entry < T_split is IS (boundary -> OOS)', () => {
  const tr = [100, 200, 300, 400, 500].map((entryTime) => ({ entryTime, profit: 1 }));
  // t0 = 100, tLast = 600, 0.7 -> 450 : 100..400 IS, 500 OOS
  let s = SC.splitTradesByTime(tr, 600, 0.7);
  near(s.splitTime, 450);
  assert.deepEqual(s.is.map((t) => t.entryTime), [100, 200, 300, 400]);
  assert.deepEqual(s.oos.map((t) => t.entryTime), [500]);
  // ratio 0.5, tLast 300 -> split 200 : entry == split is OOS
  s = SC.splitTradesByTime(tr.slice(0, 3), 300, 0.5);
  near(s.splitTime, 200);
  assert.deepEqual(s.is.map((t) => t.entryTime), [100]);
  assert.deepEqual(s.oos.map((t) => t.entryTime), [200, 300]);
  // order of input does not matter for t0; invalid trades dropped and counted
  s = SC.splitTradesByTime([{ entryTime: 500 }, { entryTime: 100 }, { entryTime: null }], 600, 0.7);
  assert.equal(s.dropped, 1);
  assert.equal(s.t0, 100);
  // degenerate: tLast not after t0
  s = SC.splitTradesByTime(tr, 100, 0.7);
  assert.equal(s.degenerate, true);
  assert.equal(s.is.length, 0);
});

test('S10-C bars split by index: split = floor(n*ratio), IS [0,split) OOS [split,n)', () => {
  const bars = Array.from({ length: 13 }, (_, i) => ({ time: i }));
  const s = SC.splitBarsByIndex(bars, 0.7); // 9.1 -> 9
  assert.equal(s.split, 9);
  assert.equal(s.is.length, 9);
  assert.equal(s.oos.length, 4);
  assert.equal(s.is.at(-1).time, 8);
  assert.equal(s.oos[0].time, 9);
  assert.equal(SC.splitIndex(100, 0.7), 70);
  assert.equal(SC.splitIndex(10, 2), 7, 'invalid ratio -> default 0.7');
});

test('S10-C evaluateStrategyTrades: split by time, both segments use the same base', () => {
  const tr = [];
  for (let i = 0; i < 20; i++) tr.push({ entryTime: i * 10, profit: i % 2 ? -50 : 100 });
  // t0 = 0, tLast = 200 -> split 140 : entries 0..130 = 14 IS trades, 6 OOS
  const r = SC.evaluateStrategyTrades(tr, { tLast: 200, initialCapital: 10000 });
  assert.equal(r.is.n, 14);
  assert.equal(r.oos.n, 6);
  near(r.split.time, 140);
  assert.notEqual(r.is.score, null);
  assert.notEqual(r.oos.score, null); // 6 >= 5
  // IS: 7 wins (700) and 7 losses (350): PF 2; NET 350/10000 = 3.5 %; DD: max fall = 50 -> 0.5 %
  near(r.is.pf, 2);
  near(r.is.net, 3.5);
  near(r.is.dd, 0.5);
  near(r.is.score, 1 + 0.35 - 0.075);
});

test('S10-C evaluateRule: IS bars [0,70), OOS [70,100) backtested separately', () => {
  // flat bars: every trade stops out on its entry bar (stop 0.4 points, low 99.5) -> r = -1
  const bars = Array.from({ length: 100 }, (_, i) => ({ time: i, open: 100, high: 101, low: 99.5, close: 100 }));
  const sigPlot = bars.map((_, i) => (i % 10 === 0 && i < 100 ? 1 : 0));
  const params = { stop: { type: 'points', value: 0.4 }, target: { type: 'points', value: 5 }, minTrades: { is: 7, oos: 3 } };
  const r = SG.evaluateRule(bars, { sig: sigPlot }, { plot: 'sig', op: 'nonzero', side: 'long' }, params);
  assert.equal(r.error, undefined);
  assert.equal(r.split, 70);
  // IS signals at 0,10,..,60 -> 7 trades; OOS signals at 70,80,90 -> 3 trades; all r = -1, PF 0
  assert.equal(r.is.n, 7);
  assert.equal(r.oos.n, 3);
  near(r.is.net, -7);
  near(r.oos.net, -3);
  near(r.is.score, -1 - 0.7 - 1.05); // PF 0
  near(r.oos.score, -1 - 0.3 - 0.45);
  // default gates: 7 < 10 and 3 < 5 -> no score
  const d = SG.evaluateRule(bars, { sig: sigPlot }, { plot: 'sig', op: 'nonzero', side: 'long' }, { ...params, minTrades: undefined });
  assert.equal(d.is.score, null);
  assert.equal(d.oos.score, null);
  // a signal on the last IS bar (69) cannot open a trade in IS and is not part of OOS
  const only69 = bars.map((_, i) => (i === 69 ? 1 : 0));
  const e = SG.evaluateRule(bars, { sig: only69 }, { plot: 'sig', op: 'nonzero', side: 'long' }, params);
  assert.equal(e.is.n, 0);
  assert.equal(e.oos.n, 0);
});

test('S10-C evaluateRule reports bad params / plots as { error }', () => {
  const bars = wave(50);
  assert.ok(SG.evaluateRule(bars, { a: [] }, { plot: 'zz', op: 'nonzero', side: 'long' }, { stop: { type: 'pct', value: 1 }, target: { type: 'pct', value: 1 } }).error);
  assert.ok(SG.evaluateRule(bars, { a: [] }, { plot: 'a', op: 'nonzero', side: 'long' }, {}).error, 'stop/target missing');
});

// ───────────── S10-D search ─────────────

test('S10-D levels: 5 levels from min/max, int rounding, step rounding, missing min/max', () => {
  assert.deepEqual(SE.levelsFor({ name: 'a', type: 'int', min: 5, max: 25, defval: 10 }), [5, 10, 15, 20, 25]);
  assert.deepEqual(SE.levelsFor({ name: 'a', type: 'float', min: 0, max: 1, step: 0.25, defval: 0.5 }), [0, 0.25, 0.5, 0.75, 1]);
  // step 0.3 from min 0: raw 0,.25,.5,.75,1 -> 0, 0.3, 0.6, 0.9, 0.9 (clean floats, no 0.8999999999999999)
  assert.deepEqual(SE.levelsFor({ name: 'a', type: 'float', min: 0, max: 1, step: 0.3, defval: 0.5 }), [0, 0.3, 0.6, 0.9]);
  // missing min/max: [defval/2, defval*2] = [5, 20]; 8.75->9, 12.5->13, 16.25->16
  assert.deepEqual(SE.levelsFor({ name: 'a', type: 'int', defval: 10 }), [5, 9, 13, 16, 20]);
  // int >= 1
  const small = SE.levelsFor({ name: 'a', type: 'int', defval: 1 });
  assert.ok(small.every((v) => Number.isInteger(v) && v >= 1 && v <= 2), JSON.stringify(small));
  const fl = SE.levelsFor({ name: 'a', type: 'float', defval: 2 }); // [1, 4]
  assert.equal(fl[0], 1);
  assert.equal(fl.at(-1), 4);
  assert.ok(fl.length >= 4 && fl.length <= 5);
  assert.deepEqual(SE.levelsFor({ name: 'b', type: 'bool', defval: true }), [false, true]);
  assert.deepEqual(SE.levelsFor({ name: 'o', type: 'options', options: ['x', 'y', 'z'], defval: 'x' }), ['x', 'y', 'z']);
});

const I1 = { name: 'len', type: 'int', min: 5, max: 25, defval: 10 };
const I2 = { name: 'mult', type: 'float', min: 1, max: 3, step: 0.5, defval: 2 };
const I3 = { name: 'on', type: 'bool', defval: true };

test('S10-D grid size = product of levels; keys are order independent', () => {
  assert.equal(SE.buildGrid([I1, I2, I3]).length, 5 * 5 * 2);
  assert.equal(SE.valuesKey({ a: 1, b: 2 }), SE.valuesKey({ b: 2, a: 1 }));
});

test('S10-D same seed -> same sample; sample is distinct and from the grid', () => {
  const grid = SE.buildGrid([I1, I2, I3]);
  const a = SE.sampleSeeded(grid, 10, 7);
  const b = SE.sampleSeeded(grid, 10, 7);
  const c = SE.sampleSeeded(grid, 10, 8);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(new Set(a.map(SE.valuesKey)).size, 10);
  const keys = new Set(grid.map(SE.valuesKey));
  assert.ok(a.every((v) => keys.has(SE.valuesKey(v))));
  assert.equal(SE.sampleSeeded(grid, 999, 1).length, grid.length);
});

function drain(search, scoreFn) {
  const trials = [];
  for (let t = search.next(); t; t = search.next()) {
    trials.push(t);
    search.record(t.values, scoreFn ? scoreFn(t.values) : null);
  }
  return trials;
}

test('S10-D plan order, budget kept, duplicates skipped, sampled grid when > half of remaining', () => {
  const baseline = { len: 10, mult: 2 };
  const cands = [{ len: 10, mult: 2 }, { len: 12, mult: 1.5 }, { len: 12, mult: 1.5 }, { len: 999, mult: 99 }, { nope: 1 }];
  const mk = () => SE.createSearch({ inputs: [I1, I2], baseline, candidates: cands, maxTrials: 12, seed: 3 });
  const s = mk();
  const trials = drain(s, () => 0);
  assert.equal(trials.length, 12, 'budget is used up exactly');
  assert.equal(s.issued, 12);
  assert.equal(trials[0].phase, 'baseline');
  assert.deepEqual(trials[0].values, baseline);
  assert.equal(new Set(trials.map((t) => SE.valuesKey(t.values))).size, 12, 'no value set twice');
  // candidates: baseline copy and the repeated one are skipped; 999/99 is snapped to the range [25, 3]; {nope} -> baseline copy (skipped)
  const cand = trials.filter((t) => t.phase === 'candidates').map((t) => t.values);
  assert.deepEqual(cand[0], { len: 12, mult: 1.5 });
  assert.deepEqual(cand[1], { len: 25, mult: 3 });
  assert.ok(s.skippedDuplicates >= 3);
  // grid has 25 points; remaining after baseline+2 candidates = 9 -> 25 > 4.5 -> sample of floor(9/2)=4
  assert.equal(s.gridInfo.sampled, true);
  assert.equal(s.gridInfo.used, 4);
  assert.equal(trials.filter((t) => t.phase === 'grid').length, 4);
  // same seed -> same trial list
  assert.deepEqual(drain(mk(), () => 0).map((t) => t.values), trials.map((t) => t.values));
});

test('S10-D small grid is used completely (not sampled)', () => {
  const inp = { name: 'len', type: 'int', min: 5, max: 25, defval: 10 };
  const s = SE.createSearch({ inputs: [inp], baseline: { len: 10 }, maxTrials: 40, seed: 1 });
  const trials = drain(s, () => 0);
  assert.equal(s.gridInfo.sampled, false);
  assert.deepEqual(
    trials.filter((t) => t.phase === 'grid').map((t) => t.values.len).sort((a, b) => a - b),
    [5, 15, 20, 25] // 10 is the baseline and is not repeated
  );
});

test('S10-D refine = +-1 step around the top 3 by IS score', () => {
  const inp = { name: 'len', type: 'int', min: 5, max: 25, defval: 10 };
  const s = SE.createSearch({ inputs: [inp], baseline: { len: 10 }, maxTrials: 60, seed: 1 });
  const trials = drain(s, (v) => -Math.abs(v.len - 12));
  // grid scores: 10:-2, 15:-3, 5:-7, 20:-8, 25:-13 -> top 3 = 10, 15, 5 -> neighbours 9,11 / 14,16 / 6 (4 is out of range)
  const refine = trials.filter((t) => t.phase === 'refine').map((t) => t.values.len);
  assert.deepEqual(refine.slice(0, 5).sort((a, b) => a - b), [6, 9, 11, 14, 16]);
  assert.equal(new Set(trials.map((t) => t.values.len)).size, trials.length);
  assert.ok(trials.length <= 60);
  // null IS scores never count as top
  const s2 = SE.createSearch({ inputs: [inp], baseline: { len: 10 }, maxTrials: 60, seed: 1 });
  const t2 = drain(s2, null);
  assert.equal(t2.filter((t) => t.phase === 'refine').length, 0, 'nothing scored -> nothing to refine');
});

test('S10-D neighbours: float step, bool flip, options index', () => {
  const f = { name: 'm', type: 'float', min: 0, max: 1, step: 0.1, defval: 0.5 };
  assert.deepEqual(SE.neighbors([f], { m: 0.5 }).map((v) => v.m), [0.4, 0.6]);
  assert.deepEqual(SE.neighbors([f], { m: 0 }).map((v) => v.m), [0.1]);
  assert.deepEqual(SE.neighbors([I3], { on: true }).map((v) => v.on), [false]);
  const o = { name: 'o', type: 'options', options: ['a', 'b', 'c'], defval: 'a' };
  assert.deepEqual(SE.neighbors([o], { o: 'a' }).map((v) => v.o), ['b']);
  assert.deepEqual(SE.neighbors([o], { o: 'b' }).map((v) => v.o), ['a', 'c']);
  // other inputs stay untouched
  const nb = SE.neighbors([I1, I3], { len: 10, on: true });
  assert.ok(nb.every((v) => (v.len === 10) !== (v.on === true) || (v.len === 10 && v.on === false) || (v.len !== 10 && v.on === true)));
  assert.equal(nb.length, 3);
});

test('S10-D at most 4 inputs are searched', () => {
  const inputs = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, type: 'bool', defval: true }));
  const base = Object.fromEntries(inputs.map((i) => [i.name, true]));
  const trials = drain(SE.createSearch({ inputs, baseline: base, maxTrials: 100, seed: 1 }), () => 0);
  assert.ok(trials.every((t) => t.values.e === true), 'fifth input never changes');
  assert.ok(trials.length <= 16);
});

// ───────────── S10-E signals ─────────────

const sigArr = (bars, series, rule) => Array.from(SG.buildRuleSignals(bars, series, rule));
const B5 = (n) => Array.from({ length: n }, (_, i) => ({ time: i, open: 1, high: 1, low: 1, close: 1 }));

test('S10-E cross_above / cross_below against a plot and a number', () => {
  // plot [1,2,3,2,4] vs ref [2,2,2,3,3]: i=2 (2<=2 && 3>2) and i=4 (2<=3 && 4>3)
  assert.deepEqual(sigArr(B5(5), { p: [1, 2, 3, 2, 4], r: [2, 2, 2, 3, 3] }, { plot: 'p', op: 'cross_above', ref: 'r', side: 'long' }), [0, 0, 1, 0, 1]);
  // plot [3,1,1,3] vs 2: below at i=1 (3>=2 && 1<2), above at i=3 (1<=2 && 3>2)
  assert.deepEqual(sigArr(B5(4), { p: [3, 1, 1, 3] }, { plot: 'p', op: 'cross_below', ref: 2, side: 'short' }), [0, 1, 0, 0]);
  assert.deepEqual(sigArr(B5(4), { p: [3, 1, 1, 3] }, { plot: 'p', op: 'cross_above', ref: 2, side: 'long' }), [0, 0, 0, 1]);
  // touching without crossing does not signal
  assert.deepEqual(sigArr(B5(3), { p: [1, 2, 1] }, { plot: 'p', op: 'cross_above', ref: 2, side: 'long' }), [0, 0, 0]);
});

test('S10-E gt / lt / nonzero (+ edge option)', () => {
  assert.deepEqual(sigArr(B5(4), { p: [3, 1, 1, 3] }, { plot: 'p', op: 'gt', ref: 2, side: 'long' }), [1, 0, 0, 1]);
  assert.deepEqual(sigArr(B5(4), { p: [3, 1, 1, 3] }, { plot: 'p', op: 'lt', ref: 2, side: 'long' }), [0, 1, 1, 0]);
  assert.deepEqual(sigArr(B5(5), { p: [0, 1, null, NaN, -2] }, { plot: 'p', op: 'nonzero', side: 'long' }), [0, 1, 0, 0, 1]);
  assert.deepEqual(sigArr(B5(4), { p: [3, 4, 1, 5] }, { plot: 'p', op: 'gt', ref: 2, side: 'long' }), [1, 1, 0, 1]);
  assert.deepEqual(sigArr(B5(4), { p: [3, 4, 1, 5] }, { plot: 'p', op: 'gt', ref: 2, side: 'long', edge: true }), [1, 0, 0, 1]);
  assert.deepEqual(sigArr(B5(3), { a: [5, 5, 5], b: [1, 9, 1] }, { plot: 'a', op: 'gt', ref: 'b', side: 'long' }), [1, 0, 1]);
});

test('S10-E null / NaN values never signal (plot, ref, or previous bar of a cross)', () => {
  assert.deepEqual(sigArr(B5(3), { p: [null, 3, 3] }, { plot: 'p', op: 'cross_above', ref: 2, side: 'long' }), [0, 0, 0]);
  assert.deepEqual(sigArr(B5(3), { p: [1, 3, 3], r: [2, null, 2] }, { plot: 'p', op: 'cross_above', ref: 'r', side: 'long' }), [0, 0, 0]);
  assert.deepEqual(sigArr(B5(3), { p: [1, null, 3] }, { plot: 'p', op: 'gt', ref: 2, side: 'long' }), [0, 0, 1]);
  assert.deepEqual(sigArr(B5(3), { p: [5, 5, 5], r: [null, NaN, undefined] }, { plot: 'p', op: 'gt', ref: 'r', side: 'long' }), [0, 0, 0]);
  assert.deepEqual(sigArr(B5(3), { p: [null, null, null] }, { plot: 'p', op: 'nonzero', side: 'long' }), [0, 0, 0]);
});

test('S10-E no look-ahead: changing future values never changes earlier signals', () => {
  const p = [1, 3, 1, 3, 1, 3, 1, 3];
  const a = sigArr(B5(8), { p }, { plot: 'p', op: 'cross_above', ref: 2, side: 'long' });
  const p2 = p.slice();
  p2[6] = 100;
  p2[7] = -100;
  const b = sigArr(B5(8), { p: p2 }, { plot: 'p', op: 'cross_above', ref: 2, side: 'long' });
  assert.deepEqual(a.slice(0, 6), b.slice(0, 6));
});

test('S10-E rule validation, unknown plots throw, alignSeriesByTime', () => {
  assert.ok(SG.normalizeRule({ plot: 'p', op: 'bad', side: 'long' }).error);
  assert.ok(SG.normalizeRule({ plot: 'p', op: 'gt', side: 'up', ref: 1 }).error);
  assert.ok(SG.normalizeRule({ plot: 'p', op: 'gt', side: 'long' }).error, 'gt needs ref');
  assert.equal(SG.normalizeRule({ plot: 'p', op: 'nonzero', side: 'long' }).rule.ref, undefined);
  assert.deepEqual(SG.normalizeRule({ plot: 'p', op: 'gt', side: 'long', ref: '1.5' }).rule.ref, 1.5);
  assert.throws(() => SG.buildRuleSignals(B5(3), { p: [1, 2, 3] }, { plot: 'x', op: 'nonzero', side: 'long' }), /unknown plot/);
  assert.throws(() => SG.buildRuleSignals(B5(3), { p: [1, 2, 3] }, { plot: 'p', op: 'gt', ref: 'x', side: 'long' }), /unknown plot/);
  const bars = [{ time: 10 }, { time: 20 }, { time: 30 }];
  assert.deepEqual(SG.alignSeriesByTime(bars, [{ time: 20, value: 7 }, { time: 30, value: null }, { time: 99, value: 1 }]), [null, 7, null]);
});

// ───────────── S10-F source-defaults ─────────────

const PINE = [
  '//@version=5',
  'strategy("T", overlay=true) // input.int(99, "in comment")',
  'len = input.int(14, "Length", minval=1, maxval=100)',
  'mult   =  input.float(defval = 2.5, title="Mult", step=0.1)',
  'useX = input.bool(true, "Use X") // keep me',
  'src = input.source(close, "Src")',
  'txt = input.string("a", "Text")',
  'dyn = input.int(len * 2, "Dynamic")',
  'neg = input.float(-1.5, "Neg")',
  'plain = input(5, "old style")',
  'msg = "input.int(7, \\"fake\\")"',
  'float f = input.float(title="F", defval=3, minval=0)',
  'plot(ta.sma(close, len))',
  '',
].join('\n');

function diffRegion(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let sa = a.length;
  let sb = b.length;
  while (sa > p && sb > p && a[sa - 1] === b[sb - 1]) {
    sa--;
    sb--;
  }
  return [a.slice(p, sa), b.slice(p, sb)];
}

test('S10-F listInputs finds only input.int/float/bool calls outside comments and strings', () => {
  const l = SD.listInputs(PINE);
  assert.deepEqual(l.map((r) => r.varName), ['len', 'mult', 'useX', 'dyn', 'neg', 'f']);
  const by = Object.fromEntries(l.map((r) => [r.varName, r]));
  assert.equal(by.len.defval, 14);
  assert.equal(by.len.title, 'Length');
  assert.equal(by.mult.defval, 2.5);
  assert.equal(by.mult.title, 'Mult');
  assert.equal(by.useX.defval, true);
  assert.equal(by.dyn.literal, false);
  assert.equal(by.neg.defval, -1.5);
  assert.equal(by.f.defval, 3);
  assert.equal(by.f.title, 'F');
  assert.equal(by.len.line, 3);
});

test('S10-F setDefaults changes only the defval literal; everything else is byte-identical', () => {
  const r = SD.setDefaults(PINE, { len: 21 });
  assert.deepEqual(diffRegion(PINE, r.code), ['14', '21']);
  assert.equal(r.applied.length, 1);
  assert.deepEqual(r.applied[0], { key: 'len', fn: 'int', from: 14, to: 21, line: 3 });
  // named defval, float, bool, negative, title match, named defval after title
  const r2 = SD.setDefaults(PINE, { mult: 3.25, useX: false, neg: -0.5, F: 4.5 });
  assert.equal(r2.skipped.length, 0);
  assert.equal(r2.applied.length, 4);
  const expected = PINE.replace('defval = 2.5', 'defval = 3.25')
    .replace('input.bool(true,', 'input.bool(false,')
    .replace('input.float(-1.5,', 'input.float(-0.5,')
    .replace('defval=3,', 'defval=4.5,');
  assert.equal(r2.code, expected);
});

test('S10-F untouched code stays identical for every other input and for CRLF files', () => {
  const crlf = PINE.replace(/\n/g, '\r\n');
  const r = SD.setDefaults(crlf, { len: 30 });
  assert.equal(r.code, crlf.replace('input.int(14,', 'input.int(30,'));
  assert.equal(r.code.split('\r\n').length, crlf.split('\r\n').length);
  // no changes -> same string
  assert.equal(SD.setDefaults(PINE, {}).code, PINE);
  // setting the current value back gives the same text
  assert.equal(SD.setDefaults(PINE, { len: 14 }).code, PINE);
});

test('S10-F refuses what it cannot rewrite safely', () => {
  const r = SD.setDefaults(PINE, { dyn: 5, src: 1, txt: 'x', nothing: 1, len: 2.5, useX: 1 });
  assert.equal(r.code, PINE, 'nothing applied -> text unchanged');
  const why = Object.fromEntries(r.skipped.map((s) => [s.key, s.reason]));
  assert.deepEqual(why, { dyn: 'not_literal', src: 'not_found', txt: 'not_found', nothing: 'not_found', len: 'bad_value', useX: 'bad_value' });
  // ambiguous names
  const dup = 'a = input.int(1)\na = input.int(2)\n';
  const d = SD.setDefaults(dup, { a: 5 });
  assert.equal(d.code, dup);
  assert.equal(d.skipped[0].reason, 'ambiguous');
  // the string and the comment lookalikes are never touched
  const t = SD.setDefaults(PINE, { len: 1, mult: 1, useX: false, neg: 1, F: 1 }).code;
  assert.ok(t.includes('// input.int(99, "in comment")'));
  assert.ok(t.includes('input.int(7, \\"fake\\")'));
  assert.ok(t.includes('plain = input(5, "old style")'));
});

test('S10-F number formatting: floats keep a decimal point, no exponent', () => {
  const src = 'x = input.float(1, "X")\ny = input.float(0.5, "Y")\n';
  const r = SD.setDefaults(src, { x: 3, y: 0.0000001 });
  assert.equal(r.code, 'x = input.float(3.0, "X")\ny = input.float(0.0000001, "Y")\n');
  const i = SD.setDefaults('n = input.int(5)\n', { n: 8 });
  assert.equal(i.code, 'n = input.int(8)\n');
});

// ───────────── S10-G select (T7) ─────────────

const rec = (key, isScore, oosScore, oosPf = 2) => ({
  values: { k: key },
  is: { score: isScore, n: 12, pf: 2, net: 1, dd: 1 },
  oos: { score: oosScore, n: 6, pf: oosPf, net: 1, dd: 1 },
});

test('S10-G recommends the best IS candidate when IS beats the baseline and OOS is not worse', () => {
  const base = rec('base', 1, 1);
  const r = SE.select([base, rec('a', 2, 1), rec('b', 3, 1.5), rec('c', 2.5, 0.2)], base);
  assert.equal(r.recommend, true);
  assert.equal(r.keepOriginal, false);
  assert.deepEqual(r.choice.values, { k: 'b' });
  assert.equal(r.overfit, false);
  // OOS == baseline OOS is allowed (>=)
  assert.equal(SE.select([base, rec('a', 2, 1)], base).recommend, true);
});

test('S10-G ranking uses IS only: the best IS candidate decides, even if a lower IS one has a better OOS', () => {
  const base = rec('base', 1, 1);
  // b has the best IS but OOS below baseline -> keep original (a is NOT chosen as a fallback)
  const r = SE.select([base, rec('a', 2, 5), rec('b', 3, 0.5)], base);
  assert.equal(r.recommend, false);
  assert.equal(r.keepOriginal, true);
  assert.deepEqual(r.choice.values, { k: 'base' });
  assert.deepEqual(r.best.values, { k: 'b' });
});

test('S10-G keeps the original when the baseline is not beaten, or scores are missing', () => {
  const base = rec('base', 1, 1);
  assert.equal(SE.select([base, rec('a', 1, 2)], base).recommend, false, 'equal IS is not an improvement');
  assert.equal(SE.select([base, rec('a', 0.5, 2)], base).recommend, false);
  assert.equal(SE.select([base], base).recommend, false);
  assert.equal(SE.select([base, rec('a', 2, null)], base).recommend, false, 'candidate OOS null');
  assert.equal(SE.select([rec('base', 1, null), rec('a', 2, 3)], rec('base', 1, null)).recommend, false, 'baseline OOS null');
  const nb = rec('base', null, 1);
  assert.equal(SE.select([nb, rec('a', 2, 3)], nb).recommend, false, 'baseline IS null');
  assert.equal(SE.select([rec('a', null, 3)], base).recommend, false, 'unscored candidates are ignored');
  assert.equal(SE.select([], base).recommend, false);
  assert.ok(SE.select([base, rec('a', 0.5, 2)], base).reason.length > 0);
});

test('S10-G overfit flag: OOS < 0.5*IS or OOS PF < 1', () => {
  const base = rec('base', 1, 0.5);
  // IS 4, OOS 1.5 < 2 -> overfit, still recommended (OOS 1.5 >= 0.5)
  let r = SE.select([base, rec('a', 4, 1.5)], base);
  assert.equal(r.recommend, true);
  assert.equal(r.overfit, true);
  // OOS exactly 0.5*IS is not overfit
  r = SE.select([base, rec('a', 4, 2)], base);
  assert.equal(r.overfit, false);
  // OOS PF < 1 -> overfit; PF null (no losses) -> fine
  r = SE.select([base, rec('a', 4, 3, 0.8)], base);
  assert.equal(r.overfit, true);
  r = SE.select([base, rec('a', 4, 3, null)], base);
  assert.equal(r.overfit, false);
  // overfit is reported for the best candidate even when the original is kept
  r = SE.select([rec('base', 5, 5), rec('a', 6, 1)], rec('base', 5, 5));
  assert.equal(r.recommend, false);
  assert.equal(r.overfit, true);
});

test('all break-even trades score zero, not the best profit factor', async () => {
  const { scoreSegment } = await import('../../src/lib/tune/score.js');
  assert.equal(scoreSegment({ trades: 20, pf: null, net: 0, dd: 0 }), 0);
  assert.ok(scoreSegment({ trades: 20, pf: null, net: 5, dd: 0 }) > 0);
});

test('a huge allowed range is searched near the current value, unless a range is given', async () => {
  const { levelsFor, snapValue } = await import('../../src/lib/tune/search.js');
  const rsi = { name: 'length', type: 'int', min: 1, max: 2000, defval: 14, value: 14 };
  assert.deepEqual(levelsFor(rsi), [5, 14, 23, 33, 42]);
  assert.equal(levelsFor({ ...rsi, value: 200 }).at(-1), 600);
  assert.equal(levelsFor({ ...rsi, rangeGiven: true }).at(-1), 2000);
  assert.equal(snapValue(rsi, 500), 500);
  assert.deepEqual(levelsFor({ name: 'x', type: 'int', min: -1000, max: 0, defval: -10 }), [-30, -23, -17, -10, -3]);
  assert.equal(levelsFor({ name: 'z', type: 'int', min: 0, max: 100, defval: 0 }).at(-1), 100);
});

test('float inputs without a step get usable levels when the range is narrowed', async () => {
  const { levelsFor } = await import('../../src/lib/tune/search.js');
  for (const [min, max, v] of [[0, 100, 0.5], [0.1, 100, 2], [0, 1, 0.02], [-50, 0, -0.5], [0, 1e6, 3]]) {
    const got = levelsFor({ name: 'x', type: 'float', min, max, defval: v, value: v });
    assert.equal(got.length, 5, JSON.stringify([min, max, v, got]));
    for (const x of got) assert.ok(x >= min && x <= max && Math.abs(x) <= Math.abs(v) * 3.5, JSON.stringify([v, got]));
  }
});
