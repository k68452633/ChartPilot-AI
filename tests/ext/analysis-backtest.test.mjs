// impl23: src/lib/analysis/backtest.js — B1 exact stats, B2 no look-ahead, B3 planted analog, B4 contract + speed.
// Run: node --test tests/ext/analysis-backtest.test.mjs
// Expected numbers in B1 fixtures were derived by hand (steps in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const M = await import('../../src/lib/analysis/backtest.js');

const near = (a, b, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** rows: [open, high, low, close] → bars with time = 86400 * i (oldest first). */
const mk = (rows, t0 = 1_700_000_000) =>
  rows.map(([open, high, low, close], i) => ({ time: t0 + i * 3600, open, high, low, close, volume: 100 }));

function randomWalk(n, seed = 1, start = 100, vol = 0.01) {
  const rnd = mulberry32(seed);
  const out = [];
  let c = start;
  for (let i = 0; i < n; i++) {
    const o = c;
    c = o * (1 + (rnd() - 0.5) * 2 * vol);
    const hi = Math.max(o, c) * (1 + rnd() * vol * 0.5);
    const lo = Math.min(o, c) * (1 - rnd() * vol * 0.5);
    out.push({ time: 1_600_000_000 + i * 3600, open: o, high: hi, low: lo, close: c, volume: 1000 });
  }
  return out;
}

// ───────────────────────── fixture A (20 bars), entry close_above 10 ─────────────────────────
// idx: open, high, low, close
const FIX_A = [
  [9, 9.5, 8.5, 9], //        0
  [9, 9.5, 8.8, 9.2], //      1
  [9.2, 10.5, 9.1, 10.2], //  2  close 10.2 > 10, prev 9.2 -> SIGNAL (fill bar 3 open)
  [10.3, 11, 10, 10.8], //    3  entry 10.3, stop 9.3, target 12.3 (points 1 / 2)
  [10.8, 12.5, 10.7, 12.4], //4  high 12.5 >= 12.3 -> target @12.3, R = +2, bars held 2 (3..4)
  [12.4, 12.5, 9.0, 9.5], //  5
  [9.5, 10.2, 9.4, 10.1], //  6  SIGNAL (10.1 > 10, prev 9.5)
  [10.0, 10.4, 9.6, 9.9], //  7  entry 10.0, stop 9.0, target 12.0
  [9.9, 10.0, 8.9, 9.0], //   8  low 8.9 <= 9.0 -> stop @9.0, R = -1, bars 2 (7..8)
  [9.0, 10.6, 8.9, 10.5], //  9  SIGNAL
  [10.5, 11.0, 10.2, 10.9], //10  entry 10.5, stop 9.5, target 12.5
  [10.9, 11.5, 10.8, 11.0], //11
  [9.0, 9.2, 8.5, 8.8], //   12  GAP: open 9.0 <= stop 9.5 -> exit @9.0, R = -1.5, bars 3 (10..12)
  [8.8, 9.0, 8.7, 8.9], //   13
  [8.9, 10.9, 8.8, 10.6], // 14  SIGNAL
  [10.6, 13.0, 9.5, 12.9], //15  entry 10.6, stop 9.6, target 12.6; same bar hits both -> STOP first, R = -1, bars 1
  [12.9, 13.0, 12.5, 12.7], //16
  [12.7, 12.8, 9.0, 9.5], // 17
  [9.5, 10.8, 9.4, 10.7], // 18  SIGNAL
  [10.7, 11.0, 10.5, 10.8], //19 entry 10.7, last bar -> closed at 10.8 ('end'), R = +0.1, bars 1
];
const SPEC_A = {
  entry: { type: 'close_above', value: 10 },
  side: 'long',
  stop: { type: 'points', value: 1 },
  target: { type: 'points', value: 2 },
};

test('B1 fixture A: exact trades (target, stop, gap, same-bar stop-first, end-of-data)', () => {
  const r = M.runBacktest(mk(FIX_A), SPEC_A);
  assert.equal(r.error, undefined);
  const t = r.trades;
  assert.equal(t.length, 5);
  assert.deepEqual(
    t.map((x) => [x.signalIdx, x.entryIdx, x.exitIdx, x.bars, x.reason]),
    [
      [2, 3, 4, 2, 'target'],
      [6, 7, 8, 2, 'stop'],
      [9, 10, 12, 3, 'stop'],
      [14, 15, 15, 1, 'stop'],
      [18, 19, 19, 1, 'end'],
    ]
  );
  near(t[0].entry, 10.3);
  near(t[0].exit, 12.3);
  near(t[0].r, 2);
  near(t[1].entry, 10.0);
  near(t[1].exit, 9.0);
  near(t[1].r, -1);
  near(t[2].exit, 9.0, 1e-9, 'gap fill at open, not at the stop price 9.5');
  near(t[2].r, -1.5);
  near(t[3].exit, 9.6, 1e-9, 'same-bar stop+target -> stop first');
  near(t[3].r, -1);
  near(t[4].exit, 10.8);
  near(t[4].r, 0.1);
  assert.equal(t[0].entryTime, 1_700_000_000 + 3 * 3600);
});

test('B1 fixture A: exact statistics', () => {
  // R = [2, -1, -1.5, -1, 0.1]; wins = {2, 0.1}; losses 3
  // winRate 2/5 = 0.4; sum = -1.4 -> avg = -0.28; avgWin = 1.05; avgLoss = -3.5/3
  // expectancy = 0.4*1.05 + 0.6*(-3.5/3) = 0.42 - 0.7 = -0.28; PF = 2.1/3.5 = 0.6
  // equity 2, 1, -0.5, -1.5, -1.4 -> peak 2, trough -1.5 -> maxDD 3.5; max consecutive losses 3; avg bars (2+2+3+1+1)/5 = 1.8
  const st = M.computeStats(M.runBacktest(mk(FIX_A), SPEC_A).trades);
  assert.equal(st.trades, 5);
  assert.equal(st.wins, 2);
  assert.equal(st.losses, 3);
  near(st.winRate, 0.4);
  near(st.avgR, -0.28);
  near(st.expectancyR, -0.28);
  near(st.avgWinR, 1.05);
  near(st.avgLossR, -3.5 / 3);
  near(st.profitFactor, 0.6);
  near(st.totalR, -1.4);
  near(st.maxDrawdownR, 3.5);
  assert.equal(st.maxConsecLosses, 3);
  near(st.avgBarsHeld, 1.8);
});

test('B1 fixture A mirrored (20 - price) as a SHORT gives identical R', () => {
  const mirrored = FIX_A.map(([o, h, l, c]) => [20 - o, 20 - l, 20 - h, 20 - c]);
  const r = M.runBacktest(mk(mirrored), {
    entry: { type: 'close_below', value: 10 },
    side: 'short',
    stop: { type: 'points', value: 1 },
    target: { type: 'points', value: 2 },
  });
  assert.deepEqual(
    r.trades.map((x) => [x.signalIdx, x.exitIdx, x.reason]),
    [
      [2, 4, 'target'],
      [6, 8, 'stop'],
      [9, 12, 'stop'],
      [14, 15, 'stop'],
      [18, 19, 'end'],
    ]
  );
  const want = [2, -1, -1.5, -1, 0.1];
  r.trades.forEach((t, i) => near(t.r, want[i], 1e-9, `R[${i}]`));
  near(r.trades[0].entry, 9.7);
  near(r.trades[0].exit, 7.7);
});

test('B1 fixture A with target rr=2 equals points target; maxBars=1 gives time exits', () => {
  const a = M.runBacktest(mk(FIX_A), { ...SPEC_A, target: { type: 'rr', value: 2 } });
  assert.deepEqual(
    a.trades.map((x) => x.r.toFixed(6)),
    M.runBacktest(mk(FIX_A), SPEC_A).trades.map((x) => x.r.toFixed(6))
  );
  // maxBars=1: every trade lasts only its entry bar. Hand: entry 10.3 -> close 10.8 (+0.5); 10.0 -> 9.9 (-0.1);
  // 10.5 -> 10.9 (+0.4); bar 15 hits stop 9.6 (-1, reason stop); 10.7 -> 10.8 (+0.1, 'time' wins over 'end')
  const b = M.runBacktest(mk(FIX_A), { ...SPEC_A, maxBars: 1 });
  assert.deepEqual(
    b.trades.map((x) => x.reason),
    ['time', 'time', 'time', 'stop', 'time']
  );
  [0.5, -0.1, 0.4, -1, 0.1].forEach((w, i) => near(b.trades[i].r, w, 1e-9, `R[${i}]`));
});

test('B1 ATR stop + rr target (hand-computed ATR = 2)', () => {
  const rows = [];
  for (let i = 0; i < 20; i++) rows.push([10, 11, 9, 10]); // TR = 2 each -> ATR14 = 2 from bar 14
  rows.push([10, 12, 10, 12]); // 20: close 12 > max high(15..19)=11 -> SIGNAL; TR = max(2,2,0) = 2
  rows.push([12, 12.5, 11.5, 12.2]); // 21: entry 12; stop = 1.5*2 = 3 -> 9; target rr 2 -> 6 -> 18
  rows.push([12.2, 18.5, 12, 18]); // 22: high 18.5 >= 18 -> target @18, R = 6/3 = 2
  const bars = mk(rows);
  const atr = M.atrSeries(bars, 14);
  assert.equal(atr[13], null);
  near(atr[14], 2);
  near(atr[20], 2);
  const r = M.runBacktest(bars, {
    entry: { type: 'breakout_above', period: 5 },
    side: 'long',
    stop: { type: 'atr', value: 1.5 },
    target: { type: 'rr', value: 2 },
  });
  assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  assert.deepEqual([t.signalIdx, t.entryIdx, t.exitIdx, t.reason], [20, 21, 22, 'target']);
  near(t.stop, 9);
  near(t.target, 18);
  near(t.exit, 18);
  near(t.r, 2);
  // pct: stop 5% = 0.6, target 10% = 1.2 -> exit 13.2 on bar 22, R = 2
  const p = M.runBacktest(bars, {
    entry: { type: 'breakout_above', period: 5 },
    side: 'long',
    stop: { type: 'pct', value: 5 },
    target: { type: 'pct', value: 10 },
  });
  near(p.trades[0].exit, 13.2);
  near(p.trades[0].r, 2);
});

test('B1 indicator series and signals by hand', () => {
  // RSI period 2 on 10,11,12,11,10: i=2 -> gains 2/2=1, loss 0 -> 100; i=3 (-1) -> ag .5 al .5 -> 50;
  // i=4 (-1) -> ag .25 al .75 -> rs 1/3 -> 25
  const rsi = M.rsiSeries([10, 11, 12, 11, 10], 2);
  assert.deepEqual(rsi.slice(0, 2), [null, null]);
  near(rsi[2], 100);
  near(rsi[3], 50);
  near(rsi[4], 25);
  // next close 9: ag .125, al .875 -> 12.5 (still < 30, so no new edge signal)
  const closes = [10, 11, 12, 11, 10, 9];
  const bars = mk(closes.map((c, i) => [closes[i - 1] ?? c, Math.max(c, closes[i - 1] ?? c), Math.min(c, closes[i - 1] ?? c), c]));
  const sig = M.buildSignals(bars, { type: 'rsi_below', period: 2, value: 30 });
  assert.deepEqual(Array.from(sig), [0, 0, 0, 0, 1, 0]);

  // EMA(2): k = 2/3. closes 10,10,10,9,8,9.5 -> ema 10,10,10,9.3333,8.4444,9.1481 ; cross above only at i=5
  const c2 = [10, 10, 10, 9, 8, 9.5, 11, 11, 11];
  const b2 = mk(c2.map((c, i) => {
    const o = i === 0 ? c : c2[i - 1];
    return [o, Math.max(o, c) + 0.2, Math.min(o, c) - 0.2, c];
  }));
  const ema = M.emaSeries(c2, 2);
  near(ema[3], 28 / 3, 1e-9);
  near(ema[4], 76 / 9, 1e-9);
  near(ema[5], (9.5 * 2) / 3 + 76 / 27, 1e-9);
  const s2 = M.buildSignals(b2, { type: 'cross_above_ema', period: 2 });
  assert.deepEqual(Array.from(s2), [0, 0, 0, 0, 0, 1, 0, 0, 0]);
  const r = M.runBacktest(b2, {
    entry: { type: 'cross_above_ema', period: 2 },
    side: 'long',
    stop: { type: 'points', value: 1 },
    target: { type: 'points', value: 1 },
  });
  assert.equal(r.trades.length, 1);
  near(r.trades[0].entry, 9.5); // bar 6 open = close of bar 5
  near(r.trades[0].exit, 10.5); // bar 6 high 11.2 >= 10.5
  near(r.trades[0].r, 1);
});

test('B1 helpers: percentile, zNormalize, stats edge cases', () => {
  near(M.percentile([1, 2, 3, 4, 5], 0.1), 1.4);
  near(M.percentile([1, 2, 3, 4, 5], 0.5), 3);
  near(M.percentile([1, 2, 3, 4, 5], 0.9), 4.6);
  assert.equal(M.percentile([], 0.5), null);
  const z = M.zNormalize([1, 2, 3]);
  near(z[0], -Math.sqrt(1.5), 1e-9);
  near(z[1], 0);
  near(z[2], Math.sqrt(1.5), 1e-9);
  assert.equal(M.zNormalize([5, 5, 5, 5]), null);
  const empty = M.computeStats([]);
  assert.equal(empty.trades, 0);
  assert.equal(empty.winRate, null);
  const allWins = M.computeStats([{ r: 1, bars: 1 }, { r: 2, bars: 3 }]);
  assert.equal(allWins.profitFactor, null); // no losses -> infinite -> null
  near(allWins.winRate, 1);
  near(allWins.maxDrawdownR, 0);
  assert.equal(allWins.maxConsecLosses, 0);
  // breakeven (r = 0) resets the loss streak and is not a win
  const be = M.computeStats([{ r: -1, bars: 1 }, { r: 0, bars: 1 }, { r: -1, bars: 1 }]);
  assert.equal(be.maxConsecLosses, 1);
  assert.equal(be.wins, 0);
});

test('B1 edge cases: invalid spec, too few bars, flat bars', () => {
  assert.ok(M.runBacktest(mk(FIX_A), { ...SPEC_A, side: 'sideways' }).error);
  assert.ok(M.runBacktest(mk(FIX_A), { ...SPEC_A, entry: { type: 'nope' } }).error);
  assert.ok(M.runBacktest(mk(FIX_A), { ...SPEC_A, entry: { type: 'close_above' } }).error); // value missing
  assert.ok(M.runBacktest(mk(FIX_A), { ...SPEC_A, stop: { type: 'points', value: 0 } }).error);
  assert.ok(M.runBacktest(mk(FIX_A), { ...SPEC_A, target: { type: 'xx', value: 1 } }).error);
  assert.deepEqual(M.runBacktest(mk(FIX_A).slice(0, 2), SPEC_A).trades, []);
  const flat = mk(Array.from({ length: 80 }, () => [10, 10, 10, 10]));
  for (const type of M.ENTRY_TYPES) {
    const r = M.runBacktest(flat, { ...SPEC_A, entry: { type, value: type.startsWith('rsi') ? 50 : 10, period: 5 } });
    assert.equal(r.error, undefined, type);
    assert.ok(Array.isArray(r.trades), type);
  }
  // ATR = 0 on flat bars -> stop distance 0 -> no trade (never divides by zero)
  const r0 = M.runBacktest(flat, {
    entry: { type: 'close_above', value: 5 },
    side: 'long',
    stop: { type: 'atr', value: 1 },
    target: { type: 'rr', value: 2 },
  });
  assert.equal(r0.trades.length, 0);
  // signal on the very last bar has no next open -> no trade
  const last = mk([...FIX_A.slice(0, 2), [9.2, 10.5, 9.1, 10.2]]);
  assert.equal(M.runBacktest(last, SPEC_A).trades.length, 0);
});

// ───────────────────────── B2 no look-ahead ─────────────────────────

const B2_SPECS = [
  { entry: { type: 'breakout_above', period: 10 } },
  { entry: { type: 'breakout_below', period: 10 } },
  { entry: { type: 'cross_above_ema', period: 10 } },
  { entry: { type: 'cross_below_ema', period: 10 } },
  { entry: { type: 'rsi_below', period: 8, value: 40 } },
  { entry: { type: 'rsi_above', period: 8, value: 60 } },
  { entry: { type: 'close_above', value: 100 } },
  { entry: { type: 'close_below', value: 100 } },
];

test('B2 changing a future bar never changes earlier trades (all entry types, both sides)', () => {
  const bars = randomWalk(800, 7, 100, 0.012);
  const K = 400;
  let comparedTotal = 0;
  for (const base of B2_SPECS) {
    for (const side of ['long', 'short']) {
      const spec = { ...base, side, stop: { type: 'atr', value: 1 }, target: { type: 'rr', value: 1.5 }, maxBars: 20 };
      const full = M.runBacktest(bars, spec).trades;
      // (a) overwrite everything from bar K on with violent garbage
      const rnd = mulberry32(99);
      const mutated = bars.map((b, i) =>
        i < K ? b : { ...b, open: b.open * (0.5 + rnd()), high: b.high * 3, low: b.low * 0.2, close: b.close * (0.5 + rnd() * 1.5) }
      );
      const a = M.runBacktest(mutated, spec).trades;
      const early = full.filter((t) => t.exitIdx < K);
      assert.deepEqual(a.filter((t) => t.exitIdx < K), early, `${base.entry.type}/${side} (mutate)`);
      // (b) a single bar K changed
      const one = bars.slice();
      one[K] = { ...one[K], open: 1, high: 1e6, low: 0.001, close: 5e5 };
      assert.deepEqual(M.runBacktest(one, spec).trades.filter((t) => t.exitIdx < K), early, `${base.entry.type}/${side} (one bar)`);
      // (c) truncating the data after K: every finished (non-'end') trade is identical to the full run
      const cut = M.runBacktest(bars.slice(0, K), spec).trades.filter((t) => t.reason !== 'end');
      assert.deepEqual(cut, full.slice(0, cut.length), `${base.entry.type}/${side} (truncate)`);
      comparedTotal += early.length;
    }
  }
  assert.ok(comparedTotal >= 40, `expected a meaningful number of early trades, got ${comparedTotal}`);
});

test('B2 the fill is the NEXT bar open, never the signal bar close', () => {
  const t = M.runBacktest(mk(FIX_A), SPEC_A).trades[0];
  assert.equal(t.entryIdx, t.signalIdx + 1);
  near(t.entry, FIX_A[t.entryIdx][0]);
  assert.notEqual(t.entry, FIX_A[t.signalIdx][3]);
});

// ───────────────────────── B3 historical analogs ─────────────────────────

function plantedSeries() {
  const L = 20;
  const H = 10;
  const n = 600;
  const rnd = mulberry32(2024);
  const rets = new Array(n).fill(0);
  for (let t = 1; t < n; t++) rets[t] = (rnd() - 0.5) * 0.008;
  const P = Array.from({ length: L }, (_, k) => 0.02 * Math.sin((2 * Math.PI * k) / 7) + 0.005 * ((k % 3) - 1));
  const planted = [100, 250, 400];
  for (const e of planted) {
    for (let k = 0; k < L; k++) rets[e - L + 1 + k] = P[k];
    for (let k = 1; k <= H; k++) rets[e + k] = 0.01;
  }
  for (let k = 0; k < L; k++) rets[n - L + k] = P[k]; // the "current" window repeats the pattern
  const bars = [];
  let c = 100;
  for (let t = 0; t < n; t++) {
    const o = c;
    if (t > 0) c = c * (1 + rets[t]);
    bars.push({ time: 1_599_955_200 + t * 86400, open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c, volume: 1 });
  }
  return { bars, planted, L, H };
}

test('B3 analog finder recovers a planted repeated pattern', () => {
  const { bars, planted, L, H } = plantedSeries();
  const r = M.findAnalogs(bars, { lookback: L, horizon: H, topK: 3 });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.matches.map((m) => m.endIdx).sort((a, b) => a - b), planted);
  for (const m of r.matches) assert.ok(m.corr > 0.9999, `corr ${m.corr}`);
  assert.equal(r.distribution.n, 3);
  near(r.distribution.upPct, 100);
  const fwd = (1.01 ** 10 - 1) * 100; // 10.4622%
  near(r.distribution.medianPct, fwd, 1e-6);
  near(r.distribution.p10Pct, fwd, 1e-6);
  near(r.distribution.p90Pct, fwd, 1e-6);
  assert.ok(r.excursion.mfeMedian > r.excursion.maeMedian, 'rising continuation: favourable > adverse excursion');
  assert.ok(r.excursion.maeMax >= 0);
  // dates are reported
  assert.equal(r.matches[0].time, bars[r.matches[0].endIdx].time);

  // with a larger topK the three planted windows still rank first and picks never overlap
  const r2 = M.findAnalogs(bars, { lookback: L, horizon: H, topK: 12 });
  assert.deepEqual(r2.matches.slice(0, 3).map((m) => m.endIdx).sort((a, b) => a - b), planted);
  assert.ok(r2.matches[3].corr < 0.95);
  const ends = r2.matches.map((m) => m.endIdx).sort((a, b) => a - b);
  for (let i = 1; i < ends.length; i++) assert.ok(ends[i] - ends[i - 1] >= L, 'non-overlapping');
  assert.ok(ends[ends.length - 1] <= bars.length - 1 - Math.max(L, H), 'never overlaps the current window');
});

test('B3 analog edge cases: too few bars, flat window; tool output shape', async () => {
  assert.ok(M.findAnalogs(randomWalk(20, 3), { lookback: 20, horizon: 10 }).error);
  const flat = mk(Array.from({ length: 200 }, () => [10, 10, 10, 10]));
  assert.match(M.findAnalogs(flat, {}).error, /平盤/);
  const { bars } = plantedSeries();
  const out = await M.runTool('historical_analogs', { lookback: 20, horizon: 10, topK: 3 }, { getBars: async () => bars, getSymbolInfo: async () => ({ symbol: 'TEST', resolution: '1D' }) });
  assert.equal(out.error, undefined);
  assert.equal(out.symbol, 'TEST');
  assert.equal(out.matches, 3);
  assert.equal(out.upPct, 100);
  assert.ok(out.warnings.some((w) => /10/.test(w)), 'warns about < 10 analogs');
  assert.equal(out.top.length, 3);
  assert.match(out.top[0].date, /^\d{4}-\d{2}-\d{2}$/);
});

// ───────────────────────── B4 contract + speed ─────────────────────────

const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
function walkSchema(s, path, problems) {
  if (!s || typeof s !== 'object') return;
  for (const bad of ['$ref', 'oneOf', 'anyOf', 'allOf']) if (bad in s) problems.push(`${path}: ${bad}`);
  if (s.type !== undefined && !ALLOWED_TYPES.has(s.type)) problems.push(`${path}: type ${s.type}`);
  for (const [k, v] of Object.entries(s.properties || {})) walkSchema(v, `${path}.${k}`, problems);
  if (s.items) walkSchema(s.items, `${path}[]`, problems);
}

test('B4 TOOL_DEFS follow the coord2 contract', () => {
  assert.ok(Array.isArray(M.TOOL_DEFS));
  assert.deepEqual(M.TOOL_DEFS.map((d) => d.name), ['quick_backtest', 'historical_analogs']);
  for (const d of M.TOOL_DEFS) {
    assert.match(d.description, /[一-鿿]/, `${d.name} description is Traditional Chinese`);
    assert.ok(d.description.length < 400);
    assert.equal(d.parameters.type, 'object');
    assert.equal(typeof d.parameters.properties, 'object');
    assert.ok(Array.isArray(d.parameters.required));
    for (const r of d.parameters.required) assert.ok(r in d.parameters.properties, `${d.name}.${r}`);
    const problems = [];
    walkSchema(d.parameters, d.name, problems);
    assert.deepEqual(problems, []);
  }
  assert.deepEqual(M.TOOL_DEFS[0].parameters.required, ['entry', 'side', 'stop', 'target']);
});

test('B4 runTool: compact JSON, summary, warnings, errors are plain objects', async () => {
  const bars = randomWalk(500, 11, 100, 0.012);
  let asked = null;
  const ctx = {
    getBars: async (count) => {
      asked = count;
      return bars;
    },
    getSymbolInfo: async () => ({ symbol: 'BTCUSDT', resolution: '60' }),
  };
  const out = await M.runTool(
    'quick_backtest',
    { entry: { type: 'breakout_above', period: 10 }, side: 'long', stop: { type: 'atr', value: 1 }, target: { type: 'rr', value: 2 }, maxBars: 30 },
    ctx
  );
  assert.equal(asked, 500);
  assert.equal(out.error, undefined);
  assert.equal(out.symbol, 'BTCUSDT');
  assert.equal(typeof out.summary, 'string');
  assert.match(out.summary, /[一-鿿]/);
  assert.ok(Array.isArray(out.warnings));
  assert.ok(JSON.stringify(out).length < 3000, `len ${JSON.stringify(out).length}`);
  assert.ok(out.trades > 0);
  assert.ok(out.last5.length <= 5 && out.last5.length === Math.min(5, out.trades));
  if (out.trades < 30) assert.ok(out.warnings.some((w) => /30/.test(w)), 'warns when trades < 30');
  // numbers are rounded
  for (const k of ['winRatePct', 'avgR', 'expectancyR', 'profitFactor', 'maxDrawdownR', 'avgBarsHeld']) {
    if (out[k] !== null) assert.ok(String(out[k]).length <= 8, `${k}=${out[k]}`);
  }
  // consistency with the pure functions
  const res = M.runBacktest(bars, out.strategy ? { entry: out.strategy.entry, side: 'long', stop: out.strategy.stop, target: out.strategy.target, maxBars: 30 } : {});
  assert.equal(res.trades.length, out.trades);

  const an = await M.runTool('historical_analogs', {}, ctx);
  assert.equal(an.error, undefined);
  assert.equal(typeof an.summary, 'string');
  assert.ok(Array.isArray(an.warnings));
  assert.ok(JSON.stringify(an).length < 3000, `len ${JSON.stringify(an).length}`);
  assert.ok(an.matches > 0 && an.top.length <= 10);

  // errors: plain objects, never throw
  const bad = await M.runTool('quick_backtest', { entry: { type: 'x' }, side: 'long' }, ctx);
  assert.ok(bad.error && bad.summary);
  const unk = await M.runTool('nope', {}, ctx);
  assert.ok(unk.error);
  const few = await M.runTool('quick_backtest', { ...{ entry: { type: 'close_above', value: 1 }, side: 'long', stop: { type: 'pct', value: 1 }, target: { type: 'rr', value: 1 } } }, { getBars: async () => bars.slice(0, 10) });
  assert.ok(few.error);
  const boom = await M.runTool('historical_analogs', {}, { getBars: async () => { throw new Error('boom'); } });
  assert.match(boom.error, /boom/);
});

test('B4 runtime < 300 ms for 5000 bars (every entry type + analogs)', async () => {
  const bars = randomWalk(5000, 5, 100, 0.01);
  const ctx = { getBars: async () => bars, getSymbolInfo: async () => ({ symbol: 'X', resolution: '5' }) };
  const times = {};
  const specs = [
    { type: 'breakout_above', period: 20 },
    { type: 'breakout_below', period: 20 },
    { type: 'cross_above_ema', period: 20 },
    { type: 'cross_below_ema', period: 20 },
    { type: 'rsi_below', value: 30 },
    { type: 'rsi_above', value: 70 },
    { type: 'close_above', value: 100 },
    { type: 'close_below', value: 100 },
  ];
  await M.runTool('historical_analogs', { bars: 5000 }, ctx); // warm-up JIT
  for (const entry of specs) {
    const t0 = performance.now();
    const out = await M.runTool('quick_backtest', { entry, side: 'long', stop: { type: 'atr', value: 1.5 }, target: { type: 'rr', value: 2 }, bars: 5000 }, ctx);
    times[entry.type] = performance.now() - t0;
    assert.equal(out.error, undefined, entry.type);
    assert.equal(out.barsUsed, 5000);
    assert.ok(JSON.stringify(out).length < 3000);
  }
  const t1 = performance.now();
  const an = await M.runTool('historical_analogs', { lookback: 20, horizon: 10, topK: 30, bars: 5000 }, ctx);
  times.analogs = performance.now() - t1;
  assert.equal(an.error, undefined);
  assert.ok(an.matches >= 20);
  console.log('timings ms:', JSON.stringify(Object.fromEntries(Object.entries(times).map(([k, v]) => [k, Math.round(v * 10) / 10]))));
  for (const [k, v] of Object.entries(times)) assert.ok(v < 300, `${k} took ${v} ms`);
});

test('F1 analog matches never have forward bars inside the current window (periodic series)', () => {
  const L = 20, H = 10, n = 300;
  const bars = [];
  let c = 100;
  for (let t = 0; t < n; t++) {
    const o = c;
    c = o * (1 + 0.01 * Math.sin((2 * Math.PI * t) / 20) + 0.002 * Math.cos(t / 3));
    bars.push({ time: 1_599_955_200 + t * 86400, open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c, volume: 1 });
  }
  const r = M.findAnalogs(bars, { lookback: L, horizon: H, topK: 50 });
  assert.equal(r.error, undefined);
  assert.ok(r.matches.length > 3);
  for (const m of r.matches) assert.ok(m.endIdx + H < n - L, `match ${m.endIdx} forward bars enter current window`);
  assert.ok(M.findAnalogs(randomWalk(2 * L + H, 3), { lookback: L, horizon: H }).error);
});
