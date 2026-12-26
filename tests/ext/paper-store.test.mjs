// S4: paper account storage (store.js) and AI tool layer (tools.js). Fake chrome.storage.local, injected clock.
// Run: node --test tests/ext/paper-store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const E = await import('../../src/lib/paper/engine.js');
const S = await import('../../src/lib/paper/store.js');
const P = await import('../../src/lib/paper/tools.js');
const B = await import('../../src/lib/analysis/backtest.js');

const STEP = 3600;
const T0 = 1_700_000_000;
const bt = (i) => T0 + i * STEP;
const mk = (rows) => rows.map(([open, high, low, close], i) => ({ time: bt(i), open, high, low, close }));
const flat = (n, px = 100) => mk(Array.from({ length: n }, () => [px, px + 1, px - 1, px]));
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** chrome.storage.local look-alike: values are JSON-copied both ways. */
function fakeStorage(init = {}) {
  const data = copy(init);
  const listeners = new Set();
  return {
    data,
    writes: 0,
    async get(key) {
      return key in data ? { [key]: copy(data[key]) } : {};
    },
    async set(o) {
      this.writes++;
      for (const [k, v] of Object.entries(o)) {
        const oldValue = data[k];
        data[k] = copy(v);
        for (const fn of listeners) fn({ [k]: { oldValue, newValue: copy(v) } }, 'local');
      }
    },
    onChanged: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
  };
}

function rig(storage = fakeStorage()) {
  const clock = { t: bt(2) + 10 };
  const rt = P.createPaperRuntime({ storage, now: () => clock.t });
  const sync = (bars, nowSec = clock.t, symbol = 'X', interval = '60') => {
    clock.t = nowSec;
    return rt.sync({ symbol, interval, bars, nowSec });
  };
  return { storage, rt, clock, sync };
}

const ORDER = { side: 'long', type: 'market', qty: 1, stop_loss: 90, take_profit: 130, method: 'sr', setup: 'test' };

/** Rig with one filled long X position (entry 100 at bar 3, SL 90, TP 130). */
async function withPosition(storage) {
  const r = rig(storage);
  await r.sync(flat(3), bt(2) + 10);
  const out = await (await r.rt.turnContext()).exec('paper_place_order', ORDER);
  assert.equal(out.status, 'ok', out.result.error);
  await r.sync(flat(4), bt(3) + 10);
  assert.equal((await r.rt.getAccount()).positions.length, 1);
  return r;
}

test('S4-A absent value -> fresh defaults; state persists under cp_paper_account', async () => {
  const { storage, rt, sync } = rig();
  const a = await rt.getAccount();
  assert.equal(a.balance, 10000);
  assert.deepEqual(
    ['feePct', 'slippagePct', 'maxRiskPct', 'maxPositions', 'maxLeverage', 'autoPauseDdPct'].map((k) => a.settings[k]),
    [0.05, 0.02, 2, 3, 1, 20],
  );
  await sync(flat(3));
  assert.equal(storage.data[S.STORE_KEY].schema, E.SCHEMA);
});

test('S4-A corrupt value: no throw, no silent overwrite, copy kept; reset overwrites explicitly', async () => {
  const good = E.createAccount({ now: T0 });
  const cases = ['garbage', null, 42, [], {}, { ...good, version: 2 }, { ...good, balance: null }, { ...good, positions: [{}] }, { ...good, cursor: { a: 1 } }];
  for (const bad of cases) {
    const storage = fakeStorage({ [S.STORE_KEY]: bad });
    const { rt, sync } = rig(storage);
    const loaded = await rt.load();
    assert.equal(loaded.corrupt, true, JSON.stringify(bad));
    assert.equal(loaded.state.paused, true);
    assert.equal((await sync(flat(3))).ok, false);
    assert.equal((await rt.setPaused(false)).ok, false);
    assert.equal((await rt.flattenAll({})).ok, false);
    assert.equal((await rt.updateSettings({ maxRiskPct: 1 })).ok, false);
    const ctx = await rt.turnContext();
    assert.match(ctx.promptBlock, /損毀/);
    assert.equal((await ctx.exec('paper_place_order', ORDER)).status, 'error');
    assert.equal((await ctx.exec('paper_get_account', {})).status, 'error');
    assert.deepEqual(storage.data[S.STORE_KEY], copy(bad), 'stored value untouched');
    assert.deepEqual(storage.data[S.BAD_KEY].value, copy(bad));
    assert.equal((await rt.resetAccount({ initialBalance: 500 })).ok, true);
    assert.equal(storage.data[S.STORE_KEY].balance, 500);
    assert.deepEqual(storage.data[S.BAD_KEY].value, copy(bad), 'copy survives the reset');
  }
});

test('S4-A a second corrupt value does not drop the first copy; unreadable storage is never written', async () => {
  const storage = fakeStorage({ [S.STORE_KEY]: 'one' });
  await rig(storage).rt.load();
  storage.data[S.STORE_KEY] = 'two';
  await rig(storage).rt.load();
  assert.equal(storage.data[S.BAD_KEY].value, 'two');
  assert.equal(storage.data[S.BAD_KEY].older[0].value, 'one');

  const broken = fakeStorage();
  broken.get = async () => {
    throw new Error('boom');
  };
  const { rt, sync } = rig(broken);
  assert.equal((await rt.load()).ok, false);
  assert.equal((await sync(flat(3))).ok, false);
  assert.equal((await rt.resetAccount()).ok, false);
  assert.equal(broken.writes, 0);
});

test('S4-A replaceAccount validates; onChange reports changes (injected and global chrome.storage)', async () => {
  const { storage, rt } = rig();
  const seen = [];
  const off = rt.onChange((s) => seen.push(s));
  assert.equal((await rt.replaceAccount(E.createAccount({ initialBalance: 777, now: T0 }))).ok, true);
  assert.equal((await rt.replaceAccount({ schema: 'nope' })).ok, false);
  assert.equal(storage.data[S.STORE_KEY].balance, 777);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].balance, 777);
  off();
  await rt.setPaused(true);
  assert.equal(seen.length, 1);

  const local = fakeStorage();
  const global = new Set();
  const prev = globalThis.chrome;
  globalThis.chrome = { storage: { local, onChanged: { addListener: (f) => global.add(f), removeListener: (f) => global.delete(f) } } };
  try {
    const got = [];
    const stop = S.onChange((s) => got.push(s));
    assert.equal((await S.replaceAccount(E.createAccount({ initialBalance: 5, now: T0 }))).ok, true);
    assert.equal((await S.loadAccount()).state.balance, 5);
    for (const f of global) f({ [S.STORE_KEY]: { newValue: local.data[S.STORE_KEY] } }, 'sync');
    for (const f of global) f({ [S.STORE_KEY]: { newValue: local.data[S.STORE_KEY] } }, 'local');
    assert.equal(got.length, 1);
    stop();
    assert.equal(global.size, 0);
  } finally {
    globalThis.chrome = prev;
  }
});

test('S4-A concurrent writers do not lose updates, with and without navigator.locks', async () => {
  const run = async () => {
    const storage = fakeStorage();
    const a = rig(storage).rt;
    const b = rig(storage).rt;
    await Promise.all([a.setPaused(true), b.updateSettings({ maxRiskPct: 1 }), a.updateSettings({ maxPositions: 5 })]);
    const s = await b.getAccount();
    assert.deepEqual([s.paused, s.settings.maxRiskPct, s.settings.maxPositions], [true, 1, 5]);
  };
  await run();

  const names = [];
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (name, fn) => (names.push(name), fn({ name })) } },
  });
  try {
    await run();
  } finally {
    if (had) Object.defineProperty(globalThis, 'navigator', had);
    else delete globalThis.navigator;
  }
  assert.ok(names.length >= 4 && names.every((n) => n === S.STORE_KEY));
});

test('S4-B sync runs the engine and persists; same bars twice -> no new fills, no write', async () => {
  const { storage, rt, sync } = await withPosition();
  const before = copy(storage.data);
  const writes = storage.writes;
  const again = await sync(flat(4), bt(3) + 10);
  assert.equal(again.ok, true);
  assert.equal(again.fills.length, 0);
  assert.equal(storage.writes, writes);
  assert.deepEqual(storage.data, before);
  const reloaded = rig(storage);
  assert.equal((await reloaded.sync(flat(4), bt(3) + 10)).fills.length, 0);
  assert.equal((await rt.getAccount()).fills.length, 1);
});

test('S4-C turnContext: six tools, promptBlock content, new fills reported once, gap events', async () => {
  const { rt, sync } = await withPosition();
  const ctx = await rt.turnContext();
  assert.deepEqual(
    ctx.tools.map((t) => t.name),
    ['paper_get_account', 'paper_place_order', 'paper_modify', 'paper_cancel_order', 'paper_close_position', 'paper_history'],
  );
  for (const t of ctx.tools) assert.equal(t.parameters.type, 'object');
  assert.match(ctx.promptBlock, /餘額 .*權益/);
  assert.match(ctx.promptBlock, /持倉 p\d+ X 60 多 1@100\.02 SL 90 TP 130/);
  assert.match(ctx.promptBlock, /新成交 X 進場/);
  assert.ok(ctx.promptBlock.length <= 1200);
  assert.doesNotMatch((await rt.turnContext()).promptBlock, /新成交/);

  assert.equal((await ctx.exec('paper_place_order', { ...ORDER, type: 'limit', price: 95 })).status, 'error', 'X already has a position');
  await sync(flat(3), bt(3) + 10, 'Y');
  await ctx.exec('paper_place_order', { ...ORDER, type: 'limit', price: 95 });
  assert.match((await rt.turnContext()).promptBlock, /掛單 o\d+ Y 60 多 limit@95 SL 90 TP 130/);

  await sync(flat(40).slice(30), bt(39) + 10);
  assert.match((await rt.turnContext()).promptBlock, /資料缺口/);
});

test('S4-C promptBlock stays <= 1200 chars with many positions and orders', async () => {
  const { rt, clock } = rig();
  await rt.updateSettings({ maxPositions: 100, maxOrdersPerTurn: 100 });
  const symbol = (i) => `EXCHANGE:VERYLONGSYMBOLNAME${i}`;
  for (let i = 0; i < 30; i++) {
    await rt.sync({ symbol: symbol(i), interval: '60', bars: flat(3), nowSec: clock.t });
    const ctx = await rt.turnContext();
    assert.equal((await ctx.exec('paper_place_order', ORDER)).status, 'ok');
  }
  const ctx = await rt.turnContext();
  assert.ok(ctx.promptBlock.length <= 1200, String(ctx.promptBlock.length));
  assert.match(ctx.promptBlock, /另有 \d+ 項/);
  const acct = await ctx.exec('paper_get_account', {});
  assert.ok(JSON.stringify(acct.result).length <= 6000);
});

test('S4-D exec refuses bad calls with {status:error} and stores nothing', async () => {
  const { storage, rt, sync } = rig();
  let ctx = await rt.turnContext();
  assert.match((await ctx.exec('paper_place_order', ORDER)).result.error, /尚未同步/);
  await sync(flat(3));
  ctx = await rt.turnContext();
  const before = copy(storage.data[S.STORE_KEY]);
  const bad = [
    [{ ...ORDER, stop_loss: undefined }, /stop_loss/],
    [{ ...ORDER, stop_loss: null }, /stop_loss/],
    [{ ...ORDER, stop_loss: -1 }, /stop_loss/],
    [{ ...ORDER, method: 'guess' }, /method/],
    [{ ...ORDER, method: undefined }, /method/],
    [{ ...ORDER, qty: NaN }, /qty/],
    [{ ...ORDER, qty: Infinity }, /qty/],
    [{ ...ORDER, stop_loss: '90' }, /stop_loss/],
    [{ ...ORDER, take_profit: -Infinity }, /take_profit/],
    [{ ...ORDER, max_bars: {} }, /max_bars/],
    [{ ...ORDER, side: 'buy' }, /side/],
    [{ ...ORDER, type: undefined }, /type/],
    [{ ...ORDER, type: 'limit' }, /price/],
    [{ ...ORDER, qty: undefined }, /qty or riskPct/],
    [{ ...ORDER, expire_bars: 0 }, /expire_bars/],
  ];
  for (const [args, re] of bad) {
    ctx = await rt.turnContext();
    const out = await ctx.exec('paper_place_order', args);
    assert.equal(out.status, 'error', JSON.stringify(args));
    assert.match(out.result.error, re);
  }
  for (const [name, args] of [['nope', {}], ['constructor', {}], ['paper_modify', {}], ['paper_cancel_order', { id: 'o99' }], ['paper_close_position', { id: 'X' }], ['paper_place_order', 'x'], ['paper_history', { method: 'zzz' }]]) {
    assert.equal((await ctx.exec(name, args)).status, 'error', name);
  }
  assert.deepEqual(storage.data[S.STORE_KEY], before);
});

test('S4-D symbol/interval always come from the last sync; maxOrdersPerTurn and maxPositions; paused', async () => {
  const { rt, sync } = rig();
  await sync(flat(3));
  await sync(flat(3), bt(2) + 10, 'Y', '60');
  let ctx = await rt.turnContext();
  const first = await ctx.exec('paper_place_order', { ...ORDER, symbol: 'EVIL', interval: '1' });
  assert.deepEqual([first.result.order.symbol, first.result.order.interval], ['Y', '60']);
  assert.equal((await ctx.exec('paper_place_order', ORDER)).status, 'ok');
  assert.equal((await ctx.exec('paper_place_order', ORDER)).status, 'ok');
  assert.match((await ctx.exec('paper_cancel_order', { id: first.result.order.id })).result.error, /maxOrdersPerTurn/);
  ctx = await rt.turnContext();
  assert.match((await ctx.exec('paper_place_order', ORDER)).result.error, /maxPositions/);
  assert.equal((await ctx.exec('paper_cancel_order', { id: first.result.order.id })).status, 'ok', 'a refusal does not use up the quota');

  await rt.setPaused(true);
  ctx = await rt.turnContext();
  assert.match(ctx.promptBlock, /已暫停/);
  assert.match((await ctx.exec('paper_place_order', ORDER)).result.error, /paused/);
  assert.match((await ctx.exec('paper_modify', { id: first.result.order.id, stop_loss: 80 })).result.error, /paused/);
});

test('S4-D parallel calls cannot exceed maxOrdersPerTurn; a failing write is returned, not thrown', async () => {
  const { storage, rt, sync } = rig();
  await rt.updateSettings({ maxPositions: 10, maxOrdersPerTurn: 2 });
  await sync(flat(3));
  const ctx = await rt.turnContext();
  const out = await Promise.all([1, 2, 3, 4].map(() => ctx.exec('paper_place_order', ORDER)));
  assert.equal(out.filter((o) => o.status === 'ok').length, 2);
  storage.set = async () => {
    throw new Error('quota exceeded');
  };
  const res = await (await rt.turnContext()).exec('paper_place_order', ORDER);
  assert.equal(res.status, 'error');
  assert.match(res.result.error, /quota exceeded/);
});

test('S4-D modify / close / history through exec', async () => {
  const { rt, sync } = await withPosition();
  const ctx = await rt.turnContext();
  const id = (await rt.getAccount()).positions[0].id;
  assert.match((await ctx.exec('paper_modify', { id, stop_loss: 105 })).result.error, /wrong side/);
  assert.equal((await ctx.exec('paper_modify', { id, stop_loss: 95 })).status, 'ok');
  assert.equal((await ctx.exec('paper_close_position', { id })).status, 'ok');
  await sync(flat(5), bt(4) + 10);
  const h = await ctx.exec('paper_history', { count: 5 });
  assert.equal(h.result.trades.length, 1);
  assert.equal(h.result.trades[0].reason, 'close');
  assert.equal(h.result.stats.byMethod.sr.trades, 1);
});

test('S4-E summary goes through computeStats; flatten trades excluded; symbol/interval filter', async () => {
  const s = E.createAccount({ now: T0 });
  const t = (i, r, method, extra = {}) => ({ id: `t${i}`, symbol: 'X', interval: '60', side: 'long', qty: 1, entry: 100, exit: 100 + i, entryTime: bt(0), r, pnl: r, fees: 0, bars: 2, exitTime: bt(i), reason: 'stop', method, setup: '', ...extra });
  s.trades = [
    t(1, 2, 'sr'),
    t(2, -1, 'sr'),
    t(3, -1, 'fib'),
    t(4, 50, 'fib', { reason: 'flatten' }),
    t(5, 3, 'smc', { symbol: 'Y' }),
    t(6, 3, 'smc', { interval: '15' }),
  ];
  for (const x of s.trades) {
    s.cursor[`${x.symbol}|${x.interval}`] = { openDone: bt(6), closedDone: bt(6) };
    s.lastPrice[`${x.symbol}|${x.interval}`] = 100;
  }
  const storage = fakeStorage({ [S.STORE_KEY]: s });
  const sum = await P.getPaperSummary({ symbol: 'X', interval: '60' }, { storage });
  const want = B.computeStats(s.trades.slice(0, 3));
  for (const k of ['trades', 'winRate', 'avgR', 'profitFactor', 'maxDrawdownR']) assert.equal(sum[k], want[k], k);
  assert.deepEqual(Object.keys(sum.byMethod).sort(), ['fib', 'sr']);
  assert.equal(sum.byMethod.fib.trades, 1);
  assert.equal((await rig(storage).rt.getPaperSummary({})).trades, 5);
  assert.equal((await P.getPaperSummary({ symbol: 'none' }, { storage })).winRate, null);
});

test('S4-F flattenAll / pause / settings / reset persist across runtimes', async () => {
  const { storage, rt } = await withPosition();
  await (await rt.turnContext()).exec('paper_place_order', { ...ORDER, type: 'limit', price: 95 });
  const flatOut = await rt.flattenAll({ X: 110 });
  assert.equal(flatOut.ok, true);
  assert.equal(flatOut.closed, 1);
  assert.deepEqual(flatOut.usedLastMark, []);
  assert.equal(flatOut.note, '');
  assert.ok(Math.abs(flatOut.trades[0].exit - 110 * (1 - 0.0002)) < 1e-9);
  assert.match((await rt.turnContext()).promptBlock, /全部平倉[\s\S]*出場\(flatten\)/);

  await rt.setPaused(true);
  assert.equal((await rt.updateSettings({ maxRiskPct: 1, maxPositions: 2 })).ok, true);
  let other = await rig(storage).rt.getAccount();
  assert.deepEqual([other.paused, other.settings.maxRiskPct, other.positions.length, other.trades.length], [true, 1, 0, 1]);
  assert.equal(other.orders.filter((o) => o.status === 'open').length, 0);

  for (const patch of [{ maxRiskPct: -1 }, { maxRiskPct: '1' }, { feePct: NaN }, { nope: 1 }, { pointValue: { X: 0 } }, null]) {
    assert.equal((await rt.updateSettings(patch)).ok, false, JSON.stringify(patch));
  }
  assert.equal((await rt.resetAccount({ initialBalance: -5 })).ok, false);
  assert.equal((await rt.resetAccount({ initialBalance: 2500 })).ok, true);
  other = await rig(storage).rt.getAccount();
  assert.deepEqual([other.balance, other.paused, other.trades.length, other.settings.maxRiskPct], [2500, true, 0, 1]);
  await rt.setPaused(false);
  assert.equal((await rt.resetAccount()).ok, true);
  assert.equal((await rig(storage).rt.getAccount()).paused, false);
});

test('S4-F flattenAll without a live price uses the last mark and says so', async () => {
  const { rt } = await withPosition();
  const out = await rt.flattenAll({ X: NaN });
  assert.equal(out.ok, true);
  assert.deepEqual(out.usedLastMark, [{ symbol: 'X', price: 100 }]);
  assert.match(out.note, /X@100/);
});

// ───────────────────────── K5, K6, K7 ─────────────────────────

/** An account written by the current code, with every kind of item: open and rejected orders, pending changes, a trade. */
async function written() {
  const r = await withPosition();
  await r.sync(flat(4), bt(3) + 10, 'Y');
  const ctx = await r.rt.turnContext();
  const pos = (await r.rt.getAccount()).positions[0];
  for (const [name, args] of [
    ['paper_place_order', { ...ORDER, type: 'limit', price: 95, expire_bars: 3, qty: undefined, risk_pct: 1 }],
    ['paper_modify', { id: pos.id, stop_loss: 92 }],
  ]) assert.equal((await ctx.exec(name, args)).status, 'ok', name);
  return r;
}

test('K5 damaged fields -> paused stand-in + backup; the stored value is left alone', async () => {
  const { storage } = await written();
  const good = storage.data[S.STORE_KEY];
  assert.equal(S.accountProblem(good), '');
  const damage = {
    'maxRiskPct null': (a) => (a.settings.maxRiskPct = null),
    'maxLeverage text': (a) => (a.settings.maxLeverage = 'zz'),
    'autoPauseDdPct range': (a) => (a.settings.autoPauseDdPct = 500),
    'pointValue': (a) => (a.settings.pointValue = { X: -1 }),
    'barsHeld missing': (a) => delete a.positions[0].barsHeld,
    'fees text': (a) => (a.positions[0].fees = 'zz'),
    'qty negative': (a) => (a.positions[0].qty = -1),
    'position pending': (a) => (a.positions[0].pending = { stopLoss: 'x' }),
    'order stopLoss missing': (a) => delete a.orders.at(-1).stopLoss,
    'order takeProfit missing': (a) => delete a.orders.at(-1).takeProfit,
    'order without size': (a) => Object.assign(a.orders.at(-1), { qty: null, riskPct: null }),
    'expireBars text': (a) => (a.orders.at(-1).expireBars = 'x'),
    'fill price': (a) => (a.fills[0].price = null),
    'autoPaused type': (a) => (a.autoPaused = 'yes'),
    'lastPrice': (a) => (a.lastPrice = { 'X|60': null }),
  };
  for (const [name, hurt] of Object.entries(damage)) {
    const bad = copy(good);
    hurt(bad);
    const st = fakeStorage({ [S.STORE_KEY]: bad });
    const { rt, sync } = rig(st);
    const loaded = await rt.load();
    assert.deepEqual([loaded.corrupt, loaded.state.paused], [true, true], name);
    assert.equal((await sync(flat(5), bt(4) + 10)).ok, false, name);
    assert.deepEqual(st.data[S.STORE_KEY], copy(bad), name);
    assert.deepEqual(st.data[S.BAD_KEY].value, copy(bad), name);
  }
});

// ───────────────────────── L1, L2, L5 ─────────────────────────

/** Damaged value -> flagged, paused stand-in, backup, stored value untouched. */
async function damaged(bad, name) {
  const st = fakeStorage({ [S.STORE_KEY]: bad });
  const loaded = await rig(st).rt.load();
  assert.deepEqual([loaded.corrupt, loaded.state.paused, loaded.raw], [true, true, undefined], name);
  assert.deepEqual(st.data[S.STORE_KEY], copy(bad), name);
  assert.deepEqual(st.data[S.BAD_KEY].value, copy(bad), name);
}

/** written() plus a fill for an exit and one event of each kind the engine writes. */
async function complete() {
  const r = await written();
  const a = copy(r.storage.data[S.STORE_KEY]);
  const flattened = E.flatten(copy(a), { now: bt(3) + 10 }).state;
  Object.assign(a, { trades: flattened.trades, fills: flattened.fills }); // 加上一筆成交紀錄與出場 fill，持倉保留
  const e = { time: bt(3), orderId: 'o1', symbol: 'X', reason: 'r' };
  a.events.push(
    { ...e, type: 'order_rejected' }, { ...e, type: 'order_cancelled' }, { ...e, type: 'qty_cut', from: 2, to: 1 },
    { time: bt(3), type: 'autopause', drawdownPct: 21, equity: 79, peakEquity: 100 }, { time: bt(3), type: 'flatten', closed: 1, cancelled: 0 },
    { time: bt(3), type: 'gap', symbol: 'X', interval: '60', from: bt(1), firstBar: bt(3) },
    { time: bt(3), type: 'stop_change_dropped', positionId: 'p1', symbol: 'X', stopLoss: 80, keptStop: 90, reason: 'r' },
    { time: bt(3), type: 'settings_reset', reason: 'r' },
  );
  assert.equal(S.accountProblem(a), '');
  return { ...r, account: a };
}

test('L1 every written field is required: deleting any one of them is damage', async () => {
  const { account } = await complete();
  const spots = {
    account: (a) => a,
    settings: (a) => a.settings,
    order: (a) => a.orders.at(-1),
    position: (a) => a.positions[0],
    entryFill: (a) => a.fills.find((f) => f.role === 'entry'),
    exitFill: (a) => a.fills.find((f) => f.role === 'exit'),
    trade: (a) => a.trades[0],
    equity: (a) => a.equity.at(-1),
    cursor: (a) => a.cursor['X|60'],
    ...Object.fromEntries(account.events.map((ev, i) => [`event ${ev.type} ${i}`, (a) => a.events[i]])),
  };
  let checked = 0;
  for (const [spot, pick] of Object.entries(spots)) {
    for (const key of Object.keys(pick(account))) {

      const bad = copy(account);
      delete pick(bad)[key];
      assert.notEqual(S.accountProblem(bad), '', `${spot}.${key} deleted`);
      checked++;
    }
  }
  assert.ok(checked > 120, `only ${checked} fields checked`);
});

test('L1 lost limits, bad money marks, lost cursor -> damage; states the code writes stay legal', async () => {
  const { account } = await complete();
  const hurt = {
    'maxRiskPct and pointValue deleted': (a) => (delete a.settings.maxRiskPct, delete a.settings.pointValue),
    'mark 0': (a) => (a.positions[0].mark = 0),
    'allTimePeak 0': (a) => (a.allTimePeak = 0),
    'lastPrice negative': (a) => (a.lastPrice['X|60'] = -1),
    'cursor time text': (a) => (a.cursor['X|60'].openDone = 'x'),
    'cursor emptied': (a) => (a.cursor = {}),
    'cursor and lastPrice emptied': (a) => ((a.cursor = {}), (a.lastPrice = {})),
    'one cursor entry lost': (a) => delete a.cursor['Y|60'],
    'paused without a reason': (a) => (a.paused = true),
    'limit order without price': (a) => (a.orders.find((o) => o.type === 'limit').price = null),
  };
  for (const [name, fn] of Object.entries(hurt)) {
    const bad = copy(account);
    fn(bad);
    await damaged(bad, name);
  }
  const fresh = E.createAccount({ now: T0 });
  assert.equal(S.accountProblem(fresh), '', 'empty cursor is legal before any bar');
  assert.notEqual(S.accountProblem({ ...fresh, peakEquity: 0 }), '', 'peak 0 without a 100% drawdown');
  assert.notEqual(S.accountProblem({ ...account, peakEquity: -1 }), '', 'the same on a traded account');
  assert.notEqual(S.accountProblem({ ...fresh, equity: [...fresh.equity, { t: bt(1), equity: 1, balance: 1 }] }), '', 'equity point without cursor');
});

test('L1 equity fell below zero, then resume: the peak <= 0 the code writes still loads', async () => {
  let s = E.createAccount({ now: T0, initialBalance: 1000, settings: { maxLeverage: 100, maxRiskPct: 100, slippagePct: 0, feePct: 0 } });
  const run = (bars) => (s = E.processBars(s, { symbol: 'X', interval: '60', bars, now: bars.at(-1).time + STEP }).state);
  run(flat(1));
  s = E.placeOrder(s, { symbol: 'X', interval: '60', side: 'long', qty: 100, stopLoss: 90 }, { now: bt(1) }).state;
  run(flat(2));
  run(mk([[100, 101, 99, 100], [100, 101, 99, 100], [50, 51, 49, 50]])); // gap through the stop: -5000
  s = E.setPaused(s, false).state;
  assert.ok(s.balance < 0 && s.peakEquity <= 0 && s.maxDrawdownPct >= 100);
  assert.equal(S.accountProblem(copy(s)), '');
  // 權益是因為改 pointValue 才掉到 0 以下（中間沒有 K 線）：恢復後一樣讀得回來
  let t = E.createAccount({ now: T0, settings: { slippagePct: 0, feePct: 0, maxRiskPct: 100 } });
  t = E.processBars(t, { symbol: 'X', interval: '60', bars: flat(1), now: bt(1) }).state;
  t = E.placeOrder(t, { symbol: 'X', interval: '60', side: 'long', qty: 50, stopLoss: 10 }, { now: bt(1) }).state;
  t = E.processBars(t, { symbol: 'X', interval: '60', bars: mk([[100, 101, 99, 100], [100, 101, 49, 50]]), now: bt(2) }).state;
  assert.equal(t.autoPaused, true);
  t.settings.pointValue = { X: 100 };
  t = E.setPaused(t, false).state;
  assert.ok(t.peakEquity <= 0);
  assert.equal(S.accountProblem(copy(t)), '');
});

test('L2 reset of a damaged account keeps the valid settings, starts user-paused and names the defaults', async () => {
  const { storage, rt } = await withPosition();
  await rt.updateSettings({ maxRiskPct: 0.25, maxPositions: 2, pointValue: { X: 50, Y: 5 } });
  const bad = copy(storage.data[S.STORE_KEY]);
  bad.balance = 'x';
  bad.settings.qtyStep = -1;
  bad.settings.pointValue.Y = 0;
  storage.data[S.STORE_KEY] = bad;
  const res = await rt.resetAccount();
  assert.equal(res.ok, true, res.error);
  const a = await rt.getAccount();
  assert.deepEqual([a.settings.maxRiskPct, a.settings.maxPositions, a.settings.qtyStep, a.settings.pointValue], [0.25, 2, 0.0001, { X: 50 }]);
  assert.deepEqual([a.paused, a.userPaused, a.autoPaused, a.balance, a.positions.length], [true, true, false, 10000, 0]);
  assert.match(res.message, /改回預設值：qtyStep、pointValue\.Y。/);
  assert.deepEqual([a.events.at(-1).type, a.events.at(-1).reason], ['settings_reset', res.message]);
  assert.match((await rt.turnContext()).promptBlock, /qtyStep/);
  assert.deepEqual(storage.data[S.BAD_KEY].value, bad);

  storage.data[S.STORE_KEY] = 'garbage';
  const all = await rt.resetAccount();
  assert.match(all.message, /maxRiskPct.*pointValue、initialBalance、currency/);
  assert.equal((await rt.getAccount()).paused, true);

  await rt.setPaused(false);
  const healthy = await rt.resetAccount();
  assert.deepEqual([healthy.ok, healthy.message, healthy.state.paused, healthy.state.events.length], [true, undefined, false, 0]);
});

test('L5 property: accounts written by random engine operations always load with no damage', () => {
  let ops = 0;
  const reached = { autopause: 0, negative: 0, dropped: 0, trades: 0 };
  for (let seed = 1; seed <= 150; seed++) {
    let n = seed;
    const rnd = () => ((n = (n * 48271) % 2147483647) / 2147483647);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const wild = seed % 3 === 0; // 大槓桿、大跳空：權益會掉到 0 以下
    let s = E.createAccount({ now: T0, settings: wild ? { maxLeverage: 1000, maxRiskPct: 100, maxPositions: 5 } : {} });
    const feeds = { 'X|60': { i: 1, px: 100 }, 'Y|60': { i: 1, px: 50 } };
    let now = T0 + STEP;
    for (let step = 0; step < 120; step++) {
      const symbol = pick(['X', 'Y']);
      const feed = feeds[`${symbol}|60`];
      const ctx = { now, refPrice: feed.px };
      const near = () => pick([feed.px * (0.8 + rnd() * 0.4), feed.px * 0.99, feed.px * 1.01]);
      const side = pick(['long', 'short']);
      const id = pick([...s.orders.filter((o) => o.status === 'open').map((o) => o.id), 'none']);
      const pos = pick([...s.positions.map((p) => p.id), 'none']);
      const op = pick(['bars', 'bars', 'bars', 'bars', 'place', 'place', 'place', 'modifyOrder', 'cancel', 'modify', 'modify', 'close', 'pause', 'resume', 'flatten', 'settings']);
      let res;
      if (op === 'bars') {
        const bars = [];
        for (let k = pick([1, 2, 3]); k > 0; k--) {
          const open = feed.px * (1 + (rnd() - 0.5) * (wild ? 0.6 : 0.05));
          feed.px = open * (1 + (rnd() - 0.5) * (wild ? 0.2 : 0.04));
          bars.push({ time: T0 + feed.i++ * STEP, open, high: Math.max(open, feed.px) * 1.01, low: Math.min(open, feed.px) * 0.99, close: feed.px });
        }
        if (rnd() < 0.05) bars.at(-1).close = pick([0, -5]);
        now = Math.max(now, bars.at(-1).time + pick([10, STEP]));
        if (rnd() < 0.3) feed.i--; // 下次再送同一根
        res = E.processBars(s, { symbol, interval: '60', bars, now });
        reached.dropped += res.events.filter((e) => e.type === 'stop_change_dropped').length;
        reached.autopause += res.events.filter((e) => e.type === 'autopause').length;
      } else if (op === 'place') {
        const type = pick(['market', 'limit', 'stop']);
        const price = near();
        const stopLoss = (type === 'market' ? feed.px : price) * (side === 'long' ? 0.95 : 1.05);
        res = E.placeOrder(s, { symbol, interval: '60', side, type, price, stopLoss, qty: pick([null, 1, wild ? 500 : 3]), riskPct: pick([null, 1, 60]), maxBars: pick([null, 2]), expireBars: pick([null, 3]), takeProfit: pick([null, near()]), method: pick(['sr', 'nope', undefined]) }, ctx);
      } else if (op === 'modifyOrder') {
        res = E.modifyOrder(s, id, pick([{ price: near() }, { stopLoss: near() }, { qty: pick([null, 2]) }, { riskPct: pick([null, 1]) }, { takeProfit: pick([null, near()]) }, { expiresAt: pick([null, now + STEP]) }, { maxBars: pick([null, 4]) }]), ctx);
      } else if (op === 'cancel') res = E.cancelOrder(s, id, ctx);
      else if (op === 'modify') res = E.modifyPosition(s, pos, pick([{ stopLoss: near() }, { takeProfit: pick([null, near()]) }, { stopLoss: near(), takeProfit: near() }]), ctx);
      else if (op === 'close') res = E.closePosition(s, pos, ctx);
      else if (op === 'pause') res = E.setPaused(s, true);
      else if (op === 'resume') res = E.setPaused(s, false);
      else if (op === 'flatten') res = E.flatten(s, { now, prices: { X: pick([undefined, 0, -1, feeds['X|60'].px]) } });
      else {
        const settings = E.normalizeSettings({ ...s.settings, maxRiskPct: pick(wild ? [100, 0.5] : [0.5, 2]), pointValue: pick([{}, { X: 50 }]) });
        res = { state: { ...s, settings } };
      }
      s = copy(res.state);
      ops++;
      assert.equal(S.accountProblem(s), '', `seed ${seed} step ${step} ${op}`);
    }
    if (s.balance <= 0) reached.negative++;
    reached.trades += s.trades.length;
  }
  assert.equal(ops, 150 * 120);
  assert.ok(Object.values(reached).every((v) => v > 0), JSON.stringify(reached));
});

test('L5 property: tool and runtime operations never write an account that fails to load', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    let n = seed * 7919;
    const rnd = () => ((n = (n * 48271) % 2147483647) / 2147483647);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const { storage, rt, sync } = rig();
    let i = 3;
    let px = 100;
    await sync(flat(3));
    for (let step = 0; step < 60; step++) {
      const ctx = await rt.turnContext();
      const acc = await rt.getAccount();
      const id = pick([...acc.orders.filter((o) => o.status === 'open').map((o) => o.id), ...acc.positions.map((p) => p.id), 'none']);
      const op = pick(['sync', 'sync', 'sync', 'place', 'place', 'modify', 'cancel', 'close', 'flatten', 'pause', 'settings', 'reset']);
      let out;
      if (op === 'sync') {
        px *= 1 + (rnd() - 0.5) * 0.1;
        out = await sync(mk(Array.from({ length: i + 1 }, () => [px, px * 1.02, px * 0.98, px])), bt(i) + pick([10, STEP]));
        if (rnd() < 0.7) i++;
      } else if (op === 'place') out = await ctx.exec('paper_place_order', { ...ORDER, type: pick(['market', 'limit']), price: px * 0.99, qty: pick([1, 1000]), stop_loss: px * 0.9, take_profit: px * 1.3 });
      else if (op === 'modify') out = await ctx.exec('paper_modify', { id, stop_loss: px * pick([0.85, 0.95]) });
      else if (op === 'cancel') out = await ctx.exec('paper_cancel_order', { id });
      else if (op === 'close') out = await ctx.exec('paper_close_position', { id });
      else if (op === 'flatten') out = await rt.flattenAll({ X: pick([0, px]) });
      else if (op === 'pause') out = await rt.setPaused(pick([true, false, false]));
      else if (op === 'settings') out = await rt.updateSettings({ maxRiskPct: pick([0.1, 2, 5]), pointValue: pick([{}, { X: 3 }]) });
      else if (rnd() < 0.3) out = await rt.resetAccount();
      assert.doesNotMatch(JSON.stringify(out ?? ''), /帳戶資料無效|寫入失敗/, `seed ${seed} step ${step} ${op}`);
      const loaded = await rt.load();
      assert.equal(loaded.ok, true, `seed ${seed} step ${step} ${op}: ${loaded.error}`);
    }
    assert.equal(storage.data[S.BAD_KEY], undefined);
  }
});

test('K6 resetAccount keeps the user pause and clears an automatic one', async () => {
  const s = E.createAccount({ now: T0 });
  for (const [flags, want] of [
    [{ paused: true, autoPaused: true }, false],
    [{ paused: true, userPaused: true }, true],
    [{ paused: true, userPaused: true, autoPaused: true }, true],
  ]) {
    const { rt } = rig(fakeStorage({ [S.STORE_KEY]: { ...s, ...flags } }));
    assert.equal((await rt.resetAccount()).ok, true);
    const a = await rt.getAccount();
    assert.deepEqual([a.paused, a.userPaused, a.autoPaused], [want, want, false], JSON.stringify(flags));
  }
});

test('K7 at most 10 refused orders are stored or answered per turn (also in parallel); a new turn starts over', async () => {
  const { storage, rt, sync } = rig();
  await sync(flat(3));
  const tooBig = { ...ORDER, qty: 1000 };
  for (const parallel of [false, true]) {
    const before = storage.data[S.STORE_KEY].orders.length;
    const ctx = await rt.turnContext();
    const out = [];
    if (parallel) out.push(...(await Promise.all(Array.from({ length: 15 }, () => ctx.exec('paper_place_order', tooBig)))));
    else for (let i = 0; i < 15; i++) out.push(await ctx.exec('paper_place_order', tooBig));
    assert.equal(out.filter((o) => /largest allowed qty is/.test(o.result.error)).length, 10);
    assert.equal(out.filter((o) => /請停止下單/.test(o.result.error)).length, 5);
    assert.equal(storage.data[S.STORE_KEY].orders.length - before, 10);
    assert.match((await ctx.exec('paper_place_order', ORDER)).result.error, /請停止下單/);
  }
  assert.equal((await (await rt.turnContext()).exec('paper_place_order', ORDER)).status, 'ok');
});

test('a queued change that would leave an entry without size, and a negative fee, are damage', async () => {
  const E = await import('../../src/lib/paper/engine.js');
  const { accountProblem } = await import('../../src/lib/paper/store.js');
  const key = { symbol: 'AAA', interval: '1' };
  let s = E.createAccount({ now: 0 });
  s = E.processBars(s, { ...key, bars: [{ time: 60, open: 100, high: 101, low: 99, close: 100 }], now: 130 }).state;
  for (const [size, field] of [[{ qty: 1 }, 'qty'], [{ riskPct: 1 }, 'riskPct']]) {
    let a = E.placeOrder(s, { ...key, side: 'long', type: 'limit', price: 90, stopLoss: 80, ...size }, { now: 130 }).state;
    a = E.modifyOrder(a, a.orders[0].id, { stopLoss: 81 }, { now: 131 }).state;
    assert.equal(accountProblem(a), '');
    a.orders[0].pending[field] = null;
    assert.match(accountProblem(a), /pending change/);
  }
  let p = E.placeOrder(s, { ...key, side: 'long', type: 'market', stopLoss: 90, qty: 1 }, { now: 130 }).state;
  p = E.processBars(p, { ...key, bars: [{ time: 180, open: 100, high: 101, low: 99, close: 100 }], now: 250 }).state;
  assert.equal(p.positions.length, 1);
  const at = p.positions[0].fees;
  // 持倉中把費率調成 0：進場費仍算在交易裡，出場不倒退
  const free = structuredClone(p);
  free.settings.feePct = 0;
  const f = E.processBars(free, { ...key, bars: [{ time: 240, open: 80, high: 81, low: 79, close: 80 }], now: 310 }).state;
  assert.deepEqual([f.fills.at(-1).fee, f.trades[0].fees], [0, at]);
  p.positions[0].fees = -1;
  assert.match(accountProblem(p), /fees/);
});
