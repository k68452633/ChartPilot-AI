// S1: src/lib/paper/engine.js — pure paper-trading engine.
// S1-B parity with runBacktest, S1-C F5/F6/F7 fills, S1-D F2/F3 timing, S1-E F9/F10 sizing + money, S1-F F11/F10/F12.
// Run: node --test tests/ext/paper-engine.test.mjs
// Expected numbers in the hand-computed cases are derived by hand (steps in the comments), not by running the code.
import test from 'node:test';
import assert from 'node:assert/strict';

const E = await import('../../src/lib/paper/engine.js');
const B = await import('../../src/lib/analysis/backtest.js');

const near = (a, b, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);

const IV = '60';
const STEP = 3600;
const T0 = 1_700_000_000;
const SYM = 'X';

/** rows: [open, high, low, close] -> bars, 1h apart, oldest first. */
const mk = (rows) => rows.map(([open, high, low, close], i) => ({ time: T0 + i * STEP, open, high, low, close }));
const bt = (i) => T0 + i * STEP; // open time of bar i

const acct = (settings = {}, initialBalance = 10000) =>
  E.createAccount({ initialBalance, now: T0, settings: { feePct: 0, slippagePct: 0, ...settings } });

function place(s, o, now) {
  const r = E.placeOrder(s, { symbol: SYM, interval: IV, qty: 1, ...o }, { now });
  assert.ok(r.ok, r.error);
  return r.state;
}
/** Process `bars`; `now` defaults to "every bar is closed". */
const run = (s, bars, now = bars[bars.length - 1].time + STEP) => E.processBars(s, { symbol: SYM, interval: IV, bars, now });

/** One entry order at the close of bar 0 (= open of bar 1) over `rows`; returns the processed result. */
function scenario(rows, order, settings = {}) {
  const bars = mk(rows);
  const s = place(acct(settings), order, bt(1));
  return run(s, bars);
}

// ───────────────────────── S1-B parity with runBacktest ─────────────────────────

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
function randomWalk(n, seed, start = 100, vol = 0.012) {
  const rnd = mulberry32(seed);
  const out = [];
  let c = start;
  for (let i = 0; i < n; i++) {
    const o = c * (1 + (rnd() - 0.5) * vol * 0.6); // gaps
    c = o * (1 + (rnd() - 0.5) * 2 * vol);
    const hi = Math.max(o, c) * (1 + rnd() * vol * 0.5);
    const lo = Math.min(o, c) * (1 - rnd() * vol * 0.5);
    out.push({ time: T0 + i * STEP, open: o, high: hi, low: lo, close: c, volume: 1000 });
  }
  return out;
}

const PARITY_SPECS = [
  { entry: { type: 'breakout_above', period: 10 }, side: 'long', stop: { type: 'pct', value: 1 }, target: { type: 'rr', value: 2 }, maxBars: 25 },
  { entry: { type: 'cross_below_ema', period: 12 }, side: 'short', stop: { type: 'atr', value: 1.5 }, target: { type: 'atr', value: 2.5 }, maxBars: 30 },
  { entry: { type: 'rsi_below', period: 14, value: 35 }, side: 'long', stop: { type: 'pct', value: 0.8 }, target: { type: 'pct', value: 1.2 }, maxBars: 4 },
  { entry: { type: 'breakout_below', period: 8 }, side: 'short', stop: { type: 'points', value: 1.2 }, target: { type: 'rr', value: 1.5 }, maxBars: 12 },
];

/** Feed every backtest signal as a market order at the signal bar's close time with the same SL / TP / maxBars. */
function paperFromBacktest(bars, spec, trades) {
  const open = { feePct: 0, slippagePct: 0, maxPositions: 1000, maxLeverage: 1e9 };
  let s = E.createAccount({ initialBalance: 1e9, now: T0, settings: open });
  for (const t of trades) {
    const r = E.placeOrder(
      s,
      { symbol: SYM, interval: IV, side: spec.side, type: 'market', qty: 1, stopLoss: t.stop, takeProfit: t.target, maxBars: spec.maxBars },
      { now: bars[t.signalIdx].time + STEP }
    );
    assert.ok(r.ok, r.error);
    s = r.state;
  }
  return run(s, bars);
}

test('S1-B parity: market orders at signal close == runBacktest trades (fee = slip = 0)', () => {
  const reasons = new Set();
  PARITY_SPECS.forEach((raw, k) => {
    const bars = randomWalk(700, 11 + k);
    const bt1 = B.runBacktest(bars, raw);
    assert.ok(!bt1.error, bt1.error);
    const expected = bt1.trades.filter((t) => t.reason !== 'end'); // the engine never force-closes at the end of the data
    assert.ok(expected.length >= 3, `spec ${k} must produce >= 3 closed trades, got ${expected.length}`);
    for (const t of expected) reasons.add(t.reason);
    const res = paperFromBacktest(bars, bt1.spec, expected);
    const got = res.state.trades;
    assert.equal(got.length, expected.length, `spec ${k} trade count`);
    expected.forEach((e, i) => {
      const g = got[i];
      assert.equal(g.entryTime, e.entryTime, `spec ${k} #${i} entryTime`);
      assert.equal(g.exitTime, e.exitTime, `spec ${k} #${i} exitTime`);
      near(g.entry, e.entry, 1e-9, `spec ${k} #${i} entry`);
      near(g.exit, e.exit, 1e-9, `spec ${k} #${i} exit`);
      assert.equal(g.reason, e.reason, `spec ${k} #${i} reason`);
      near(g.r, e.r, 1e-9, `spec ${k} #${i} r`);
      assert.equal(g.bars, e.bars, `spec ${k} #${i} bars`);
      assert.equal(g.side, e.side);
    });
    // computeStats works on engine trades unchanged
    near(B.computeStats(got).totalR, B.computeStats(expected).totalR, 1e-9, `spec ${k} totalR`);
  });
  assert.ok(reasons.has('stop') && reasons.has('target') && reasons.has('time'), `parity must cover stop/target/time, got ${[...reasons]}`);
});

test('S1-B parity: feeding bars in growing chunks (last bar forming) == one batch == re-processing', () => {
  const bars = randomWalk(400, 99);
  const bt1 = B.runBacktest(bars, PARITY_SPECS[0]);
  const expected = bt1.trades.filter((t) => t.reason !== 'end');
  const batch = paperFromBacktest(bars, bt1.spec, expected).state;

  const open = { feePct: 0, slippagePct: 0, maxPositions: 1000, maxLeverage: 1e9 };
  let s = E.createAccount({ initialBalance: 1e9, now: T0, settings: open });
  for (const t of expected) {
    s = E.placeOrder(s, { symbol: SYM, interval: IV, side: bt1.spec.side, type: 'market', qty: 1, stopLoss: t.stop, takeProfit: t.target, maxBars: bt1.spec.maxBars }, { now: bars[t.signalIdx].time + STEP }).state;
  }
  for (let end = 5; end <= bars.length; end += 7) {
    const slice = bars.slice(0, end);
    // last bar forming: now is inside it. Then again with the same bars, now past it.
    s = E.processBars(s, { symbol: SYM, interval: IV, bars: slice, now: slice[slice.length - 1].time + 60 }).state;
    s = E.processBars(s, { symbol: SYM, interval: IV, bars: slice, now: slice[slice.length - 1].time + STEP }).state;
  }
  s = run(s, bars).state;
  const strip = (t) => ({ ...t, id: undefined });
  assert.deepEqual(s.trades.map(strip), batch.trades.map(strip));
});

// ───────────────────────── S1-C: F5 limit / stop entries ─────────────────────────

const SLIP = { slippagePct: 0.02 };
const bar0 = [100, 101, 99, 100];

test('S1-C F5 limit buy: gap fill at the open (no slippage), touch fill at the limit price, no touch no fill', () => {
  const o = { side: 'long', type: 'limit', price: 99, stopLoss: 90 };
  let r = scenario([bar0, [98, 99, 97, 98], [98, 99, 97, 98]], o, SLIP);
  assert.equal(r.state.positions[0].entry, 98, 'open <= price -> fill at open, no slippage');
  r = scenario([bar0, [100.5, 101, 98.5, 100], [100, 101, 99.5, 100]], o, SLIP);
  assert.equal(r.state.positions[0].entry, 99, 'touch -> fill at the limit price, no slippage');
  r = scenario([bar0, [100.5, 101, 99.5, 100], [100, 101, 99.5, 100]], o, SLIP);
  assert.equal(r.state.positions.length, 0);
  assert.equal(r.state.orders[0].status, 'open');
});

test('S1-C F5 stop buy: gap fill at open+slip, touch fill at price+slip', () => {
  const o = { side: 'long', type: 'stop', price: 101, stopLoss: 90 };
  let r = scenario([bar0, [102, 103, 101.5, 102], [102, 103, 101.5, 102]], o, SLIP);
  near(r.state.positions[0].entry, 102 * 1.0002, 1e-9, 'gap');
  r = scenario([bar0, [100, 101.5, 99.5, 101], [100, 101, 99.5, 100]], o, SLIP);
  near(r.state.positions[0].entry, 101 * 1.0002, 1e-9, 'touch');
});

test('S1-C F5 mirrored (sell limit / sell stop)', () => {
  let o = { side: 'short', type: 'limit', price: 101, stopLoss: 110 };
  let r = scenario([bar0, [102, 103, 101.5, 102], [102, 103, 101.5, 102]], o, SLIP);
  assert.equal(r.state.positions[0].entry, 102, 'sell limit gap: open >= price -> open');
  r = scenario([bar0, [100, 101.5, 99.5, 100], [100, 101, 99.5, 100]], o, SLIP);
  assert.equal(r.state.positions[0].entry, 101, 'sell limit touch');
  o = { side: 'short', type: 'stop', price: 99, stopLoss: 110 };
  r = scenario([bar0, [98, 98.5, 97, 98], [98, 98.5, 97, 98]], o, SLIP);
  near(r.state.positions[0].entry, 98 * 0.9998, 1e-9, 'sell stop gap');
  r = scenario([bar0, [100, 100.5, 98.5, 99], [100, 101, 99.5, 100]], o, SLIP);
  near(r.state.positions[0].entry, 99 * 0.9998, 1e-9, 'sell stop touch');
});

// ───────────────────────── S1-C: F6 exits ─────────────────────────

/** Long: entry at the open of bar 1 (100), SL 95, TP 110. `row` is bar 2. Short mirrored: SL 105, TP 90. */
function exitCase(side, row, settings = {}) {
  const long = side === 'long';
  const rows = [bar0, [100, 101, 99, 100], row];
  return scenario(rows, { side, type: 'market', stopLoss: long ? 95 : 105, takeProfit: long ? 110 : 90 }, settings);
}

test('S1-C F6 long exits: gap stop, gap target, same-bar SL+TP = stop, TP only', () => {
  let r = exitCase('long', [94, 95, 93, 94]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['stop', 94], 'gap through SL exits at the open');
  r = exitCase('long', [111, 112, 110, 111]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['target', 111], 'gap through TP exits at the open');
  r = exitCase('long', [100, 111, 94, 100]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['stop', 95], 'same bar SL+TP -> stop first');
  r = exitCase('long', [100, 111, 99, 100]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['target', 110]);
  assert.equal(r.state.trades[0].exitTime, bt(2));
  r = exitCase('long', [100, 109, 96, 100]);
  assert.equal(r.state.trades.length, 0, 'inside the range: still open');
});

test('S1-C F6 short exits (mirrored)', () => {
  let r = exitCase('short', [106, 107, 105.5, 106]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['stop', 106]);
  r = exitCase('short', [89, 90, 88, 89]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['target', 89]);
  r = exitCase('short', [100, 106, 89, 100]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['stop', 105], 'same bar -> stop');
  r = exitCase('short', [100, 101, 89, 100]);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['target', 90]);
});

test('S1-C F6 slippage: stop exits (also gap stops) are adverse, target exits are not', () => {
  let r = exitCase('long', [100, 109, 94, 100], SLIP);
  near(r.state.trades[0].exit, 95 * 0.9998, 1e-9, 'long stop sells lower');
  r = exitCase('long', [100, 111, 99, 100], SLIP);
  assert.equal(r.state.trades[0].exit, 110, 'target: no slippage');
  r = exitCase('long', [94, 95, 93, 94], SLIP);
  near(r.state.trades[0].exit, 94 * 0.9998, 1e-9, 'gap stop');
  r = exitCase('short', [100, 106, 99, 100], SLIP);
  near(r.state.trades[0].exit, 105 * 1.0002, 1e-9, 'short stop buys higher');
});

// ───────────────────────── S1-C: F7 fill-bar rules ─────────────────────────

test('S1-C F7 market entry: the intrabar exit part runs on the fill bar itself', () => {
  const o = { side: 'long', type: 'market', stopLoss: 95, takeProfit: 110 };
  let r = scenario([bar0, [100, 111, 94, 100]], o);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit, r.state.trades[0].exitTime, r.state.trades[0].bars], ['stop', 95, bt(1), 1], 'SL+TP on the fill bar -> stop');
  r = scenario([bar0, [100, 111, 99, 100]], o);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit, r.state.trades[0].exitTime], ['target', 110, bt(1)]);
});

test('S1-C F7 intrabar limit entry: only the SL is checked on the fill bar, TP from the next bar', () => {
  const o = { side: 'long', type: 'limit', price: 98, stopLoss: 95, takeProfit: 104 };
  // fill bar touches the limit (low 97) and the TP (high 105): no exit on that bar
  let r = scenario([bar0, [100, 105, 97, 101], [101, 105, 100, 103]], o);
  assert.equal(r.state.positions.length, 0);
  assert.equal(r.state.trades.length, 1);
  const t = r.state.trades[0];
  assert.deepEqual([t.entry, t.exit, t.reason, t.entryTime, t.exitTime, t.bars], [98, 104, 'target', bt(1), bt(2), 2]);
  // the same bar also reaches the SL -> stop on the fill bar
  r = scenario([bar0, [100, 101, 94, 95], [95, 99, 94, 98]], o);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit, r.state.trades[0].exitTime], ['stop', 95, bt(1)]);
  // a limit that gaps (fills at the open) still gets the full intrabar part on its fill bar
  r = scenario([bar0, [97, 105, 96, 104]], { ...o, stopLoss: 90 });
  assert.deepEqual([r.state.trades[0].entry, r.state.trades[0].reason, r.state.trades[0].exitTime], [97, 'target', bt(1)]);
});

test('S1-C F8 maxBars exits at the close of the bar where bars held >= maxBars (fill bar = 1); expiresAt expires the order', () => {
  const o = { side: 'long', type: 'market', stopLoss: 90, takeProfit: 130, maxBars: 3 };
  let r = scenario([bar0, [100, 101, 99, 100.5], [100.5, 102, 100, 101], [101, 103, 100, 102.5], [102, 104, 101, 103]], o);
  const t = r.state.trades[0];
  assert.deepEqual([t.reason, t.exit, t.exitTime, t.bars], ['time', 102.5, bt(3), 3]);
  r = scenario([bar0, [100, 101, 99, 100], [100, 101, 99, 100]], { side: 'long', type: 'limit', price: 50, stopLoss: 40, expiresAt: bt(2) });
  assert.equal(r.state.orders[0].status, 'expired');
});

// ───────────────────────── S1-D: F2 forming bar, F3 timing, re-processing ─────────────────────────

test('S1-D F2 forming bar gets only the open phase; its high/low phase runs when it closes', () => {
  const bars = mk([bar0, [100, 120, 50, 100]]); // bar 1 would stop out a long with SL 95
  const s0 = place(acct(), { side: 'long', type: 'market', stopLoss: 95, takeProfit: 130 }, bt(1));
  let r = run(s0, bars, bt(1) + 100); // bar 1 is forming
  assert.equal(r.state.positions.length, 1, 'market order filled at the forming bar open');
  assert.equal(r.state.positions[0].entry, 100);
  assert.equal(r.state.trades.length, 0, 'low 50 of the forming bar is not used yet');
  assert.deepEqual(r.state.cursor[`${SYM}|${IV}`], { openDone: bt(1), closedDone: bt(0) });
  assert.equal(r.state.positions[0].mark, 100, 'equity mark = forming bar close');
  r = run(r.state, bars, bt(1) + STEP); // the bar is now closed
  assert.equal(r.state.trades.length, 1);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit], ['stop', 95]);
  assert.deepEqual(r.state.cursor[`${SYM}|${IV}`], { openDone: bt(1), closedDone: bt(1) });
});

test('S1-D F2 a gap through the SL on the forming bar exits at once (open phase)', () => {
  const s0 = place(acct(), { side: 'long', type: 'market', stopLoss: 95, takeProfit: 130 }, bt(1));
  const closedBars = mk([bar0, [100, 101, 99, 100]]);
  let r = run(s0, closedBars);
  assert.equal(r.state.positions.length, 1);
  const bars = mk([bar0, [100, 101, 99, 100], [90, 92, 89, 91]]);
  r = run(r.state, bars, bt(2) + 5);
  assert.equal(r.state.trades.length, 1);
  assert.deepEqual([r.state.trades[0].exit, r.state.trades[0].reason, r.state.trades[0].exitTime], [90, 'stop', bt(2)]);
});

test('S1-D F3 position SL change made during a forming bar applies from the NEXT bar', () => {
  const rows = [bar0, [100, 101, 99, 100], [100, 102, 96, 101], [101, 102, 98.5, 100]];
  const bars = mk(rows);
  let r = run(place(acct(), { side: 'long', type: 'market', stopLoss: 95 }, bt(1)), bars.slice(0, 3), bt(2) + 10); // bar 2 forming
  assert.equal(r.state.positions.length, 1);
  const m = E.modifyPosition(r.state, r.state.positions[0].id, { stopLoss: 99 }, { now: bt(2) + 10 });
  assert.ok(m.ok, m.error);
  assert.equal(m.state.positions[0].stopLoss, 95, 'old value until the next bar');
  r = run(m.state, bars.slice(0, 3), bt(2) + STEP); // bar 2 closes (low 96 would hit a 99 stop, but not the old 95)
  assert.equal(r.state.trades.length, 0, 'bar 2 still uses the old SL');
  r = run(r.state, bars); // bar 3: low 98.5 <= 99
  assert.equal(r.state.trades.length, 1);
  assert.deepEqual([r.state.trades[0].reason, r.state.trades[0].exit, r.state.trades[0].exitTime], ['stop', 99, bt(3)]);
  assert.equal(r.state.trades[0].r, (99 - 100) / 5, 'R still uses the initial stop');
});

test('S1-D F3 order cancel / price change during a forming bar applies from the next bar', () => {
  const rows = [bar0, [100, 101, 99.5, 100], [100, 101, 89, 100], [100, 101, 89, 100]];
  const bars = mk(rows);
  const base = place(acct(), { side: 'long', type: 'limit', price: 90, stopLoss: 80 }, bt(1));
  const forming = run(base, bars.slice(0, 3), bt(2) + 10).state; // bar 2 forming, order untouched so far
  // cancel at bar 2's forming time: bar 2 (low 89) can still fill it
  const c = E.cancelOrder(forming, forming.orders[0].id, { now: bt(2) + 10 });
  assert.ok(c.ok, c.error);
  let r = run(c.state, bars.slice(0, 3), bt(2) + STEP);
  assert.equal(r.state.positions.length, 1, 'filled on bar 2 with the old (open) order');
  assert.equal(r.state.positions[0].entry, 90);
  // a cancel made during bar 1's forming phase kills it before bar 2
  const f1 = run(base, bars.slice(0, 2), bt(1) + 10).state;
  const c1 = E.cancelOrder(f1, f1.orders[0].id, { now: bt(1) + 10 });
  r = run(c1.state, bars);
  assert.equal(r.state.positions.length, 0);
  assert.equal(r.state.orders[0].status, 'cancelled');
  // a price change made on bar 1 (forming) to 70: bar 2 and 3 no longer touch it
  const m = E.modifyOrder(f1, f1.orders[0].id, { price: 70, stopLoss: 60 }, { now: bt(1) + 10 });
  assert.ok(m.ok, m.error);
  r = run(m.state, bars);
  assert.equal(r.state.positions.length, 0);
  assert.equal(r.state.orders[0].price, 70);
});

test('S1-D F3 an order placed at a bar time whose open phase already ran waits for the next bar', () => {
  const bars = mk([bar0, [100, 101, 99, 100], [105, 106, 104, 105]]);
  let r = run(acct(), bars.slice(0, 2), bt(1)); // bar 1 just opened (forming): open phase done
  const o = E.placeOrder(r.state, { symbol: SYM, interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 90 }, { now: bt(1) });
  assert.ok(o.ok);
  assert.equal(o.order.activeFrom, bt(1) + 1);
  r = run(o.state, bars);
  assert.equal(r.state.positions[0].entry, 105, 'filled at the open of bar 2, not bar 1');
});

test('S1-D re-processing the same (and overlapping) bars adds no fills, trades or events', () => {
  const bars = randomWalk(300, 5);
  const bt1 = B.runBacktest(bars, PARITY_SPECS[0]);
  const expected = bt1.trades.filter((t) => t.reason !== 'end');
  const once = paperFromBacktest(bars, bt1.spec, expected);
  const again = run(once.state, bars);
  assert.deepEqual(again.state, once.state);
  assert.deepEqual([again.fills.length, again.trades.length, again.events.length], [0, 0, 0]);
  const overlap = run(once.state, bars.slice(100));
  assert.deepEqual(overlap.state, once.state);
  assert.equal(once.state.fills.length > 0, true);
});

test('S1-D the input state is never mutated', () => {
  const s0 = place(acct(), { side: 'long', type: 'market', stopLoss: 95, takeProfit: 110 }, bt(1));
  const frozen = JSON.stringify(s0);
  run(s0, mk([bar0, [100, 111, 99, 100]]));
  E.flatten(s0, { now: bt(2) });
  E.setPaused(s0, true);
  assert.equal(JSON.stringify(s0), frozen);
});

// ───────────────────────── S1-E: F9 sizing, F10 money ─────────────────────────

test('S1-E F9 riskPct sizing: floor_step((equity * risk%) / (|fill - stop| * pointValue))', () => {
  // equity 10000, risk 1% = 100, entry 100, stop 95 -> 100 / 5 = 20
  let r = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 1, stopLoss: 95 });
  assert.equal(r.state.positions[0].qty, 20);
  // pointValue 5 for X: 100 / (5 * 5) = 4
  r = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 1, stopLoss: 95 }, { pointValue: { X: 5 } });
  assert.equal(r.state.positions[0].qty, 4);
  // floored to the step: 100 / 3 = 33.333.. -> 33.3333 (step 0.0001); with step 1 -> 33
  r = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 1, stopLoss: 97 });
  assert.equal(r.state.positions[0].qty, 33.3333);
  r = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 1, stopLoss: 97 }, { qtyStep: 1 });
  assert.equal(r.state.positions[0].qty, 33);
  // short uses the same distance
  r = scenario([bar0, [100, 101, 99, 100]], { side: 'short', type: 'market', qty: undefined, riskPct: 1, stopLoss: 105 });
  assert.equal(r.state.positions[0].qty, 20);
});

test('S1-E F9 leverage clamp: qty * fill * pointValue <= equity * maxLeverage', () => {
  // risk 2% = 200 over a 0.1 stop -> 2000 units = 200000 notional; leverage 1 clamps to 10000 / 100 = 100
  let r = scenario([bar0, [100, 101, 99.95, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 2, stopLoss: 99.9 });
  assert.equal(r.state.positions[0].qty, 100);
  r = scenario([bar0, [100, 101, 99.95, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 2, stopLoss: 99.9 }, { maxLeverage: 3 });
  assert.equal(r.state.positions[0].qty, 300);
  // a given qty is clamped too
  r = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: 500, stopLoss: 95 }, { maxRiskPct: 100 });
  assert.equal(r.state.positions[0].qty, 100);
});

test('S1-E F9 rejects: riskPct > maxRiskPct, qty rounds to 0, wrong-side stop, one position per symbol, maxPositions, malformed', () => {
  const s0 = acct();
  let r = E.placeOrder(s0, { symbol: SYM, interval: IV, side: 'long', type: 'market', riskPct: 2.5, stopLoss: 95 }, { now: bt(1) });
  assert.equal(r.ok, false);
  assert.equal(r.order.status, 'rejected');
  assert.match(r.order.reason, /maxRiskPct/);
  assert.equal(r.state.orders[0].status, 'rejected', 'the rejected order is recorded');
  // qty rounds to 0 at fill time (step 1: 100 risk / 500 dist = 0.2)
  const res = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', qty: undefined, riskPct: 1, stopLoss: 95 }, { qtyStep: 1, pointValue: { X: 100 } });
  assert.equal(res.state.positions.length, 0);
  assert.equal(res.state.orders[0].status, 'rejected');
  assert.match(res.state.orders[0].reason, /qty/);
  // stop on the wrong side of the actual fill price (market order: known only at the fill)
  const w = scenario([bar0, [100, 101, 99, 100]], { side: 'long', type: 'market', stopLoss: 101 });
  assert.equal(w.state.orders[0].status, 'rejected');
  assert.equal(w.state.positions.length, 0);
  // wrong side is also caught at placement when the price is known
  assert.equal(E.placeOrder(s0, { symbol: SYM, interval: IV, side: 'long', type: 'limit', price: 99, qty: 1, stopLoss: 100 }, { now: bt(1) }).ok, false);
  // one position per symbol: a second entry is rejected at placement
  const filled = run(place(s0, { side: 'long', type: 'market', stopLoss: 95 }, bt(1)), mk([bar0, [100, 101, 99, 100]])).state;
  r = E.placeOrder(filled, { symbol: SYM, interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 95 }, { now: bt(2) });
  assert.equal(r.ok, false);
  assert.match(r.error, /already open/);
  // maxPositions counts positions + open entry orders
  let m = acct({ maxPositions: 2 });
  for (const sym of ['A', 'B']) m = E.placeOrder(m, { symbol: sym, interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 95 }, { now: bt(1) }).state;
  r = E.placeOrder(m, { symbol: 'C', interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 95 }, { now: bt(1) });
  assert.equal(r.ok, false);
  assert.match(r.error, /maxPositions/);
  // malformed input: error, nothing recorded
  for (const bad of [{ side: 'up' }, { side: 'long', stopLoss: 0 }, { side: 'long', stopLoss: 95 }, { side: 'long', type: 'limit', stopLoss: 95, qty: 1 }]) {
    r = E.placeOrder(s0, { symbol: SYM, interval: IV, type: 'market', ...bad }, { now: bt(1) });
    assert.equal(r.ok, false);
    assert.equal(r.state.orders.length, 0);
  }
});

test('S1-E F10 pnl / fees / slippage against a hand-computed case (defaults feePct 0.05, slippagePct 0.02)', () => {
  assert.equal(E.DEFAULT_SETTINGS.feePct, 0.05);
  assert.equal(E.DEFAULT_SETTINGS.slippagePct, 0.02);
  const defaults = E.createAccount({ initialBalance: 10000, now: T0 });
  assert.deepEqual([defaults.settings.feePct, defaults.settings.slippagePct, defaults.settings.maxRiskPct, defaults.settings.maxPositions, defaults.settings.maxLeverage, defaults.settings.autoPauseDdPct], [0.05, 0.02, 2, 3, 1, 20]);
  // long qty 10, market at open 100 -> fill 100 * 1.0002 = 100.02 (entry fee 0.0005 * 100.02 * 10 = 0.5001)
  // bar 2 high 112 >= TP 110 -> exit 110 (target, no slippage)
  // gross = (110 - 100.02) * 10 = 99.8 ; fees = 0.0005 * (100.02 + 110) * 10 = 0.0005 * 2100.2 = 1.0501
  // pnl = 99.8 - 1.0501 = 98.7499 ; r = 9.98 / |100.02 - 95| = 9.98 / 5.02
  const bars = mk([bar0, [100, 101, 99, 100], [101, 112, 100, 111]]);
  const s0 = place(defaults, { side: 'long', type: 'market', qty: 10, stopLoss: 95, takeProfit: 110 }, bt(1));
  const mid = run(s0, bars.slice(0, 2));
  near(mid.state.positions[0].entry, 100.02, 1e-9);
  near(mid.state.positions[0].fees, 0.5001, 1e-9);
  // unrealized at mark 100: (100 - 100.02) * 10 - 0.5001 = -0.7001 -> equity 9999.2999
  near(E.getEquity(mid.state), 10000 - 0.7001, 1e-9);
  const r = run(s0, bars);
  const t = r.state.trades[0];
  near(t.entry, 100.02);
  assert.equal(t.exit, 110);
  assert.equal(t.reason, 'target');
  near(t.fees, 1.0501, 1e-9);
  near(t.pnl, 98.7499, 1e-9);
  near(t.r, 9.98 / 5.02, 1e-9);
  near(r.state.balance, 10098.7499, 1e-9);
  assert.equal(r.state.positions.length, 0);
  // short with a stop exit: qty 5, fill 200 * 0.9998 = 199.96, SL 210 hit -> exit 210 * 1.0002 = 210.042
  // gross = (199.96 - 210.042) * 5 = -50.41 ; fees = 0.0005 * (199.96 + 210.042) * 5 = 1.025005 ; pnl = -51.435005
  const sb = mk([[200, 201, 199, 200], [200, 205, 199, 201], [201, 211, 200, 205]]);
  const rs = run(place(defaults, { side: 'short', type: 'market', qty: 5, stopLoss: 210 }, bt(1)), sb);
  const ts = rs.state.trades[0];
  near(ts.entry, 199.96, 1e-9);
  near(ts.exit, 210.042, 1e-9);
  near(ts.pnl, -51.435005, 1e-9);
  near(ts.r, -(210.042 - 199.96) / (210 - 199.96), 1e-9);
  near(rs.state.balance, 10000 - 51.435005, 1e-9);
});

test('S1-E pointValue multiplies pnl and fees', () => {
  // qty 2, pointValue 50, entry 100 -> exit 110 (target): gross (10) * 2 * 50 = 1000 ; fees 0.1% each side-ish: 0.001*(100+110)*2*50 = 21
  const s0 = place(acct({ feePct: 0.1, pointValue: { X: 50 }, maxLeverage: 100, maxRiskPct: 100 }), { side: 'long', type: 'market', qty: 2, stopLoss: 95, takeProfit: 110 }, bt(1));
  const r = run(s0, mk([bar0, [100, 111, 99, 100]]));
  near(r.state.trades[0].fees, 21, 1e-9);
  near(r.state.trades[0].pnl, 979, 1e-9);
});

// ───────────────────────── S1-F: F11 pause / flatten, F10 auto-pause, F12 gap ─────────────────────────

test('S1-F F11 pause: place/modify return an error, fills and exits keep running, cancel/close still work', () => {
  const bars = mk([bar0, [100, 101, 99, 100], [100, 101, 99, 100], [100, 111, 99, 100]]);
  let s = place(acct(), { side: 'long', type: 'market', stopLoss: 95, takeProfit: 110 }, bt(1));
  s = run(s, bars.slice(0, 3)).state;
  s = place(s, { symbol: 'Z', side: 'short', type: 'limit', price: 105, stopLoss: 120 }, bt(3));
  s = E.setPaused(s, true).state;
  assert.equal(s.paused, true);
  assert.equal(E.placeOrder(s, { symbol: 'Y', interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 1 }, { now: bt(3) }).ok, false);
  assert.match(E.placeOrder(s, { symbol: 'Y', interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 1 }, { now: bt(3) }).error, /paused/);
  assert.equal(E.modifyPosition(s, SYM, { stopLoss: 96 }, { now: bt(3) }).ok, false);
  assert.equal(E.modifyOrder(s, 'o1', { stopLoss: 96 }, { now: bt(3) }).ok, false);
  assert.equal(E.closePosition(s, SYM, { now: bt(3) }).ok, true, 'closing is allowed while paused');
  const r = run(s, bars);
  assert.equal(r.state.trades.length, 1, 'TP still fills while paused');
  assert.equal(r.state.trades[0].reason, 'target');
  assert.equal(r.state.paused, true);
});

test('S1-F F11 flatten: closes every position at the live price +/- slippage, cancels open orders, works while paused', () => {
  const bars = mk([bar0, [100, 101, 99, 100], [100, 106, 99, 105]]);
  let s = acct({ slippagePct: 0.02, feePct: 0.05, maxLeverage: 10 });
  s = place(s, { symbol: 'X', side: 'long', type: 'market', qty: 10, stopLoss: 90 }, bt(1));
  s = place(s, { symbol: 'Z', side: 'long', type: 'limit', price: 50, stopLoss: 40 }, bt(1));
  s = run(s, bars).state; // X filled at 100.02, forming? (all closed) mark = 105
  assert.equal(s.positions.length, 1);
  s = E.setPaused(s, true).state;
  const f = E.flatten(s, { now: bt(3) + 100, prices: { X: 106 } });
  assert.ok(f.ok);
  assert.equal(f.state.positions.length, 0);
  assert.equal(f.state.paused, true, 'flatten does not unpause');
  const t = f.state.trades[0];
  assert.deepEqual([t.reason, t.exitTime, t.bars], ['flatten', bt(3) + 100, 2]);
  near(t.exit, 106 * 0.9998, 1e-9);
  near(t.entry, 100.02, 1e-9);
  assert.deepEqual(f.state.orders.map((o) => o.status).sort(), ['cancelled', 'filled']);
  assert.equal(f.state.orders.find((o) => o.symbol === 'Z').reason, 'flatten');
  // pnl = (105.9788 - 100.02) * 10 - 0.0005 * (100.02 + 105.9788) * 10 = 59.588 - 1.029994 = 58.558006
  near(t.pnl, (106 * 0.9998 - 100.02) * 10 - 0.0005 * (100.02 + 106 * 0.9998) * 10, 1e-9);
  near(f.state.balance, 10000 + t.pnl, 1e-9);
  assert.equal(f.events.some((e) => e.type === 'flatten' && e.closed === 1 && e.cancelled === 1), true);
  // without a live price the last mark is used
  const f2 = E.flatten(s, { now: bt(3) + 100 });
  near(f2.state.trades[0].exit, 105 * 0.9998, 1e-9);
  // flatten trades are identifiable by reason (excluded from learning stats downstream)
  assert.equal(f2.state.trades[0].reason, 'flatten');
});

test('S1-F F10 auto-pause when drawdown from peakEquity reaches autoPauseDdPct (event); exits still run while paused', () => {
  // balance 1000, long qty 10 at 100 (notional 1000 = leverage 1), SL 80. Bar 1 closes at 96 -> equity 960 (4% dd).
  // Bar 2 closes at 85 -> equity 850 = 15% dd >= 10% -> paused. Bar 3 hits SL 80 while paused.
  const bars = mk([bar0, [100, 101, 96, 96], [96, 97, 84, 85], [85, 86, 79, 80]]);
  let s = place(acct({ autoPauseDdPct: 10, maxRiskPct: 100 }, 1000), { side: 'long', type: 'market', qty: 10, stopLoss: 80 }, bt(1));
  let r = run(s, bars.slice(0, 2));
  assert.equal(r.state.paused, false);
  near(r.state.peakEquity, 1000);
  assert.equal(r.events.length, 0);
  r = run(r.state, bars.slice(0, 3));
  assert.equal(r.state.paused, true);
  const ev = r.events.find((e) => e.type === 'autopause');
  assert.ok(ev);
  near(ev.drawdownPct, 15, 1e-9);
  assert.equal(r.state.events.some((e) => e.type === 'autopause'), true);
  r = run(r.state, bars);
  assert.equal(r.state.trades.length, 1, 'the stop still fills while paused');
  assert.equal(r.state.trades[0].reason, 'stop');
  near(r.state.balance, 1000 - 200, 1e-9);
  assert.equal(r.state.events.filter((e) => e.type === 'autopause').length, 1, 'only one event');
});

test('S1-F F10 peakEquity follows new highs; unrealized profit counts', () => {
  const bars = mk([bar0, [100, 101, 99, 100], [100, 121, 100, 120]]);
  const r = run(place(acct({ maxRiskPct: 100 }, 1000), { side: 'long', type: 'market', qty: 10, stopLoss: 80 }, bt(1)), bars);
  near(r.state.peakEquity, 1000 + 200, 1e-9);
  near(E.getDrawdownPct(r.state), 0, 1e-9);
});

test('S1-F F12 catch-up: overlapping bars -> no gap event; cursor older than the first loaded bar -> gap event, processing resumes', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) rows.push([100, 101, 99, 100]);
  const bars = mk(rows);
  let s = place(acct(), { side: 'long', type: 'market', stopLoss: 95, takeProfit: 110 }, bt(1));
  let r = run(s, bars.slice(0, 10));
  assert.equal(r.events.length, 0);
  r = run(r.state, bars.slice(5, 20)); // overlaps the cursor
  assert.equal(r.events.some((e) => e.type === 'gap'), false);
  // panel was closed: the next loaded window starts long after the cursor (bar 19)
  const later = mk(rows.map((x) => x));
  later[30] = { ...later[30], high: 111 }; // TP hit on bar 30, inside the new window
  r = run(r.state, later.slice(25));
  const g = r.events.find((e) => e.type === 'gap');
  assert.ok(g, 'gap event');
  assert.deepEqual([g.symbol, g.interval, g.from, g.firstBar], [SYM, IV, bt(19), bt(25)]);
  assert.equal(r.state.events.some((e) => e.type === 'gap'), true);
  assert.equal(r.state.trades.length, 1, 'processing continued from the first loaded bar');
  assert.equal(r.state.trades[0].exitTime, bt(30));
  // an older window that starts after the cursor of another symbol+interval is independent
  const other = E.processBars(r.state, { symbol: 'Q', interval: '15', bars: bars.slice(0, 3), now: bt(10) });
  assert.equal(other.events.length, 0);
  assert.ok(other.state.cursor['Q|15']);
});

test('S1-F bars of another symbol/interval do not touch this order or position', () => {
  const s = place(acct(), { side: 'long', type: 'market', stopLoss: 95 }, bt(1));
  const r = E.processBars(s, { symbol: 'OTHER', interval: IV, bars: mk([bar0, [100, 101, 99, 100]]), now: bt(5) });
  assert.equal(r.state.positions.length, 0);
  assert.equal(r.state.orders[0].status, 'open');
  const r2 = E.processBars(s, { symbol: SYM, interval: '15', bars: mk([bar0, [100, 101, 99, 100]]), now: bt(5) });
  assert.equal(r2.state.positions.length, 0);
});

test('caps: fills 500, trades 2000, equity 1000, events 200 keep the newest', () => {
  const s = acct();
  for (let i = 0; i < 600; i++) s.fills.push({ id: `f${i}` });
  for (let i = 0; i < 2100; i++) s.trades.push({ id: `t${i}`, r: 0, bars: 1 });
  const bars = mk([bar0, [100, 111, 99, 100]]);
  const r = run(place(s, { side: 'long', type: 'market', stopLoss: 95, takeProfit: 110 }, bt(1)), bars);
  assert.equal(r.state.fills.length, 500);
  assert.equal(r.state.trades.length, 2000);
  assert.equal(r.state.trades[1999].reason, 'target');
});

test('floorStep and intervalSeconds helpers', () => {
  assert.equal(E.floorStep(33.33333, 0.0001), 33.3333);
  assert.equal(E.floorStep(0.00009, 0.0001), 0);
  assert.equal(E.floorStep(20.000000000003, 0.0001), 20);
  assert.equal(E.floorStep(7.9, 1), 7);
  assert.deepEqual(['15', '60', '1D', 'W', '5S', 'x'].map(E.intervalSeconds), [900, 3600, 86400, 604800, 5, null]);
});

test('S4-G modifyPosition rejects SL / TP on the wrong side of the mark price (long and short)', () => {
  for (const [side, sl, tp, badSl, badTp, goodSl, goodTp] of [
    ['long', 90, 130, [104, 110], [104, 99], 103, 105],
    ['short', 120, 80, [104, 99], [104, 110], 105, 103],
  ]) {
    const bars = mk([[100, 101, 99, 100], [100, 101, 99, 100], [100, 105, 99, 104]]);
    const s = run(place(acct(), { side, type: 'market', stopLoss: sl, takeProfit: tp }, bt(1)), bars).state;
    assert.equal(s.positions[0].mark, 104);
    const snapshot = JSON.stringify(s);
    for (const changes of [...badSl.map((v) => ({ stopLoss: v })), ...badTp.map((v) => ({ takeProfit: v }))]) {
      const m = E.modifyPosition(s, SYM, changes, { now: bt(3) });
      assert.equal(m.ok, false, `${side} ${JSON.stringify(changes)}`);
      assert.match(m.error, /wrong side/);
      assert.equal(m.state, s);
    }
    assert.equal(JSON.stringify(s), snapshot);
    assert.equal(E.modifyPosition(s, SYM, { stopLoss: goodSl, takeProfit: goodTp }, { now: bt(3) }).ok, true, side);
    assert.equal(E.modifyPosition(s, SYM, { takeProfit: null }, { now: bt(3) }).ok, true);
  }
});

test('S4-G re-processing bars with an open position adds nothing', () => {
  const bars = mk([[100, 101, 99, 100], [100, 101, 99, 100], [100, 105, 99, 104], [104, 106, 103, 105]]);
  const first = run(place(acct({ feePct: 0.05 }), { side: 'long', type: 'market', stopLoss: 90, maxBars: 10 }, bt(1)), bars);
  assert.equal(first.state.positions.length, 1);
  const again = run(first.state, bars);
  assert.deepEqual([again.fills.length, again.trades.length, again.events.length], [0, 0, 0]);
  assert.deepEqual(again.state, first.state);
});

// ───────────────────────── K1-K4, K6: hard limits, stale bars, expiry, resume ─────────────────────────

const flatBar = [100, 101, 99, 100];
const entry = (extra) => ({ symbol: SYM, interval: IV, side: 'long', type: 'market', qty: 1, stopLoss: 90, ...extra });

test('K1 explicit qty over maxRiskPct is refused at placement with the largest allowed qty (market uses ctx.refPrice)', () => {
  const s = acct(); // equity 10000, limit 200
  for (const [o, ctx] of [[entry({ qty: 21 }), { refPrice: 100 }], [entry({ type: 'limit', price: 100, qty: 21 }), {}]]) {
    const r = E.placeOrder(s, o, { now: bt(1), ...ctx });
    assert.equal(r.ok, false);
    assert.match(r.error, /maxRiskPct.*largest allowed qty is 20$/);
    assert.equal(r.state.orders[0].status, 'rejected');
  }
  assert.equal(E.placeOrder(s, entry({ qty: 20 }), { now: bt(1), refPrice: 100 }).ok, true);
  // pointValue is part of the risk: 5 -> at most 4
  const r = E.placeOrder(acct({ pointValue: { X: 5 } }), entry({ qty: 5 }), { now: bt(1), refPrice: 100 });
  assert.match(r.error, /largest allowed qty is 4$/);
});

test('K1 a gap fill that would exceed maxRiskPct is cut to fit and recorded in an event', () => {
  // qty 20 with SL 90 risks 200 at 100; the open is 110 -> distance 20 -> qty 10
  const r = run(place(acct({ maxLeverage: 10 }), entry({ qty: 20 }), bt(1)), mk([flatBar, [110, 111, 109, 110]]));
  assert.equal(r.state.positions[0].qty, 10);
  const ev = r.events.find((e) => e.type === 'qty_cut');
  assert.deepEqual([ev.from, ev.to, ev.reason], [20, 10, 'maxRiskPct']);
});

test('K1 modify: a stop that raises the open risk over the limit is refused, a tighter one is always allowed', () => {
  let s = place(acct(), entry({ type: 'limit', price: 100, qty: 10 }), bt(1));
  const id = s.orders[0].id;
  for (const changes of [{ stopLoss: 70 }, { price: 120 }]) assert.match(E.modifyOrder(s, id, changes, { now: bt(1) }).error, /maxRiskPct/);
  assert.equal(E.modifyOrder(s, id, { stopLoss: 80 }, { now: bt(1) }).ok, true, 'still inside the limit');
  assert.equal(E.modifyOrder(s, id, { stopLoss: 95 }, { now: bt(1) }).ok, true);

  s = run(place(acct(), entry({ qty: 20 }), bt(1)), mk([flatBar, flatBar])).state; // risk 200 = the limit
  const m = E.modifyPosition(s, SYM, { stopLoss: 1 }, { now: bt(2) });
  assert.match(m.error, /maxRiskPct.*widest allowed stop is 90/);
  assert.equal(E.modifyPosition(s, SYM, { stopLoss: 95 }, { now: bt(2) }).ok, true);
  // the limit was lowered afterwards: still over, but tighter is allowed and looser is not
  const lowered = { ...s, settings: { ...s.settings, maxRiskPct: 0.5 } };
  assert.equal(E.modifyPosition(lowered, SYM, { stopLoss: 92 }, { now: bt(2) }).ok, true);
  assert.equal(E.modifyPosition(lowered, SYM, { stopLoss: 89 }, { now: bt(2) }).ok, false);
});

test('K2 bars older than the newest processed bar change nothing; the newest (forming) bar may still update', () => {
  const bars = mk([flatBar, flatBar, flatBar, flatBar]);
  const s = E.processBars(place(acct(), entry({ qty: 10 }), bt(1)), { symbol: SYM, interval: IV, bars, now: bt(3) + 5 }).state;
  const old = (px) => [bt(-20), bt(-19), bt(2)].map((time) => ({ time, open: px, high: px, low: px, close: px }));
  for (const px of [150, 60, 1]) {
    const r = E.processBars(s, { symbol: SYM, interval: IV, bars: old(px), now: bt(3) + 6 });
    assert.equal(r.state, s);
    assert.deepEqual([r.fills.length, r.trades.length, r.events.length, r.newest.price, r.newest.barTime], [0, 0, 0, 100, bt(3)]);
  }
  const live = E.processBars(s, { symbol: SYM, interval: IV, bars: [{ time: bt(3), open: 100, high: 106, low: 99, close: 105 }], now: bt(3) + 7 });
  assert.equal(live.state.positions[0].mark, 105);
  assert.equal(live.newest.price, 105);
});

test('K3 maxLeverage caps the whole account: the next fill gets what is left, then is cancelled with a reason', () => {
  let s = acct({ maxRiskPct: 100 });
  const bars = mk([flatBar, flatBar]);
  for (const [symbol, qty] of [['A', 70], ['B', 70], ['C', 10]]) {
    s = place(s, entry({ symbol, qty }), bt(1));
    s = E.processBars(s, { symbol, interval: IV, bars, now: bt(2) }).state;
  }
  assert.deepEqual(s.positions.map((p) => [p.symbol, p.qty]), [['A', 70], ['B', 30]]);
  assert.equal(s.orders[2].status, 'cancelled');
  assert.match(s.orders[2].reason, /maxLeverage/);
  assert.deepEqual(s.events.map((e) => e.type), ['qty_cut', 'order_cancelled']);
});

test('K4 expireBars counts bars really seen after placement: alive for exactly N, closed markets are free', () => {
  const place3 = (price) => place(acct(), entry({ type: 'limit', price, stopLoss: 40, expireBars: 3 }), bt(0) + 10);
  const far = (i, hours) => ({ time: bt(hours), open: 100, high: 101, low: i, close: 100 });
  // bars are days apart in clock time: they still count one each
  const times = [0, 1, 70, 200];
  let s = place3(95);
  s = run(s, times.map((h) => far(99, h))).state;
  assert.equal(s.orders[0].status, 'open', 'three bars after the placement bar');
  assert.equal(s.orders[0].barsSeen, 3);
  const third = run(place3(95), times.map((h, i) => far(i === 3 ? 90 : 99, h)));
  assert.equal(third.state.orders[0].status, 'filled', 'fills on the 3rd bar after');
  const fourth = run(s, [...times, 201].map((h, i) => far(i === 4 ? 90 : 99, h)));
  assert.equal(fourth.state.orders[0].status, 'expired', 'the 4th bar is too late');
  assert.equal(fourth.fills.length, 0);
});

test('K6 resume after an automatic pause resets the drawdown reference; statistics keep the all-time figures', () => {
  const rows = [flatBar, [100, 101, 84, 85]];
  let s = place(acct({ autoPauseDdPct: 10, maxRiskPct: 100 }, 1000), entry({ qty: 10, stopLoss: 50 }), bt(1));
  s = run(s, mk([flatBar, ...rows])).state;
  assert.deepEqual([s.paused, s.autoPaused, s.userPaused], [true, true, false]);
  s = E.setPaused(s, false).state;
  assert.deepEqual([s.paused, s.autoPaused, s.peakEquity, s.allTimePeak], [false, false, 850, 1000]);
  near(s.maxDrawdownPct, 15, 1e-9);
  const again = run(s, mk([flatBar, ...rows, [85, 86, 84, 85]]));
  assert.equal(again.state.paused, false, 'not paused again at once');
  near(again.state.maxDrawdownPct, 15, 1e-9);
  // a user pause does not move the drawdown reference
  const user = E.setPaused(E.setPaused(again.state, true).state, false).state;
  assert.equal(user.peakEquity, 850);
});

// ───────────────────────── L3, L4 ─────────────────────────

/** Long 20 @100, stop 99 (risk 20 of 10000), bar 1 closed. */
function heldLong() {
  const s = place(acct({ maxLeverage: 100 }), { side: 'long', qty: 20, stopLoss: 99 }, bt(1));
  return run(s, mk([[100, 100, 100, 100], [100, 100, 100, 100]])).state;
}
const flatBars = (n) => mk(Array.from({ length: n }, () => [100, 100, 100, 100]));

test('L3 a queued wider stop is dropped if it exceeds maxRiskPct when it applies; take-profit still applies', () => {
  let s = E.modifyPosition(heldLong(), SYM, { stopLoss: 90, takeProfit: 150 }, { now: bt(2) }).state; // risk 200 = 2%
  s.settings.maxRiskPct = 0.5; // limit 50
  const r = run(s, flatBars(3));
  const p = r.state.positions[0];
  assert.deepEqual([p.stopLoss, p.takeProfit, p.pending], [99, 150, null]);
  const ev = r.events.find((e) => e.type === 'stop_change_dropped');
  assert.deepEqual([ev.positionId, ev.stopLoss, ev.keptStop, ev.time], [p.id, 90, 99, bt(2)]);
  assert.equal(r.state.events.at(-1).type, 'stop_change_dropped');
});

test('L3 a tighter stop always applies, even while the risk is over a lowered limit; within the limit a wider one applies', () => {
  let s = E.modifyPosition(heldLong(), SYM, { stopLoss: 90 }, { now: bt(2) }).state;
  s = run(s, flatBars(3)).state;
  assert.equal(s.positions[0].stopLoss, 90);
  s.settings.maxRiskPct = 0.5;
  s = E.modifyPosition(s, SYM, { stopLoss: 92 }, { now: bt(3) }).state; // risk 160 > 50 but tighter
  const r = run(s, flatBars(4));
  assert.equal(r.state.positions[0].stopLoss, 92);
  assert.equal(r.events.length, 0);
});

test('L4 once a bar was processed as closed, a forming version of it changes no price', () => {
  const s = heldLong();
  const bars = [...flatBars(2), { time: bt(2), open: 100, high: 106, low: 100, close: 105 }];
  const closed = run(s, bars).state;
  const older = [...flatBars(2), { time: bt(2), open: 100, high: 101, low: 100, close: 101 }];
  for (const now of [bt(2) + 10, bt(3) + 10]) {
    const r = E.processBars(closed, { symbol: SYM, interval: IV, bars: older, now });
    assert.deepEqual(r.state, closed);
    assert.equal(r.newest.price, 105);
  }
  // a bar that is still forming keeps updating the price
  const forming = run(s, older, bt(2) + 10).state;
  const next = run(forming, bars, bt(2) + 20);
  assert.deepEqual([next.state.positions[0].mark, next.newest.price], [105, 105]);
});

test('bars with a price <= 0 are ignored: marks stay > 0', () => {
  const s = heldLong();
  const r = run(s, [...flatBars(2), { time: bt(2), open: 100, high: 100, low: 0, close: 0 }]);
  assert.deepEqual([r.state.positions[0].mark, r.state.lastPrice[`${SYM}|${IV}`]], [100, 100]);
});
